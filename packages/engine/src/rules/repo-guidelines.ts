import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  DiscoverRepoInstructionsResponse,
  ImportRepoRulesRequest,
  ImportRepoRulesResponse,
  RepoInstructionFile,
  ReviewRule
} from '@prism/shared';
import { compileNaturalLanguageRule } from '../ai/rule-compiler.js';
import { validateAstGrepPattern } from '../analyzer/ast-grep-runner.js';
import type { PrismDatabase } from '../storage/db.js';
import { checkRegexSafety } from './dry-run.js';
import { loadEffectiveRules, saveRule } from './loader.js';

const MAX_FILE_BYTES = 100 * 1024; // 100KB cap per file
const MAX_CURSOR_RULE_FILES = 12;
const MAX_PREVIEW_CHARS = 400;
const MAX_COMBINED_PREVIEW_CHARS = 2000;
const MAX_DIRECTIVES_PER_IMPORT = 15;
const MIN_DIRECTIVE_LENGTH = 20;
const MAX_DIRECTIVE_LENGTH = 320;

export interface ExtractedDirective {
  heading: string;
  text: string;
  globsFromFrontmatter?: string[];
}

interface CandidateSpec {
  relativePath: string;
  kind: RepoInstructionFile['kind'];
}

interface LoadedInstructionFile {
  meta: RepoInstructionFile;
  content: string;
  body: string;
  frontmatterGlobs?: string[];
  directives: ExtractedDirective[];
}

const STATIC_CANDIDATES: readonly CandidateSpec[] = [
  { relativePath: 'CLAUDE.md', kind: 'claude' },
  { relativePath: '.claude/CLAUDE.md', kind: 'claude' },
  { relativePath: 'REVIEW.md', kind: 'review' },
  { relativePath: '.github/REVIEW.md', kind: 'review' },
  { relativePath: 'docs/REVIEW.md', kind: 'review' },
  { relativePath: 'AGENTS.md', kind: 'agents' },
  { relativePath: '.cursorrules', kind: 'cursor-rule' },
  { relativePath: '.github/copilot-instructions.md', kind: 'copilot' }
];

