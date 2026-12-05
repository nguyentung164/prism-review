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
}

const MAX_STORED_PATCHES = 100;
const AST_GREP_LINE_TOLERANCE = 2;
const DEGENERATE_META_ONLY_RE = /^[\s;]*(?:\$\$\$|\$)[A-Z0-9_]*[\s;]*$/;

const localPatchStore = new Map<string, StoredLocalPatch>();
let cachedSgModule: AstGrepModule | null | undefined;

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

interface ResolvedReplacementSpec {
  cleanedCode: string;
  startLine: number;
  endLine: number;
  allowEmptyDeletion: boolean;
}

function resolveLineReplacementSpec(
  finding: Finding,
  suggestedCodeOverride?: string,
): ResolvedReplacementSpec {
  if (suggestedCodeOverride !== undefined) {
    const cleaned = stripMarkdownCodeFences(suggestedCodeOverride, false);
    if (cleaned.trim().length === 0) {
      throw new Error('Suggested code override is empty or contains only whitespace.');
    }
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
    return {
      cleanedCode: cleaned,
      startLine,
      endLine,
      allowEmptyDeletion: false,
    };
  }

  if (typeof finding.suggestion === 'string') {
    const cleaned = stripMarkdownCodeFences(finding.suggestion, true);
    if (cleaned.trim().length > 0) {
      return {
        cleanedCode: cleaned,
        startLine: finding.line,
        endLine: finding.endLine ?? finding.line,
        allowEmptyDeletion: false,
      };
    }
  }

  throw new Error(
    `Finding "${finding.id}" does not contain suggested code to apply. Provide suggestedCodeOverride or configure a rule fixPattern.`,
  );
}

function applyLineReplaceRewrite(
  originalContent: string,
  spec: ResolvedReplacementSpec,
): PatchRewriteResult {
  const eol = originalContent.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingNewline = originalContent.endsWith('\n');

  const bodyWithoutTrailingNewline = hasTrailingNewline
    ? originalContent.endsWith('\r\n')
      ? originalContent.slice(0, -2)
      : originalContent.slice(0, -1)
    : originalContent;

  const lines =
    originalContent.length === 0 ? [''] : bodyWithoutTrailingNewline.split(/\r?\n/);

  const startIdx = Math.max(0, Math.min(lines.length - 1, spec.startLine - 1));
  const endIdx = Math.max(startIdx, Math.min(lines.length - 1, spec.endLine - 1));

  const beforeLines = lines.slice(startIdx, endIdx + 1);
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

export async function applyFindingFixToLocalFile(
  params: ApplyFindingFixParams,
): Promise<AppliedLocalPatchSummary> {
  const { repoPath, finding, rule, suggestedCodeOverride } = params;
  const { repoReal, targetReal, relativePosixPath, fileMode } = await resolveContainedTargetFile(
    repoPath,
    finding.filePath,
  );

  const beforeContent = await fs.readFile(targetReal, 'utf8');

  let rewrite: PatchRewriteResult | null = null;
  if (
    suggestedCodeOverride === undefined &&
    rule?.engine === 'ast-grep' &&
    Boolean(rule.pattern?.trim()) &&
    Boolean(rule.fixPattern?.trim())
  ) {
    rewrite = tryAstGrepRewrite(beforeContent, finding, rule);
  }

  if (!rewrite) {
    const spec = resolveLineReplacementSpec(finding, suggestedCodeOverride);
    rewrite = applyLineReplaceRewrite(beforeContent, spec);
  }

  const bytesWritten = await writeFileAtomically(targetReal, rewrite.nextContent, fileMode);
  const afterSha256 = sha256Hex(rewrite.nextContent);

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
    afterContent: rewrite.nextContent,
    afterSha256,
    fileMode,
  });

  return { ...summary };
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

  if (currentContent !== null && !opts?.force) {
    const currentSha256 = sha256Hex(currentContent);
    if (currentSha256 !== record.afterSha256) {
      throw new Error(
        `File "${record.summary.filePath}" đã bị chỉnh sửa bên ngoài sau khi áp dụng patch (File changed externally since patch was applied). Không thể hoàn tác an toàn trừ khi bật force.`,
      );
    }
  }

  await writeFileAtomically(record.absoluteFilePath, record.beforeContent, record.fileMode);
  localPatchStore.delete(patchId);

  return {
    patchId: record.summary.patchId,
    findingId: record.summary.findingId,
    filePath: record.summary.filePath,
    restored: true,
    revertedAt: new Date().toISOString(),
  };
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
