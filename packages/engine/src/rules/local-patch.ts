import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Lang as SgLang, SgNode, parse as sgParse } from '@ast-grep/napi';
import type {
  AppliedLocalPatchSummary,
  Finding,
  ReviewRule,
  UndoLocalFixResponse,
} from '@prism/shared';
import {
  inferAstGrepLanguageKey,
  resolveAstGrepLang,
  type AstGrepLanguageKey,
} from '../analyzer/ast-grep-runner.js';

interface AstGrepModule {
  parse: typeof sgParse;
  Lang: typeof SgLang;
}

export interface ApplyFindingFixParams {
  repoPath: string;
  finding: Finding;
  rule?: ReviewRule;
  suggestedCodeOverride?: string;
}

interface StoredLocalPatch {
  summary: AppliedLocalPatchSummary;
  repoReal: string;
  repoPathRaw: string;
  absoluteFilePath: string;
  beforeContent: string;
  afterContent: string;
  afterSha256: string;
  fileMode: number;
  beforeLines: string[];
  afterLines: string[];
  /** Optional secondary import edit applied for ng-missing-onpush so targeted hunk undo can revert cleanly */
  secondaryImportEdit?: {
    beforeImportText: string;
    afterImportText: string;
  };
}

const MAX_STORED_PATCHES = 100;
const AST_GREP_LINE_TOLERANCE = 2;
const DEGENERATE_META_ONLY_RE = /^[\s;]*(?:\$\$\$|\$)[A-Z0-9_]*[\s;]*$/;

const localPatchStore = new Map<string, StoredLocalPatch>();
const fileLockQueues = new Map<string, Promise<void>>();
let cachedSgModule: AstGrepModule | null | undefined;

async function withFileLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const previous = fileLockQueues.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => next);
  fileLockQueues.set(lockKey, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (fileLockQueues.get(lockKey) === chained) {
      fileLockQueues.delete(lockKey);
    }
  }
}