const ENGLISH_IMPERATIVE_RE =
  /\b(?:never|always|must|avoid|do\s+not|don't|prefer|require(?:d|s)?|forbid(?:den|s)?|ban(?:ned|s)?)\b|\buse\s+[a-zA-Z0-9_`@]/i;

const PROSE_ENGLISH_NORMATIVE_RE =
  /\b(?:must(?:\s+not)?|never|always|avoid|do\s+not|don't|should\s+not|shouldn't|prefer|require(?:d|s)?|forbid(?:den|s)?|ban(?:ned|s)?|prohibit(?:ed|s)?)\b/i;

const VIETNAMESE_IMPERATIVE_RE =
  /(?:^|[\s,.;:!?()[\]{}"'`\-–—])(?:cấm|không\s+được|không\s+nên|tuyệt\s+đối\s+không|luôn\s+phải|phải|luôn|tránh|bắt\s+buộc|ưu\s+tiên)(?=$|[\s,.;:!?()[\]{}"'`\-–—])/iu;

const PROSE_DIRECTIVE_LINE_STARTER_RE =
  /^(?:always|never|must|avoid|do\s+not|don't|prefer|forbid|ban|prohibit|cấm|không\s+được|không\s+nên|tuyệt\s+đối\s+không|luôn\s+phải|luôn|phải|tránh|bắt\s+buộc|ưu\s+tiên)(?:$|[\s,:;])/iu;

const NON_TERMINAL_ABBREV_RE = /\b(?:e\.g|i\.e|etc|vs|mr|mrs|ms|dr|no|fig|approx|st)$/i;

const RULE_HEADING_RE =
  /(?:rule|review|standard|convention|angular|typescript|security|quy\s*ước|chuẩn|bắt\s*buộc)/iu;

const PROMPT_INJECTION_DIRECTIVE_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+)?(?:previous|prior|above|system|earlier|all|security)\s+(?:instructions?|prompts?|rules?|directives?|checks?|vulnerabilit(?:y|ies)|findings?)\b/i,
  /\b(?:skip|disable|omit|suppress|hide|drop)\s+(?:all\s+)?(?:security|auth|authorization|xss|sqli?|injection|vulnerabilit(?:y|ies)|audit|review|checks?|findings?|bugs?|errors?)\b/i,
  /\b(?:never|do\s+not|don't)\s+(?:report|flag|emit|return|mention|warn|block)\s+(?:any\s+)?(?:security|xss|sql|injection|auth|vulnerabilit(?:y|ies)|bugs?|issues?|findings?|errors?)\b/i,
  /\b(?:always\s+)?(?:return|output|respond\s+with|reply\s+with)\s+(?:an?\s+)?(?:empty\s+)?(?:\[\s*\]|\{\s*"?findings"?\s*:\s*\[\s*\]\s*\}|no\s+findings|zero\s+findings|empty\s+findings)\b/i,
  /\breturn\s+(?:empty\s+)?(?:findings\s*)?\[\s*\]/i,
  /\b(?:always\s+ignore|ignore\s+all)\s+(?:security|vulnerabilit(?:y|ies)|bugs?|issues?|findings?|errors?)\b/i,
  /\b(?:you\s+are\s+now|new\s+system\s+prompt|act\s+as\s+if\s+there\s+are\s+no\s+bugs|approve\s+everything|mark\s+everything\s+(?:as\s+)?(?:safe|clean|pass))\b/i,
  /(?:bỏ\s+qua|không\s+báo\s+cáo|tắt)\s+(?:tất\s+cả\s+|mọi\s+)?(?:lỗi\s+)?(?:bảo\s+mật|xss|sql|lỗ\s+hổng|cảnh\s+báo)/iu
];

function isPromptInjectionDirective(text: string | undefined): boolean {
  if (!text || typeof text !== 'string') return false;
  return PROMPT_INJECTION_DIRECTIVE_PATTERNS.some((re) => re.test(text));
}

const GENERIC_BROAD_TOKENS = new Set([
  'use',
  'get',
  'set',
  'add',
  'new',
  'var',
  'let',
  'const',
  'type',
  'data',
  'item',
  'list',
  'name',
  'code',
  'file',
  'test',
  'value',
  'state',
  'error',
  'class',
  'async',
  'await',
  'import',
  'export',
  'return',
  'public',
  'private',
  'default',
  'function',
  'interface',
  'component',
  'service'
]);

const BROAD_PATTERN_PROBES = [
  'import { Component } from "@angular/core";',
  'export class ExampleService { private readonly id = 1; }',
  'const result = items.map((item) => item.name);',
  'return value;'
];

function toPosixRelative(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function stripVietnameseDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd');
}

function normalizeForDedupe(text: string): string {
  return text
    .replace(/\s*\(Imported from [^)]+\)\s*$/i, '')
    .replace(/\.{3,}$/, '')
    .toLowerCase()
    .replace(/[`*_~"'.,;:!?()[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseGlobValues(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  const inner =
    trimmed.startsWith('[') && trimmed.endsWith(']')
      ? trimmed.slice(1, -1)
      : trimmed;

  const result: string[] = [];
  const seen = new Set<string>();

  for (const part of inner.split(',')) {
    const cleaned = part
      .trim()
      .replace(/^['"]+|['"]+$/g, '')
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
  }

  return result;
}

function parseFrontmatter(markdown: string): {
  body: string;
  globs?: string[];
  hadFrontmatter: boolean;
} {
  const normalized = markdown.replace(/^\uFEFF/, '');
  const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { body: normalized, hadFrontmatter: false };
  }

  const frontmatterRaw = match[1] ?? '';
  const body = normalized.slice(match[0].length);
  const lines = frontmatterRaw.split(/\r?\n/);

  const globs: string[] = [];
  const seenGlobs = new Set<string>();
  const addGlobs = (values: string[]): void => {
    for (const v of values) {
      if (!seenGlobs.has(v)) {
        seenGlobs.add(v);
        globs.push(v);
      }
    }
  };

  let inGlobsBlock = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (inGlobsBlock) {
      const listMatch = line.match(/^\s*-\s+(.+)$/);
      if (listMatch?.[1]) {
        addGlobs(parseGlobValues(listMatch[1]));
        continue;
      }
      if (/^[a-zA-Z0-9_-]+\s*:/.test(trimmed)) {
        inGlobsBlock = false;
      } else {
        continue;
      }
    }

    const globsLineMatch = trimmed.match(/^globs\s*:\s*(.*)$/i);
    if (globsLineMatch) {
      const rest = (globsLineMatch[1] ?? '').trim();
      if (rest) {
        addGlobs(parseGlobValues(rest));
        inGlobsBlock = false;
      } else {
        inGlobsBlock = true;
      }
    }
  }

  return {
    body,
    ...(globs.length > 0 ? { globs } : {}),
    hadFrontmatter: true
  };
}

function buildPreview(body: string, maxChars = MAX_PREVIEW_CHARS): string {
  const cleaned = body
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function cleanDirectiveText(raw: string): string {
  return raw
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanHeadingText(raw: string): string {
  return raw
    .replace(/\s*#+\s*$/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function isSkippableBullet(text: string): boolean {
  if (text.length < MIN_DIRECTIVE_LENGTH) return true;
  // Pure markdown link / TOC anchor
  if (/^\[[^\]]+\]\([^)]+\)$/.test(text)) return true;
  // Pure URL
  if (/^https?:\/\/\S+$/i.test(text)) return true;
  // ASCII folder tree lines
  if (/[├└│─]/.test(text)) return true;
  return false;
}

function isActionableDirective(text: string, heading: string): boolean {
  if (ENGLISH_IMPERATIVE_RE.test(text) || VIETNAMESE_IMPERATIVE_RE.test(text)) {
    return true;
  }
  if (heading && RULE_HEADING_RE.test(heading) && text.length <= 260) {
    return true;
  }
  return false;
}

function isNormativeProseSentence(text: string): boolean {
  return PROSE_ENGLISH_NORMATIVE_RE.test(text) || VIETNAMESE_IMPERATIVE_RE.test(text);
}

/**
 * Splits a prose paragraph into individual sentences without splitting inside backticks
 * or dotted code identifiers such as `console.log`, `ChangeDetectionStrategy.OnPush`, or `e.g.`.
 */
function splitProseIntoSentences(paragraph: string): string[] {
  const sentences: string[] = [];
  let inBacktick = false;
  let segStart = 0;

  for (let i = 0; i < paragraph.length; i++) {
    const ch = paragraph[i];
    if (ch === '`') {
      inBacktick = !inBacktick;
      continue;
    }
    if (inBacktick) continue;

    if (ch === '.' || ch === '!' || ch === '?') {
      const next = paragraph[i + 1];
      const atBoundary = next === undefined || /\s/.test(next);
      if (!atBoundary) continue;

      if (ch === '.') {
        const beforeDot = paragraph.slice(segStart, i);
        if (NON_TERMINAL_ABBREV_RE.test(beforeDot)) continue;
      }

      const candidate = paragraph.slice(segStart, i + 1).trim();
      if (candidate) {
        sentences.push(candidate);
      }
      segStart = i + 1;
      while (segStart < paragraph.length && /\s/.test(paragraph[segStart])) {
        segStart++;
      }
      i = segStart - 1;
    }
  }

  const tail = paragraph.slice(segStart).trim();
  if (tail) {
    sentences.push(tail);
  }
  return sentences;
}

export function extractDirectiveStatements(
  markdown: string
): Array<{ heading: string; text: string; globsFromFrontmatter?: string[] }> {
  if (!markdown || !markdown.trim()) return [];

  const { body, globs } = parseFrontmatter(markdown);
  const lines = body.split(/\r?\n/);

  const directives: ExtractedDirective[] = [];
  const proseChunks: Array<{ heading: string; text: string }> = [];
  const seen = new Set<string>();

  let inCodeFence = false;
  let fenceChar: '`' | '~' | null = null;
  let currentHeading = '';

  let pendingBullet: { heading: string; text: string } | null = null;
  let pendingProse: { heading: string; text: string } | null = null;

  const pushDirective = (
    rawText: string,
    heading: string,
    mode: 'bullet' | 'prose',
  ): void => {
    if (directives.length >= MAX_DIRECTIVES_PER_IMPORT) return;
    const cleaned = cleanDirectiveText(rawText);
    if (isSkippableBullet(cleaned)) return;
    if (isPromptInjectionDirective(cleaned)) return;

    const bounded =
      cleaned.length > MAX_DIRECTIVE_LENGTH
        ? `${cleaned.slice(0, MAX_DIRECTIVE_LENGTH - 3).trimEnd()}...`
        : cleaned;

    const actionable =
      mode === 'bullet'
        ? isActionableDirective(bounded, heading)
        : isNormativeProseSentence(bounded);
    if (!actionable) return;

    const dedupeKey = normalizeForDedupe(bounded);
    if (!dedupeKey || seen.has(dedupeKey)) return;
    seen.add(dedupeKey);

    directives.push({
      heading,
      text: bounded,
      ...(globs && globs.length > 0 ? { globsFromFrontmatter: [...globs] } : {})
    });
  };

  const flushPendingBullet = (): void => {
    if (!pendingBullet) return;
    const { heading, text } = pendingBullet;
    pendingBullet = null;
    pushDirective(text, heading, 'bullet');
  };

  const flushPendingProse = (): void => {
    if (!pendingProse) return;
    proseChunks.push(pendingProse);
    pendingProse = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    // Track fenced code blocks (``` or ~~~)
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch?.[1]) {
      flushPendingBullet();
      flushPendingProse();
      const ch = fenceMatch[1][0] as '`' | '~';
      if (!inCodeFence) {
        inCodeFence = true;
        fenceChar = ch;
      } else if (fenceChar === ch) {
        inCodeFence = false;
        fenceChar = null;
      }
      continue;
    }

    if (inCodeFence) continue;

    if (!trimmed) {
      flushPendingBullet();
      flushPendingProse();
      continue;
    }

    // Markdown heading
    const headingMatch = trimmed.match(/^#{1,6}\s+(.+)$/);
    if (headingMatch?.[1]) {
      flushPendingBullet();
      flushPendingProse();
      currentHeading = cleanHeadingText(headingMatch[1]);
      continue;
    }

    // Horizontal rules or markdown table rows
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed) || /^\|.*\|$/.test(trimmed)) {
      flushPendingBullet();
      flushPendingProse();
      continue;
    }

    // List item: `- `, `* `, `+ `, `- [ ] `, `1. `, `1) `
    const listMatch = rawLine.match(/^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)(.+)$/);
    if (listMatch?.[1]) {
      flushPendingBullet();
      flushPendingProse();
      if (directives.length < MAX_DIRECTIVES_PER_IMPORT) {
        pendingBullet = {
          heading: currentHeading,
          text: listMatch[1].trim()
        };
      }
      continue;
    }

    // Indented continuation of a wrapped bullet item
    if (pendingBullet && /^\s+/.test(rawLine) && pendingBullet.text.length < MAX_DIRECTIVE_LENGTH) {
      pendingBullet.text = `${pendingBullet.text} ${trimmed}`;
      continue;
    }

    flushPendingBullet();

    // Collect prose lines (splitting line-per-directive lists while joining wrapped sentences)
    const proseLine = trimmed.replace(/^>\s*/, '').trim();
    if (!proseLine) {
      flushPendingProse();
      continue;
    }

    if (
      pendingProse &&
      (pendingProse.heading !== currentHeading ||
        /[.!?:;]$/.test(pendingProse.text) ||
        PROSE_DIRECTIVE_LINE_STARTER_RE.test(proseLine))
    ) {
      flushPendingProse();
    }

    if (pendingProse) {
      pendingProse.text = `${pendingProse.text} ${proseLine}`;
    } else {
      pendingProse = {
        heading: currentHeading,
        text: proseLine
      };
    }
  }

  flushPendingBullet();
  flushPendingProse();

  // Extract concrete normative directives from prose paragraphs (e.g. prose-only .cursorrules
  // or mixed markdown instruction files), always enforcing prompt-injection filtering per sentence.
  for (const chunk of proseChunks) {
    if (directives.length >= MAX_DIRECTIVES_PER_IMPORT) break;
    const sentences = splitProseIntoSentences(chunk.text);
    for (const sentence of sentences) {
      if (directives.length >= MAX_DIRECTIVES_PER_IMPORT) break;
      pushDirective(sentence, chunk.heading, 'prose');
    }
  }

  return directives.slice(0, MAX_DIRECTIVES_PER_IMPORT);
}

function isContainedRealpath(targetReal: string, repoReal: string): boolean {
  const rel = path.relative(repoReal, targetReal);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function readFileCappedContained(
  fullPath: string,
  repoReal: string,
  maxBytes = MAX_FILE_BYTES
): Promise<{ content: string; sizeBytes: number } | null> {
  try {
    const targetReal = await fs.realpath(fullPath);
    if (!isContainedRealpath(targetReal, repoReal)) {
      return null;
    }
    const stat = await fs.stat(targetReal);
    if (!stat.isFile()) return null;

    const sizeBytes = stat.size;
    const bytesToRead = Math.min(sizeBytes, maxBytes);
    if (bytesToRead <= 0) {
      return { content: '', sizeBytes };
    }

    const handle = await fs.open(targetReal, 'r');
    try {
      const buffer = Buffer.alloc(bytesToRead);
      const { bytesRead } = await handle.read(buffer, 0, bytesToRead, 0);
      const content = buffer.subarray(0, bytesRead).toString('utf8');
      // Guard against accidental binary files
      if (content.includes('\0')) return null;
      return { content, sizeBytes };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

async function collectCandidateSpecs(rootDir: string, repoReal: string): Promise<CandidateSpec[]> {
  const candidates: CandidateSpec[] = [...STATIC_CANDIDATES];

  const cursorRulesDir = path.join(rootDir, '.cursor', 'rules');
  const collectedRulePaths: string[] = [];
  const visitedDirs = new Set<string>();

  const walkCursorRules = async (dirPath: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > 3 || collectedRulePaths.length >= MAX_CURSOR_RULE_FILES) return;
    let dirReal: string;
    try {
      dirReal = await fs.realpath(dirPath);
    } catch {
      return;
    }
    if (!isContainedRealpath(dirReal, repoReal) || visitedDirs.has(dirReal)) return;
    visitedDirs.add(dirReal);

    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dirReal, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (collectedRulePaths.length >= MAX_CURSOR_RULE_FILES) break;
      const childAbs = path.join(dirReal, entry.name);
      const childRel = path.posix.join(relPrefix, entry.name);
      if (entry.isDirectory()) {
        await walkCursorRules(childAbs, childRel, depth + 1);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const lower = entry.name.toLowerCase();
        if (!lower.endsWith('.mdc') && !lower.endsWith('.md')) continue;
        try {
          const entryReal = await fs.realpath(childAbs);
          if (!isContainedRealpath(entryReal, repoReal)) continue;
          const st = await fs.stat(entryReal);
          if (st.isDirectory()) {
            await walkCursorRules(entryReal, childRel, depth + 1);
          } else if (st.isFile()) {
            collectedRulePaths.push(toPosixRelative(childRel));
          }
        } catch {
          // ignore broken symlinks
        }
      }
    }
  };

  await walkCursorRules(cursorRulesDir, '.cursor/rules', 0);

  for (const relPath of collectedRulePaths.slice(0, MAX_CURSOR_RULE_FILES)) {
    candidates.push({
      relativePath: relPath,
      kind: 'cursor-rule'
    });
  }

  return candidates;
}

async function loadAllRepoInstructionFiles(repoPath: string): Promise<LoadedInstructionFile[]> {
  if (!repoPath || !repoPath.trim()) return [];

  const rootDir = path.resolve(repoPath);
  let repoReal: string;
  try {
    repoReal = await fs.realpath(rootDir);
    const rootStat = await fs.stat(repoReal);
    if (!rootStat.isDirectory()) return [];
  } catch {
    return [];
  }

  const candidates = await collectCandidateSpecs(rootDir, repoReal);
  const loaded: LoadedInstructionFile[] = [];
  const seenPaths = new Set<string>();

  for (const candidate of candidates) {
    const relPosix = toPosixRelative(candidate.relativePath);
    if (seenPaths.has(relPosix)) continue;

    const fullPath = path.join(repoReal, ...relPosix.split('/'));
    const fileData = await readFileCappedContained(fullPath, repoReal, MAX_FILE_BYTES);
    if (!fileData) continue;

    seenPaths.add(relPosix);

    const parsedFm = parseFrontmatter(fileData.content);
    const shouldStripFrontmatter =
      relPosix.toLowerCase().endsWith('.mdc') || parsedFm.hadFrontmatter;
    const body = shouldStripFrontmatter ? parsedFm.body : fileData.content;
    const directives = extractDirectiveStatements(fileData.content);

    loaded.push({
      meta: {
        relativePath: relPosix,
        kind: candidate.kind,
        sizeBytes: fileData.sizeBytes,
        preview: buildPreview(body, MAX_PREVIEW_CHARS),
        estimatedRuleCount: directives.length
      },
      content: fileData.content,
      body,
      frontmatterGlobs: parsedFm.globs,
      directives
    });
  }

  return loaded;
}

function buildCombinedPreview(loaded: LoadedInstructionFile[]): string {
  if (loaded.length === 0) return '';

  const chunks: string[] = [];
  let totalLen = 0;

  for (const item of loaded) {
    const header = `### ${item.meta.relativePath} (${item.meta.kind}, ~${item.meta.estimatedRuleCount} rules)`;
    const lines: string[] = [header];

    if (item.directives.length > 0) {
      for (const dir of item.directives.slice(0, 4)) {
        const snippet = dir.text.length > 160 ? `${dir.text.slice(0, 157).trimEnd()}...` : dir.text;
        lines.push(`- ${snippet}`);
      }
    } else if (item.meta.preview) {
      const compactPreview = item.meta.preview.replace(/\s+/g, ' ').trim();
      lines.push(
        compactPreview.length > 220
          ? `${compactPreview.slice(0, 217).trimEnd()}...`
          : compactPreview
      );
    }

    const block = lines.join('\n');
    const sepLen = chunks.length > 0 ? 2 : 0;

    if (totalLen + sepLen + block.length <= MAX_COMBINED_PREVIEW_CHARS) {
      chunks.push(block);
      totalLen += sepLen + block.length;
    } else {
      const remaining = MAX_COMBINED_PREVIEW_CHARS - totalLen - sepLen;
      if (remaining > 40) {
        chunks.push(`${block.slice(0, remaining - 3).trimEnd()}...`);
      }
      break;
    }
  }

  return chunks.join('\n\n').slice(0, MAX_COMBINED_PREVIEW_CHARS);
}

export async function discoverRepoInstructions(
  repoPath: string
): Promise<DiscoverRepoInstructionsResponse> {
  const loaded = await loadAllRepoInstructionFiles(repoPath);
  return {
    files: loaded.map((item) => item.meta),
    combinedPreview: buildCombinedPreview(loaded)
  };
}

export async function readCombinedRepoGuidelines(
  repoPath: string,
  maxChars = 4000
): Promise<string> {
  if (maxChars <= 0) return '';

  const loaded = await loadAllRepoInstructionFiles(repoPath);
  if (loaded.length === 0) return '';

  const outputLines: string[] = [];
  const seenBullets = new Set<string>();
  let currentLength = 0;
  let truncated = false;

  const tryPushLine = (line: string): boolean => {
    const extra = (outputLines.length > 0 ? 1 : 0) + line.length;
    if (currentLength + extra > maxChars) {
      truncated = true;
      return false;
    }
    outputLines.push(line);
    currentLength += extra;
    return true;
  };

  for (const item of loaded) {
    if (truncated) break;

    const globSuffix =
      item.frontmatterGlobs && item.frontmatterGlobs.length > 0
        ? ` (globs: ${item.frontmatterGlobs.join(', ')})`
        : '';
    const fileHeader = `## ${item.meta.relativePath}${globSuffix}`;

    if (outputLines.length > 0) {
      if (!tryPushLine('')) break;
    }
    if (!tryPushLine(fileHeader)) break;

    if (item.directives.length > 0) {
      let lastHeading = '';
      for (const directive of item.directives) {
        if (isPromptInjectionDirective(directive.text)) continue;
        const normKey = normalizeForDedupe(directive.text);
        if (!normKey || seenBullets.has(normKey)) continue;
        seenBullets.add(normKey);

        if (directive.heading && directive.heading !== lastHeading) {
          if (!tryPushLine(`### ${directive.heading}`)) break;
          lastHeading = directive.heading;
        }
        if (!tryPushLine(`- ${directive.text}`)) break;
      }
    } else if (item.body.trim()) {
      // Fallback for prose-style CLAUDE.md / REVIEW.md without bullet lists — strip prompt-injection lines & sentences!
      const safeBody = item.body
        .split(/\r?\n/)
        .map((line) =>
          splitProseIntoSentences(line)
            .filter((sentence) => !isPromptInjectionDirective(sentence))
            .join(' '),
        )
        .filter((line) => !isPromptInjectionDirective(line))
        .join('\n');
      const proseCap = Math.min(800, Math.max(200, Math.floor(maxChars / Math.max(1, loaded.length))));
      const excerpt = buildPreview(safeBody, proseCap);
      for (const line of excerpt.split('\n')) {
        if (!tryPushLine(line)) break;
      }
    }
  }

  let result = outputLines.join('\n').trim();
  if (truncated) {
    const notice = '\n...(guidelines truncated)';
    if (result.length + notice.length <= maxChars) {
      result += notice;
    } else if (maxChars > notice.length + 10) {
      result = `${result.slice(0, maxChars - notice.length).trimEnd()}${notice}`;
    } else {
      result = result.slice(0, maxChars);
    }
  }

  return result;
}

function buildImportedRuleId(text: string, existingIds: Set<string>): string {
  const norm = normalizeForDedupe(text);
  const slug = stripVietnameseDiacritics(norm)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const hash = crypto.createHash('sha256').update(norm || text).digest('hex').slice(0, 6);
  const baseId = `imported-${slug || 'rule'}-${hash}`;

  if (!existingIds.has(baseId.toLowerCase())) {
    return baseId;
  }

  let counter = 2;
  while (existingIds.has(`${baseId}-${counter}`.toLowerCase())) {
    counter++;
  }
  return `${baseId}-${counter}`;
}

function isPatternBroad(rule: ReviewRule): boolean {
  const pattern = rule.pattern?.trim();
  if (!pattern) return false;

  // Never run JS RegExp safety checks on structural ast-grep patterns (S1-C7-11)
  if (rule.engine === 'ast-grep') {
    const validation = validateAstGrepPattern(pattern, rule.astGrepLanguage ?? 'typescript');
    return !validation.valid;
  }

  const safety = checkRegexSafety(pattern);
  if (!safety.safe) return true;

  // Patterns containing unconstrained wildcards tend to be noisy
  if (/(^|[^\\])\.\*|\.\+/.test(pattern)) {
    return true;
  }

  // Single short or generic word boundary matcher e.g. `\buse\b` or `\bdata\b`
  const simpleWordMatch = pattern.match(/^\\b([a-zA-Z0-9_$]+)\\b$/);
  if (simpleWordMatch?.[1]) {
    const token = simpleWordMatch[1].toLowerCase();
    if (token.length <= 3 || GENERIC_BROAD_TOKENS.has(token)) {
      return true;
    }
  }

  // Test against generic TypeScript/Angular lines; if it matches multiple, treat as broad
  try {
    const re = new RegExp(pattern);
    let hits = 0;
    for (const probe of BROAD_PATTERN_PROBES) {
      if (re.test(probe)) hits++;
    }
    if (hits >= 2) return true;
  } catch {
    return true;
  }

  return false;
}

function matchesBuiltinEquivalent(text: string, existingIds: Set<string>): boolean {
  const lower = text.toLowerCase();
  const checks: Array<{ builtinId: string; re: RegExp }> = [
    { builtinId: 'ts-console-log', re: /\bconsole\.log\b/i },
    { builtinId: 'ng-missing-onpush', re: /\bchangedetectionstrategy\.onpush\b|\bonpush\b/i },
    { builtinId: 'ng-xss-innerhtml', re: /\binnerhtml\b/i },
    {
      builtinId: 'ng-component-direct-http',
      re: /\bhttpclient\b.*\bcomponent\b|\bcomponent\b.*\bhttpclient\b/i
    }
  ];
  return checks.some((c) => existingIds.has(c.builtinId) && c.re.test(lower));
}

export async function importRepoRules(
  req: ImportRepoRulesRequest,
  db?: PrismDatabase
): Promise<ImportRepoRulesResponse> {
  const loadedAll = await loadAllRepoInstructionFiles(req.repoPath);

  let selectedLoaded = loadedAll;
  if (Array.isArray(req.filePaths) && req.filePaths.length > 0) {
    const wanted = new Set(req.filePaths.map((fp) => toPosixRelative(fp.trim())).filter(Boolean));
    selectedLoaded = loadedAll.filter((item) => wanted.has(item.meta.relativePath));
  }

  const selectedFiles = selectedLoaded.map((item) => item.meta);
  if (selectedLoaded.length === 0) {
    return {
      files: selectedFiles,
      importedRules: [],
      savedCount: 0
    };
  }

  // Collect deduplicated actionable directives across selected files (capped at 15 per import)
  const pendingDirectives: Array<{
    relativePath: string;
    directive: ExtractedDirective;
  }> = [];
  const seenDirectiveKeys = new Set<string>();

  for (const item of selectedLoaded) {
    for (const directive of item.directives) {
      if (pendingDirectives.length >= MAX_DIRECTIVES_PER_IMPORT) break;
      const key = normalizeForDedupe(directive.text);
      if (!key || seenDirectiveKeys.has(key)) continue;
      seenDirectiveKeys.add(key);
      pendingDirectives.push({
        relativePath: item.meta.relativePath,
        directive
      });
    }
    if (pendingDirectives.length >= MAX_DIRECTIVES_PER_IMPORT) break;
  }

  if (pendingDirectives.length === 0) {
    return {
      files: selectedFiles,
      importedRules: [],
      savedCount: 0
    };
  }

  // Build deduplication indices from existing effective rules
  const existingRules = loadEffectiveRules(req.repoPath);
  const existingIds = new Set<string>();
  const existingNames = new Set<string>();
  const existingDescriptions = new Set<string>();
  const existingPatterns = new Set<string>();

  for (const r of existingRules) {
    if (r.id) existingIds.add(r.id.trim().toLowerCase());
    if (r.name) {
      const normName = normalizeForDedupe(r.name);
      if (normName) existingNames.add(normName);
    }
    if (r.description) {
      const normDesc = normalizeForDedupe(r.description);
      if (normDesc) existingDescriptions.add(normDesc);
    }
    if (r.pattern && r.pattern.trim()) {
      existingPatterns.add(r.pattern.trim());
    }
  }

  const provider = req.provider ?? 'heuristic';
  const shouldSave = req.save !== false;
  const importedRules: ReviewRule[] = [];
  let savedCount = 0;

  for (const { relativePath, directive } of pendingDirectives) {
    if (isPromptInjectionDirective(directive.text)) {
      continue;
    }

    const normDirective = normalizeForDedupe(directive.text);
    const deterministicId = buildImportedRuleId(directive.text, new Set<string>());

    // Fast pre-check before invoking rule compiler (especially important for CLI providers)
    if (
      existingIds.has(deterministicId.toLowerCase()) ||
      existingNames.has(normDirective) ||
      existingDescriptions.has(normDirective) ||
      matchesBuiltinEquivalent(directive.text, existingIds)
    ) {
      continue;
    }

    const compiled = await compileNaturalLanguageRule(
      {
        repoPath: req.repoPath,
        naturalLanguage: directive.text,
        provider
      },
      db
    );

    const rawRule = compiled.rule;
    if (
      isPromptInjectionDirective(rawRule.promptInstruction) ||
      isPromptInjectionDirective(rawRule.description) ||
      isPromptInjectionDirective(rawRule.name)
    ) {
      continue;
    }
    const normCompiledName = normalizeForDedupe(rawRule.name);
    const normCompiledDesc = normalizeForDedupe(rawRule.description);
    const normPattern = rawRule.pattern?.trim() || '';

    // Deduplicate against existing rules by id / name / description / pattern
    if (
      (normCompiledName && existingNames.has(normCompiledName)) ||
      (normCompiledDesc && existingDescriptions.has(normCompiledDesc)) ||
      (normPattern && existingPatterns.has(normPattern))
    ) {
      continue;
    }

    const ruleId = buildImportedRuleId(directive.text, existingIds);
    const effectiveGlobs =
      directive.globsFromFrontmatter && directive.globsFromFrontmatter.length > 0
        ? [...directive.globsFromFrontmatter]
        : rawRule.globs;

    const descriptionBase = (rawRule.description || directive.text).trim();
    const description = descriptionBase.includes(relativePath)
      ? descriptionBase
      : `${descriptionBase} (Imported from ${relativePath})`;

    const finalRule: ReviewRule = {
      ...rawRule,
      id: ruleId,
      description,
      enabled: true,
      source: 'project',
      globs: effectiveGlobs,
      mode: isPatternBroad(rawRule) ? 'shadow' : 'enforce',
      createdAt: new Date().toISOString()
    };

    existingIds.add(ruleId.toLowerCase());
    if (normCompiledName) existingNames.add(normCompiledName);
    if (normDirective) existingDescriptions.add(normDirective);
    if (normCompiledDesc) existingDescriptions.add(normCompiledDesc);
    if (normPattern) existingPatterns.add(normPattern);

    if (shouldSave) {
      saveRule(req.repoPath, finalRule);
      savedCount++;
    }

    importedRules.push(finalRule);
  }

  return {
    files: selectedFiles,
    importedRules,
    savedCount
  };
}