function getAstGrepModule(): AstGrepModule | null {
  if (cachedSgModule !== undefined) {
    return cachedSgModule;
  }
  try {
    const require = createRequire(import.meta.url);
    const loaded = require('@ast-grep/napi') as Partial<AstGrepModule>;
    if (typeof loaded.parse === 'function' && loaded.Lang) {
      cachedSgModule = {
        parse: loaded.parse,
        Lang: loaded.Lang,
      };
      return cachedSgModule;
    }
    cachedSgModule = null;
    return null;
  } catch {
    cachedSgModule = null;
    return null;
  }
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function repoRealPrefix(repoReal: string): string {
  return repoReal.endsWith(path.sep) ? repoReal : `${repoReal}${path.sep}`;
}

function isContainedInRepo(targetPath: string, repoReal: string): boolean {
  if (targetPath === repoReal) return false;
  return targetPath.startsWith(repoRealPrefix(repoReal));
}

async function resolveContainedTargetFile(
  repoPath: string,
  filePath: string,
): Promise<{ repoReal: string; targetReal: string; relativePosixPath: string; fileMode: number }> {
  if (typeof repoPath !== 'string' || repoPath.trim().length === 0 || repoPath.includes('\0')) {
    throw new Error('Invalid repoPath: must be a non-empty path without null bytes.');
  }
  if (typeof filePath !== 'string' || filePath.trim().length === 0 || filePath.includes('\0')) {
    throw new Error('Invalid filePath: must be a non-empty relative path without null bytes.');
  }

  let repoReal: string;
  try {
    repoReal = await fs.realpath(repoPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Repository path does not exist or cannot be resolved: ${msg}`);
  }

  const repoStat = await fs.stat(repoReal);
  if (!repoStat.isDirectory()) {
    throw new Error(`Repository path is not a directory: ${repoPath}`);
  }

  const candidatePath = path.resolve(repoReal, filePath);
  if (!isContainedInRepo(candidatePath, repoReal)) {
    throw new Error(
      `Security violation: filePath "${filePath}" resolves outside repository root.`,
    );
  }

  let targetReal: string;
  try {
    targetReal = await fs.realpath(candidatePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      throw new Error(`Target file does not exist: ${filePath}`);
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Unable to resolve target file "${filePath}": ${msg}`);
  }

  if (!isContainedInRepo(targetReal, repoReal)) {
    throw new Error(
      `Security violation: target file "${filePath}" escapes repository root via symlink.`,
    );
  }

  const targetStat = await fs.stat(targetReal);
  if (!targetStat.isFile()) {
    throw new Error(`Target path is not a regular file: ${filePath}`);
  }

  const relativePosixPath = path.relative(repoReal, targetReal).split(path.sep).join('/');
  const pathSegments = relativePosixPath.split('/');
  if (pathSegments.some((seg) => seg === '.git')) {
    throw new Error(
      `Security violation: modifying files inside ".git/" ("${relativePosixPath}") is forbidden.`,
    );
  }

  return {
    repoReal,
    targetReal,
    relativePosixPath,
    fileMode: targetStat.mode & 0o777,
  };
}

function stripMarkdownCodeFences(raw: string, allowEmbeddedFenceExtraction: boolean): string {
  const normalized = raw.replace(/\r\n/g, '\n');
  const rawLines = normalized.split('\n');

  let firstNonBlank = 0;
  while (firstNonBlank < rawLines.length && rawLines[firstNonBlank].trim() === '') {
    firstNonBlank++;
  }
  let lastNonBlank = rawLines.length - 1;
  while (lastNonBlank >= firstNonBlank && rawLines[lastNonBlank].trim() === '') {
    lastNonBlank--;
  }
  if (firstNonBlank > lastNonBlank) {
    return '';
  }

  const trimmedLines = rawLines.slice(firstNonBlank, lastNonBlank + 1);

  const openMatch = trimmedLines[0].match(/^[ \t]*(`{3,})[^`]*$/);
  if (openMatch && trimmedLines.length >= 2) {
    const fence = openMatch[1];
    const closeRe = new RegExp(`^[ \\t]*${fence}[ \\t]*$`);
    const lastLine = trimmedLines[trimmedLines.length - 1];
    const hasInnerFenceClose = trimmedLines.slice(1, -1).some((line) => closeRe.test(line));
    if (closeRe.test(lastLine) && !hasInnerFenceClose) {
      return trimmedLines.slice(1, -1).join('\n');
    }
  }

  if (allowEmbeddedFenceExtraction) {
    for (let i = 0; i < trimmedLines.length; i++) {
      const m = trimmedLines[i].match(/^[ \t]*(`{3,})[^`]*$/);
      if (!m) continue;
      const fence = m[1];
      const closeRe = new RegExp(`^[ \\t]*${fence}[ \\t]*$`);
      for (let j = i + 1; j < trimmedLines.length; j++) {
        if (closeRe.test(trimmedLines[j])) {
          return trimmedLines.slice(i + 1, j).join('\n');
        }
      }
    }
  }

  return trimmedLines.join('\n');
}

function splitMultiPatterns(rawPattern: string): string[] {
  const segments: string[] = [];
  let current = '';
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let quote: '"' | "'" | '`' | null = null;

  for (let i = 0; i < rawPattern.length; i++) {
    const ch = rawPattern[i];
    const next = rawPattern[i + 1];

    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < rawPattern.length) {
        current += next;
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === '(') depthParen++;
    else if (ch === ')' && depthParen > 0) depthParen--;
    else if (ch === '[') depthBracket++;
    else if (ch === ']' && depthBracket > 0) depthBracket--;
    else if (ch === '{') depthBrace++;
    else if (ch === '}' && depthBrace > 0) depthBrace--;

    if (
      depthParen === 0 &&
      depthBracket === 0 &&
      depthBrace === 0 &&
      ch === '|' &&
      next === '|'
    ) {
      segments.push(current.trim());
      current = '';
      i++;
      continue;
    }

    current += ch;
  }
  segments.push(current.trim());

  if (segments.length <= 1) {
    return [rawPattern.trim()];
  }
  if (segments.some((s) => s.length === 0 || DEGENERATE_META_ONLY_RE.test(s))) {
    return [rawPattern.trim()];
  }
  return segments;
}

function normalizeBlockMetaVars(pattern: string, langKey: AstGrepLanguageKey): string {
  if (langKey !== 'typescript' && langKey !== 'tsx') return pattern;
  if (!pattern.includes('$$$') || !pattern.includes('{')) return pattern;
  return pattern
    .replace(/\{\s*(\$\$\$[A-Z0-9_]*)\s+/g, '{\n$1\n')
    .replace(/\s+(\$\$\$[A-Z0-9_]*)\s*\}/g, '\n$1\n}')
    .replace(/(\$\$\$[A-Z0-9_]*)\s+(?=\$[A-Z0-9_]|\w)/g, '$1\n');
}

function expandAstGrepFixPattern(
  node: SgNode,
  content: string,
  fixPattern: string,
): string | undefined {
  let missingSingleMeta = false;

  const replaced = fixPattern.replace(
    /\$\$\$([A-Z_][A-Z0-9_]*)|\$([A-Z_][A-Z0-9_]*)/g,
    (_full, multiName?: string, singleName?: string) => {
      if (multiName) {
        const nodes = node.getMultipleMatches(multiName);
        if (!nodes || nodes.length === 0) return '';
        const firstIdx = nodes[0].range().start.index;
        const lastIdx = nodes[nodes.length - 1].range().end.index;
        if (firstIdx >= 0 && lastIdx >= firstIdx && lastIdx <= content.length) {
          return content.slice(firstIdx, lastIdx);
        }
        return nodes.map((n) => n.text()).join(' ');
      }
      if (singleName) {
        const matched = node.getMatch(singleName);
        if (!matched) {
          missingSingleMeta = true;
          return '';
        }
        return matched.text();
      }
      return '';
    },
  );

  if (missingSingleMeta) {
    return undefined;
  }
  return replaced;
}

interface PatchRewriteResult {
  strategy: 'ast-grep' | 'line-replace';
  nextContent: string;
  line: number;
  endLine: number;
  beforeSnippet: string;
  afterSnippet: string;
}

function tryAstGrepRewrite(
  originalContent: string,
  finding: Finding,
  rule: ReviewRule,
): PatchRewriteResult | null {
  const pattern = rule.pattern?.trim();
  const fixPattern = rule.fixPattern;
  if (!pattern || !fixPattern || fixPattern.trim().length === 0) {
    return null;
  }

  const sg = getAstGrepModule();
  if (!sg) {
    return null;
  }

  const langKey = inferAstGrepLanguageKey(rule.astGrepLanguage, finding.filePath);
  const sgLang = resolveAstGrepLang(langKey, finding.filePath);

  let root: SgNode;
  try {
    root = sg.parse(sgLang, originalContent).root();
  } catch {
    return null;
  }

  const parts = splitMultiPatterns(pattern);
  const candidates: string[] = [];
  const seenCandidates = new Set<string>();
  const addCandidate = (p: string): void => {
    if (!p || DEGENERATE_META_ONLY_RE.test(p) || seenCandidates.has(p)) return;
    seenCandidates.add(p);
    candidates.push(p);
  };

  for (const part of parts) {
    const normalized = normalizeBlockMetaVars(part, langKey);
    addCandidate(normalized);
    if (normalized !== part) {
      addCandidate(part);
    }
  }

  const matchedNodes: SgNode[] = [];
  const seenSpans = new Set<string>();
  for (const cand of candidates) {
    let nodes: SgNode[];
    try {
      nodes = root.findAll(cand);
    } catch {
      continue;
    }
    for (const node of nodes) {
      const r = node.range();
      const key = `${r.start.index}:${r.end.index}`;
      if (seenSpans.has(key)) continue;
      seenSpans.add(key);
      matchedNodes.push(node);
    }
  }

  if (matchedNodes.length === 0) {
    return null;
  }

  const targetLine = Math.max(1, finding.line);
  const targetEndLine = Math.max(targetLine, finding.endLine ?? targetLine);
  const evidence = (finding.evidenceQuote ?? finding.codeSnippet ?? '').trim();

  interface ScoredMatch {
    node: SgNode;
    startLine: number;
    endLine: number;
    distance: number;
    rangeDelta: number;
    evidenceHit: number;
    spanLength: number;
    startIndex: number;
  }

  const scored: ScoredMatch[] = [];
  for (const node of matchedNodes) {
    const r = node.range();
    const startLine = r.start.line + 1;
    const endLine = r.end.line + 1;
    const distance =
      targetLine >= startLine && targetLine <= endLine
        ? 0
        : targetLine < startLine
          ? startLine - targetLine
          : targetLine - endLine;

    if (distance > AST_GREP_LINE_TOLERANCE) continue;

    const nodeText = node.text();
    const evidenceHit =
      evidence.length > 0 && (nodeText.includes(evidence) || evidence.includes(nodeText.trim()))
        ? 0
        : 1;

    scored.push({
      node,
      startLine,
      endLine,
      distance,
      rangeDelta: Math.abs(startLine - targetLine) + Math.abs(endLine - targetEndLine),
      evidenceHit,
      spanLength: r.end.index - r.start.index,
      startIndex: r.start.index,
    });
  }

  if (scored.length === 0) {
    return null;
  }

  scored.sort(
    (a, b) =>
      a.distance - b.distance ||
      a.evidenceHit - b.evidenceHit ||
      a.rangeDelta - b.rangeDelta ||
      a.spanLength - b.spanLength ||
      a.startIndex - b.startIndex,
  );

  const eol = originalContent.includes('\r\n') ? '\r\n' : '\n';
  const originalLines = originalContent.split(/\r?\n/);

  for (const candidate of scored) {
    const expanded = expandAstGrepFixPattern(candidate.node, originalContent, fixPattern);
    if (expanded === undefined) continue;

    const replacementForFile = eol === '\r\n' ? expanded.replace(/\r?\n/g, '\r\n') : expanded;
    let rewritten: string;
    try {
      const edit = candidate.node.replace(replacementForFile);
      rewritten = root.commitEdits([edit]);
    } catch {
      continue;
    }

    if (rewritten === originalContent) {
      continue;
    }

    const r = candidate.node.range();
    const beforeLines = originalLines.slice(candidate.startLine - 1, candidate.endLine);
    const startLineRaw = originalLines[candidate.startLine - 1] ?? '';
    const endLineRaw = originalLines[candidate.endLine - 1] ?? '';
    const prefix = startLineRaw.slice(0, r.start.column);
    const suffix = endLineRaw.slice(r.end.column);
    const afterSnippet = `${prefix}${expanded.replace(/\r\n/g, '\n')}${suffix}`;

    return {
      strategy: 'ast-grep',
      nextContent: rewritten,
      line: candidate.startLine,
      endLine: candidate.endLine,
      beforeSnippet: beforeLines.join('\n'),
      afterSnippet,
    };
  }

  return null;
}

function extractEmbeddedMarkdownFence(raw: string): string | null {
  const normalized = raw.replace(/\r\n/g, '\n');
  const trimmedLines = normalized.split('\n');
  for (let i = 0; i < trimmedLines.length; i++) {
    const m = trimmedLines[i].match(/^[ \t]*(`{3,})[^`]*$/);
    if (!m) continue;
    const fence = m[1];
    const closeRe = new RegExp(`^[ \\t]*${fence}[ \\t]*$`);
    for (let j = i + 1; j < trimmedLines.length; j++) {
      if (closeRe.test(trimmedLines[j])) {
        return trimmedLines.slice(i + 1, j).join('\n');
      }
    }
  }
  return null;
}

const VIETNAMESE_DIACRITIC_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

const PROSE_LEADING_RE =
  /^(?:nên|hãy|cần|không\s+nên|không\s+được|sử\s+dụng|thêm|xóa|bọc|thay|đổi|kiểm\s+tra|chuyển|đưa|tách|gỡ|cân\s+nhắc|lưu\s+ý|ensure|consider|please|avoid|prefer|replace|remove|refactor|should|must|check\s+that|make\s+sure|remember\s+to)\b/i;

function stripQuotedLiteralsAndComments(line: string): string {
  return line
    .replace(/\/\/.*$/, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
}

function isLikelyProseNotCode(text: string): boolean {
  const lines = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return false;

  for (const line of lines) {
    // Allow explicit code comments
    if (/^(?:\/\/|\/\*|\*|<!--)/.test(line)) continue;
    const withoutStrings = stripQuotedLiteralsAndComments(line).trim();
    if (!withoutStrings) continue;

    // Vietnamese diacritics outside strings/comments are never valid TypeScript/HTML/CSS code
    if (VIETNAMESE_DIACRITIC_RE.test(withoutStrings)) {
      return true;
    }

    // Natural-language imperative sentence lacking code syntax punctuation
    if (
      PROSE_LEADING_RE.test(withoutStrings) &&
      withoutStrings.split(/\s+/).length >= 4 &&
      !/[=;{}[\]()<>:]/.test(withoutStrings)
    ) {
      return true;
    }
  }
  return false;
}

function assertNotProseCode(code: string, sourceLabel: string): void {
  if (isLikelyProseNotCode(code)) {
    throw new Error(
      `Refusing to write natural-language prose (${sourceLabel}) into source file. Only verified code snippets or structured fixes may be auto-applied.`,
    );
  }
}

function normalizeLineForDriftCheck(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

function verifyDiskLinesMatchFinding(
  diskLines: string[],
  finding: Finding,
): void {
  const expectedRaw = (finding.codeSnippet ?? finding.evidenceQuote ?? '').trim();
  if (!expectedRaw) return;

  const normExpected = normalizeLineForDriftCheck(expectedRaw);
  if (normExpected.length === 0) return;

  const normDisk = normalizeLineForDriftCheck(diskLines.join('\n'));
  if (!normDisk) {
    const err = new Error(
      `File "${finding.filePath}" line ${finding.line} changed externally (empty line on disk, expected "${normExpected.slice(0, 80)}"). Rescan before applying fix.`,
    ) as Error & { statusCode?: number };
    err.statusCode = 409;
    throw err;
  }

  const matches =
    normDisk === normExpected ||
    normDisk.includes(normExpected) ||
    normExpected.includes(normDisk);

  if (!matches) {
    const err = new Error(
      `File "${finding.filePath}" changed externally near line ${finding.line} (409 Conflict): disk content no longer matches expected snippet "${normExpected.slice(0, 80)}". Please rescan before auto-fixing.`,
    ) as Error & { statusCode?: number };
    err.statusCode = 409;
    throw err;
  }
}

function ensureAngularOnPushImport(
  content: string,
  eol: string,
): {
  nextContent: string;
  secondaryImportEdit?: { beforeImportText: string; afterImportText: string };
} {
  // Already has ChangeDetectionStrategy imported or referenced in an import statement
  if (/import\s*\{[^}]*\bChangeDetectionStrategy\b[^}]*\}\s*from\s*['"]@angular\/core['"]/.test(content)) {
    return { nextContent: content };
  }

  const importRe = /import\s*\{([^}]*)\}\s*from\s*(['"])@angular\/core\2\s*;?/;
  const match = content.match(importRe);
  if (match && match.index !== undefined) {
    const beforeImportText = match[0];
    const inner = match[1];
    const quote = match[2];
    const hasTrailingSemicolon = beforeImportText.trimEnd().endsWith(';');

    let afterImportText: string;
    if (inner.includes('\n')) {
      const innerLines = inner.split(/\r?\n/);
      const indentMatch = innerLines.find((l) => l.trim().length > 0)?.match(/^([ \t]+)/);
      const memberIndent = indentMatch?.[1] ?? '  ';
      const cleanedInner = inner.replace(/\s+$/, '');
      const needsComma = cleanedInner.trim().length > 0 && !cleanedInner.trimEnd().endsWith(',');
      afterImportText = `import {${cleanedInner}${needsComma ? ',' : ''}${eol}${memberIndent}ChangeDetectionStrategy${eol}} from ${quote}@angular/core${quote}${hasTrailingSemicolon ? ';' : ''}`;
    } else {
      const symbols = inner
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (!symbols.includes('ChangeDetectionStrategy')) {
        symbols.push('ChangeDetectionStrategy');
      }
      afterImportText = `import { ${symbols.join(', ')} } from ${quote}@angular/core${quote}${hasTrailingSemicolon ? ';' : ''}`;
    }

    const nextContent =
      content.slice(0, match.index) +
      afterImportText +
      content.slice(match.index + beforeImportText.length);
    return {
      nextContent,
      secondaryImportEdit: { beforeImportText, afterImportText },
    };
  }

  // Fallback: prepend dedicated import line at the top of the file
  const importLine = `import { ChangeDetectionStrategy } from '@angular/core';`;
  return {
    nextContent: `${importLine}${eol}${content}`,
    secondaryImportEdit: { beforeImportText: '', afterImportText: `${importLine}${eol}` },
  };
}

interface ResolvedReplacementSpec {
  cleanedCode: string;
  startLine: number;
  endLine: number;
  allowEmptyDeletion: boolean;
}

function resolveLineReplacementSpec(
  finding: Finding,
  suggestedCodeOverride?: string,
  allowSuggestionFenceFallback = true,
): ResolvedReplacementSpec {
  if (suggestedCodeOverride !== undefined) {
    const cleaned = stripMarkdownCodeFences(suggestedCodeOverride, false);
    if (cleaned.trim().length === 0) {
      throw new Error('Suggested code override is empty or contains only whitespace.');
    }
    assertNotProseCode(cleaned, 'suggestedCodeOverride');
    return {
      cleanedCode: cleaned,
      startLine: finding.line,
      endLine: finding.endLine ?? finding.line,
      allowEmptyDeletion: false,
    };
  }

  const dynamicSuggestedCode = (finding as Finding & { suggestedCode?: unknown }).suggestedCode;
  if (typeof dynamicSuggestedCode === 'string') {
    const cleaned = stripMarkdownCodeFences(dynamicSuggestedCode, false);
    if (cleaned.trim().length === 0) {
      throw new Error(
        `Finding "${finding.id}" has an empty or whitespace-only suggestedCode value.`,
      );
    }
    assertNotProseCode(cleaned, 'suggestedCode');
    return {
      cleanedCode: cleaned,
      startLine: finding.line,
      endLine: finding.endLine ?? finding.line,
      allowEmptyDeletion: false,
    };
  }

  if (finding.githubSuggestion !== undefined) {
    const rawReplacement = finding.githubSuggestion.replacement;
    const startLine = finding.githubSuggestion.startLine ?? finding.githubSuggestion.endLine;
    const endLine = finding.githubSuggestion.endLine;
    if (rawReplacement === '') {
      return {
        cleanedCode: '',
        startLine,
        endLine,
        allowEmptyDeletion: true,
      };
    }
    const cleaned = stripMarkdownCodeFences(rawReplacement, false);
    if (cleaned.trim().length === 0) {
      throw new Error(
        `Finding "${finding.id}" has an empty or whitespace-only githubSuggestion replacement.`,
      );
    }
    assertNotProseCode(cleaned, 'githubSuggestion');
    return {
      cleanedCode: cleaned,
      startLine,
      endLine,
      allowEmptyDeletion: false,
    };
  }

  // Only extract explicit markdown fenced code blocks from finding.suggestion — NEVER write unfenced prose!
  if (allowSuggestionFenceFallback && typeof finding.suggestion === 'string') {
    const fenced = extractEmbeddedMarkdownFence(finding.suggestion);
    if (fenced !== null && fenced.trim().length > 0) {
      assertNotProseCode(fenced, 'suggestion code block');
      return {
        cleanedCode: fenced,
        startLine: finding.line,
        endLine: finding.endLine ?? finding.line,
        allowEmptyDeletion: false,
      };
    }
  }

  throw new Error(
    `Finding "${finding.id}" does not contain verified replacement code to apply. Provide suggestedCodeOverride, a fenced code block, githubSuggestion, or configure a rule fixPattern.`,
  );
}

function applyLineReplaceRewrite(
  originalContent: string,
  spec: ResolvedReplacementSpec,
  finding: Finding,
): PatchRewriteResult {
  const eol = originalContent.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingNewline = originalContent.endsWith('\n');

  const bodyWithoutTrailingNewline = hasTrailingNewline
    ? originalContent.endsWith('\r\n')
      ? originalContent.slice(0, -2)
      : originalContent.slice(0, -1)
    : originalContent;

  const lines =
    originalContent.length === 0 ? [] : bodyWithoutTrailingNewline.split(/\r?\n/);

  if (
    !Number.isInteger(spec.startLine) ||
    !Number.isInteger(spec.endLine) ||
    spec.startLine < 1 ||
    spec.endLine < spec.startLine ||
    spec.endLine > lines.length
  ) {
    throw new Error(
      `Out-of-bounds line range (${spec.startLine}-${spec.endLine}) for "${finding.filePath}" which has ${lines.length} line(s). File may have changed externally; please rescan.`,
    );
  }

  const startIdx = spec.startLine - 1;
  const endIdx = spec.endLine - 1;

  const beforeLines = lines.slice(startIdx, endIdx + 1);
  verifyDiskLinesMatchFinding(beforeLines, finding);

  let replacementLines: string[];

  if (spec.allowEmptyDeletion && spec.cleanedCode === '') {
    replacementLines = [];
  } else {
    const rawReplacementLines = spec.cleanedCode.split(/\r?\n/);
    const baseIndent = lines[startIdx].match(/^([ \t]*)/)?.[1] ?? '';
    const nonEmptyLines = rawReplacementLines.filter((line) => line.trim().length > 0);
    const commonIndentLen =
      nonEmptyLines.length > 0
        ? Math.min(
            ...nonEmptyLines.map((line) => line.match(/^([ \t]*)/)?.[1].length ?? 0),
          )
        : 0;

    if (baseIndent.length > 0 && commonIndentLen === 0) {
      replacementLines = rawReplacementLines.map((line) =>
        line.trim().length > 0 ? `${baseIndent}${line}` : line,
      );
    } else {
      replacementLines = rawReplacementLines;
    }
  }

  const nextLines = [
    ...lines.slice(0, startIdx),
    ...replacementLines,
    ...lines.slice(endIdx + 1),
  ];

  const nextContent =
    nextLines.length === 0 ? '' : `${nextLines.join(eol)}${hasTrailingNewline ? eol : ''}`;

  return {
    strategy: 'line-replace',
    nextContent,
    line: startIdx + 1,
    endLine: endIdx + 1,
    beforeSnippet: beforeLines.join('\n'),
    afterSnippet: replacementLines.join('\n'),
  };
}

async function writeFileAtomically(
  filePath: string,
  content: string,
  mode?: number,
): Promise<number> {
  const buf = Buffer.from(content, 'utf8');
  const dir = path.dirname(filePath);
  const tmpPath = path.join(
    dir,
    `.prism-patch-${process.pid}-${crypto.randomUUID().slice(0, 12)}.tmp`,
  );

  try {
    await fs.writeFile(tmpPath, buf, mode !== undefined ? { mode } : undefined);
    if (mode !== undefined) {
      await fs.chmod(tmpPath, mode).catch(() => {});
    }
    await fs.rename(tmpPath, filePath);
    return buf.byteLength;
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function rememberLocalPatch(record: StoredLocalPatch): void {
  localPatchStore.set(record.summary.patchId, record);
  while (localPatchStore.size > MAX_STORED_PATCHES) {
    const oldestKey = localPatchStore.keys().next().value;
    if (oldestKey === undefined) break;
    localPatchStore.delete(oldestKey);
  }
}

function splitContentLinesPreservingMeta(content: string): {
  lines: string[];
  eol: string;
  hasTrailingNewline: boolean;
} {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingNewline = content.endsWith('\n');
  const body = hasTrailingNewline
    ? content.endsWith('\r\n')
      ? content.slice(0, -2)
      : content.slice(0, -1)
    : content;
  const lines = content.length === 0 ? [] : body.split(/\r?\n/);
  return { lines, eol, hasTrailingNewline };
}

function linesSliceEquals(lines: string[], startIdx: number, expected: string[]): boolean {
  if (startIdx < 0 || startIdx + expected.length > lines.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (lines[startIdx + i] !== expected[i]) return false;
  }
  return true;
}

function tryTargetedHunkRevert(
  currentContent: string,
  record: StoredLocalPatch,
): string | null {
  if (record.afterLines.length === 0) {
    return null;
  }

  let workingContent = currentContent;

  // 1. Revert secondary import edit first if applicable (e.g. ng-missing-onpush)
  if (record.secondaryImportEdit) {
    const { beforeImportText, afterImportText } = record.secondaryImportEdit;
    const firstIdx = workingContent.indexOf(afterImportText);
    if (firstIdx === -1 || workingContent.indexOf(afterImportText, firstIdx + 1) !== -1) {
      return null;
    }
    workingContent =
      workingContent.slice(0, firstIdx) +
      beforeImportText +
      workingContent.slice(firstIdx + afterImportText.length);
  }

  const { lines, eol, hasTrailingNewline } = splitContentLinesPreservingMeta(workingContent);
  const expectedStartIdx = record.summary.line - 1;
  let targetIdx = -1;

  if (linesSliceEquals(lines, expectedStartIdx, record.afterLines)) {
    targetIdx = expectedStartIdx;
  } else {
    const matches: number[] = [];
    for (let i = 0; i <= lines.length - record.afterLines.length; i++) {
      if (linesSliceEquals(lines, i, record.afterLines)) {
        matches.push(i);
        if (matches.length > 1) break;
      }
    }
    if (matches.length === 1) {
      targetIdx = matches[0];
    }
  }

  if (targetIdx === -1) {
    return null;
  }

  const revertedLines = [
    ...lines.slice(0, targetIdx),
    ...record.beforeLines,
    ...lines.slice(targetIdx + record.afterLines.length),
  ];

  return revertedLines.length === 0
    ? ''
    : `${revertedLines.join(eol)}${hasTrailingNewline ? eol : ''}`;
}

export async function applyFindingFixToLocalFile(
  params: ApplyFindingFixParams,
): Promise<AppliedLocalPatchSummary> {
  const { repoPath, finding, rule, suggestedCodeOverride } = params;
  const { repoReal, targetReal, relativePosixPath, fileMode } = await resolveContainedTargetFile(
    repoPath,
    finding.filePath,
  );

  return withFileLock(targetReal, async () => {
    const beforeContent = await fs.readFile(targetReal, 'utf8');

    const isAstGrepRule =
      suggestedCodeOverride === undefined &&
      rule?.engine === 'ast-grep' &&
      Boolean(rule.pattern?.trim()) &&
      Boolean(rule.fixPattern?.trim());

    let rewrite: PatchRewriteResult | null = null;
    if (isAstGrepRule && rule) {
      rewrite = tryAstGrepRewrite(beforeContent, finding, rule);
      if (!rewrite) {
        // Only fall back to verified githubSuggestion — NEVER silently fall back to prose suggestion!
        if (finding.githubSuggestion !== undefined) {
          const spec = resolveLineReplacementSpec(finding, undefined, false);
          rewrite = applyLineReplaceRewrite(beforeContent, spec, finding);
        } else {
          throw new Error(
            `ast-grep rewrite could not locate a matching AST node near line ${finding.line} in "${relativePosixPath}". The file may have changed externally; refusing to fall back to prose suggestion.`,
          );
        }
      }
    }

    if (!rewrite) {
      const spec = resolveLineReplacementSpec(finding, suggestedCodeOverride, true);
      rewrite = applyLineReplaceRewrite(beforeContent, spec, finding);
    }

    // For ng-missing-onpush, ensure ChangeDetectionStrategy is imported from @angular/core (S2-C3-NEW-02)
    let finalNextContent = rewrite.nextContent;
    let secondaryImportEdit: { beforeImportText: string; afterImportText: string } | undefined;
    if (
      finding.ruleId === 'ng-missing-onpush' &&
      finalNextContent.includes('ChangeDetectionStrategy.OnPush') &&
      !/\bChangeDetectionStrategy\b/.test(beforeContent)
    ) {
      const eol = beforeContent.includes('\r\n') ? '\r\n' : '\n';
      const importFixed = ensureAngularOnPushImport(finalNextContent, eol);
      finalNextContent = importFixed.nextContent;
      secondaryImportEdit = importFixed.secondaryImportEdit;
    }

    const bytesWritten = await writeFileAtomically(targetReal, finalNextContent, fileMode);
    const afterSha256 = sha256Hex(finalNextContent);

    const beforeLines =
      rewrite.beforeSnippet === '' ? [] : rewrite.beforeSnippet.split(/\r?\n/);
    const afterLines =
      rewrite.afterSnippet === '' ? [] : rewrite.afterSnippet.split(/\r?\n/);

    const summary: AppliedLocalPatchSummary = {
      patchId: crypto.randomUUID(),
      findingId: finding.id,
      filePath: relativePosixPath,
      line: rewrite.line,
      endLine: rewrite.endLine,
      strategy: rewrite.strategy,
      beforeSnippet: rewrite.beforeSnippet,
      afterSnippet: rewrite.afterSnippet,
      bytesWritten,
      appliedAt: new Date().toISOString(),
      canUndo: true,
    };

    rememberLocalPatch({
      summary,
      repoReal,
      repoPathRaw: path.resolve(repoPath),
      absoluteFilePath: targetReal,
      beforeContent,
      afterContent: finalNextContent,
      afterSha256,
      fileMode,
      beforeLines,
      afterLines,
      ...(secondaryImportEdit ? { secondaryImportEdit } : {}),
    });

    return { ...summary };
  });
}

export async function undoLocalPatch(
  patchId: string,
  opts?: { force?: boolean },
): Promise<UndoLocalFixResponse> {
  if (typeof patchId !== 'string' || patchId.trim().length === 0) {
    throw new Error('Invalid patchId: patchId is required.');
  }

  const record = localPatchStore.get(patchId);
  if (!record) {
    throw new Error(
      `Patch "${patchId}" không tồn tại hoặc đã được hoàn tác (Patch not found or already reverted).`,
    );
  }

  return withFileLock(record.absoluteFilePath, async () => {
    // Re-check store inside lock in case concurrent undo already reverted this patch
    if (!localPatchStore.has(patchId)) {
      throw new Error(
        `Patch "${patchId}" không tồn tại hoặc đã được hoàn tác (Patch not found or already reverted).`,
      );
    }

    let currentContent: string | null = null;
    try {
      const resolvedCurrent = await fs.realpath(record.absoluteFilePath);
      if (!isContainedInRepo(resolvedCurrent, record.repoReal)) {
        throw new Error(
          `Security violation: "${record.summary.filePath}" now resolves outside repository root.`,
        );
      }
      currentContent = await fs.readFile(resolvedCurrent, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        if (!opts?.force) {
          throw new Error(
            `File "${record.summary.filePath}" đã bị xóa hoặc di chuyển bên ngoài sau khi áp dụng patch (File changed externally). Dùng force=true để khôi phục.`,
          );
        }
        const parentReal = await fs.realpath(path.dirname(record.absoluteFilePath));
        if (parentReal !== record.repoReal && !isContainedInRepo(parentReal, record.repoReal)) {
          throw new Error(
            `Security violation: parent directory of "${record.summary.filePath}" escapes repository root.`,
          );
        }
      } else {
        throw err;
      }
    }

    let contentToWrite = record.beforeContent;

    if (currentContent !== null && !opts?.force) {
      const currentSha256 = sha256Hex(currentContent);
      if (currentSha256 !== record.afterSha256) {
        // Safe targeted hunk revert when another non-overlapping patch modified a different line (S1-C6-06)
        const targetedRevert = tryTargetedHunkRevert(currentContent, record);
        if (targetedRevert !== null) {
          contentToWrite = targetedRevert;
        } else {
          throw new Error(
            `File "${record.summary.filePath}" đã bị chỉnh sửa bên ngoài sau khi áp dụng patch (File changed externally since patch was applied). Không thể hoàn tác an toàn trừ khi bật force.`,
          );
        }
      }
    }

    await writeFileAtomically(record.absoluteFilePath, contentToWrite, record.fileMode);
    localPatchStore.delete(patchId);

    return {
      patchId: record.summary.patchId,
      findingId: record.summary.findingId,
      filePath: record.summary.filePath,
      restored: true,
      revertedAt: new Date().toISOString(),
    };
  });
}

export function listLocalPatchesForRun(repoPath: string): AppliedLocalPatchSummary[] {
  if (typeof repoPath !== 'string' || repoPath.trim().length === 0) {
    return [];
  }

  const resolvedRaw = path.resolve(repoPath);
  let resolvedReal = resolvedRaw;
  try {
    resolvedReal = fsSync.realpathSync(repoPath);
  } catch {
    // Keep resolvedRaw fallback if repoPath is not currently resolvable on disk
  }

  const results: AppliedLocalPatchSummary[] = [];
  for (const record of localPatchStore.values()) {
    if (record.repoReal === resolvedReal || record.repoPathRaw === resolvedRaw) {
      results.push({ ...record.summary });
    }
  }

  return results.reverse();
}

export function clearLocalPatchesForTests(): void {
  localPatchStore.clear();
}
