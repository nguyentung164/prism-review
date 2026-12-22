import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  DiscoverRepoInstructionsResponse,
  ImportRepoRulesRequest,
  ImportRepoRulesResponse,
  RepoInstructionFile,
  RepoInstructionKind,
  ReviewRule
} from '@prism/shared';
import {
  compileNaturalLanguageRulesBatch,
  compileRuleHeuristically
} from '../ai/rule-compiler.js';
import { validateAstGrepPattern } from '../analyzer/ast-grep-runner.js';
import { createRepoReader } from '../git/repo-reader.js';
import type { PrismDatabase } from '../storage/db.js';
import { checkRegexSafety } from './dry-run.js';
import { loadEffectiveRules, matchesGlobs, saveRule } from './loader.js';

const MAX_FILE_BYTES = 200 * 1024; // 200KB cap per file (handles full project-lessons.md safely)
const MAX_CURSOR_RULE_FILES = 12;
const MAX_DISCOVERED_FILES = 32;
const MAX_MONOREPO_WALK_DEPTH = 4;
const MAX_DOCS_WALK_DEPTH = 2;
const MAX_PREVIEW_CHARS = 400;
const MAX_COMBINED_PREVIEW_CHARS = 2400;
const DEFAULT_MAX_DIRECTIVES_PER_FILE = 15;
const DEFAULT_IMPORT_RULES_PER_FILE = 12;
const MAX_IMPORT_RULES_PER_FILE = 25;
const MAX_TOTAL_IMPORT_RULES = 120;
const AI_IMPORT_BATCH_SIZE = 12;
const AI_IMPORT_BATCH_CONCURRENCY = 3;
const AI_IMPORT_BATCH_TIMEOUT_MS = 50_000;
const AI_IMPORT_TOTAL_BUDGET_MS = 90_000;
const MIN_DIRECTIVE_LENGTH = 20;
const MAX_DIRECTIVE_LENGTH = 340;

const IGNORED_WALK_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.nuxt',
  '.angular',
  '.dart_tool',
  '.gradle',
  '.idea',
  '.vscode',
  '.turbo',
  '.cache',
  '.review-rules',
  'coverage',
  'vendor',
  'pods',
  'patches',
  'generated',
  'tmp',
  'temp',
  'logs',
  'work-items',
  'evidence',
  'test-results',
  'playwright-report',
  '__pycache__',
  '.venv',
  'venv'
]);

const NESTED_INSTRUCTION_FILENAMES = new Map<string, RepoInstructionKind>([
  ['agents.md', 'agents'],
  ['claude.md', 'claude'],
  ['review.md', 'review']
]);

const DOCS_LESSONS_RE = /(?:^|[-_.\s])(lessons?|post[-_]?mortems?|pitfalls?)(?:$|[-_.\s])/i;
const DOCS_GUIDELINES_RE =
  /(?:^|[-_.\s])(guidelines?|conventions?|coding[-_]?standards?|review[-_]?guide|architecture[-_]?rules?|best[-_]?practices?)(?:$|[-_.\s])/i;

export interface ExtractedDirective {
  heading: string;
  text: string;
  globsFromFrontmatter?: string[];
}

interface CandidateSpec {
  relativePath: string;
  kind: RepoInstructionKind;
}

export interface LoadedInstructionFile {
  meta: RepoInstructionFile;
  content: string;
  body: string;
  frontmatterGlobs?: string[];
  scopeDir: string | null;
  scopeGlobs: string[];
  scopeLabel: string;
  directives: ExtractedDirective[];
}

export interface RepoGuidelinesBundle {
  repoPath: string;
  files: LoadedInstructionFile[];
  /** Returns path-scoped guidelines tailored to the target file paths (or all if empty). */
  resolveForFiles: (filePaths: string[], maxChars?: number) => string;
}

const STATIC_CANDIDATES: readonly CandidateSpec[] = [
  { relativePath: 'AGENTS.md', kind: 'agents' },
  { relativePath: 'CLAUDE.md', kind: 'claude' },
  { relativePath: '.claude/CLAUDE.md', kind: 'claude' },
  { relativePath: 'REVIEW.md', kind: 'review' },
  { relativePath: '.github/REVIEW.md', kind: 'review' },
  { relativePath: 'docs/REVIEW.md', kind: 'review' },
  { relativePath: '.cursorrules', kind: 'cursor-rule' },
  { relativePath: '.github/copilot-instructions.md', kind: 'copilot' }
];

const ENGLISH_IMPERATIVE_RE =
  /\b(?:never|always|must|avoid|do\s+not|don't|prefer|require(?:d|s)?|forbid(?:den|s)?|ban(?:ned|s)?)\b|\buse\s+[a-zA-Z0-9_`@]/i;

const PROSE_ENGLISH_NORMATIVE_RE =
  /\b(?:must(?:\s+not)?|never|always|avoid|do\s+not|don't|should\s+not|shouldn't|prefer|require(?:d|s)?|forbid(?:den|s)?|ban(?:ned|s)?|prohibit(?:ed|s)?)\b/i;

const VIETNAMESE_IMPERATIVE_RE =
  /(?:^|[\s,.;:!?()[\]{}"'`\-–—])(?:cấm|không\s+(?:được|nên|dùng|đặt|commit|trộn|gọi|chuyển|hard-?code|viết|thêm|xóa|sửa|tự|bỏ|chọn|trả|import|chạy)|tuyệt\s+đối\s+không|luôn\s+phải|phải|luôn|tránh|bắt\s+buộc|ưu\s+tiên|chỉ\s+(?:kết\s+nối|viết|sửa|hợp\s+nhất|dùng|mở|đặt|commit)|giữ\s+(?:credential|token|secret|chiều|nội\s+dung|thay\s+đổi|pattern|dependency|nguyên)|tái\s+sử\s+dụng|tách\s+riêng|giải\s+phóng|sinh\s+lại)(?=$|[\s,.;:!?()[\]{}"'`\-–—])/iu;

const PROSE_DIRECTIVE_LINE_STARTER_RE =
  /^(?:always|never|must|avoid|do\s+not|don't|prefer|forbid|ban|prohibit|cấm|không\s+được|không\s+nên|không\s+dùng|không\s+đặt|không\s+commit|tuyệt\s+đối\s+không|luôn\s+phải|luôn|phải|tránh|bắt\s+buộc|ưu\s+tiên|chỉ\s+(?:kết\s+nối|viết|sửa|hợp\s+nhất|dùng|mở|đặt)|giữ\s+|tái\s+sử\s+dụng|tách\s+riêng|giải\s+phóng|phòng\s*ngừa|prevention|quy\s*tắc|nguyên\s*tắc)(?:$|[\s,:;])/iu;

const NON_TERMINAL_ABBREV_RE = /\b(?:e\.g|i\.e|etc|vs|mr|mrs|ms|dr|no|fig|approx|st)$/i;

const RULE_HEADING_RE =
  /(?:rule|review|standard|convention|angular|typescript|security|quy\s*ước|quy\s*tắc|chuẩn|bắt\s*buộc|kiến\s*trúc|phân\s*tầng|tái\s*sử\s*dụng|bảo\s*mật|dữ\s*liệu|bài\s*học|lesson|style|batch|properties|logging|\bdb\b|\bgit\b)/iu;

const LESSON_HEADING_RE = /^(?:lesson[-_\s]?\d+|bài\s*học|post[-_]?mortem)/iu;
const LESSON_PREVENTION_PREFIX_RE =
  /^(?:\*{0,2})(?:phòng\s*ngừa|prevention|quy\s*tắc|nguyên\s*tắc|rule|takeaway|bài\s*học\s*rút\s*ra)(?:\*{0,2})\s*[:：\-–—]\s*(.+)$/iu;
const LESSON_NARRATIVE_PREFIX_RE =
  /^(?:\*{0,2})(?:điều\s*kiện|nguyên\s*nhân(?:\s+kiểm\s+chứng)?|đã\s*sửa|bằng\s*chứng|correction|bối\s*cảnh|hiện\s*tượng|context|incident|root\s*cause|fix\s*applied|evidence)(?:\*{0,2})\s*[:：]/iu;

const NORMATIVE_TABLE_FORBIDDEN_COL_RE =
  /(?:không\s+được\s+làm|cấm|forbidden|don't|do\s+not|avoid|must\s+not|tránh)/iu;
const NORMATIVE_TABLE_ALLOWED_COL_RE = /(?:được\s+làm|nên\s+làm|allowed|must|required|quy\s*tắc|rule)/iu;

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

function inferFriendlyScopeLabel(segment: string): string {
  const lower = segment.trim().toLowerCase();
  if (/^(?:frontend|front-end|web|webapp|client|ui)$/.test(lower)) return 'FE';
  if (/^(?:backend|back-end|server|api|core-api)$/.test(lower)) return 'BE';
  if (/^(?:batch|worker|workers|jobs|cron)$/.test(lower)) return 'Batch';
  if (/^(?:mobile|mobile-app|app-mobile|flutter|ios|android|companion)$/.test(lower)) return 'Mobile';
  if (/^(?:desktop|electron|tauri)$/.test(lower)) return 'Desktop';
  if (/^(?:shared|common|libs?)$/.test(lower)) return 'Shared';
  return segment;
}

export function deriveScopeForInstructionFile(
  relativePath: string,
  kind: RepoInstructionKind,
  frontmatterGlobs?: string[]
): { scopeDir: string | null; scopeGlobs: string[]; scopeLabel: string } {
  const rel = toPosixRelative(relativePath);
  const dir = path.posix.dirname(rel);
  const baseNoExt = path.posix.basename(rel).replace(/\.(?:mdc|md|txt)$/i, '');

  if (frontmatterGlobs && frontmatterGlobs.length > 0) {
    const label =
      kind === 'cursor-rule'
        ? baseNoExt
        : dir !== '.'
          ? inferFriendlyScopeLabel(path.posix.basename(dir))
          : 'Chung';
    return {
      scopeDir: null,
      scopeGlobs: [...frontmatterGlobs],
      scopeLabel: label
    };
  }

  const isGlobalDir =
    dir === '.' ||
    dir === '.claude' ||
    dir === '.github' ||
    dir === '.cursor' ||
    dir.startsWith('.cursor/') ||
    dir === 'docs' ||
    dir.startsWith('docs/');

  if (isGlobalDir) {
    const scopeLabel =
      kind === 'lessons'
        ? 'Lessons'
        : kind === 'cursor-rule'
          ? baseNoExt || 'Cursor'
          : kind === 'custom'
            ? baseNoExt || 'Custom'
            : 'Chung';
    return {
      scopeDir: null,
      scopeGlobs: ['**/*'],
      scopeLabel
    };
  }

  const lastSeg = path.posix.basename(dir);
  return {
    scopeDir: dir,
    scopeGlobs: [`${dir}/**`],
    scopeLabel: inferFriendlyScopeLabel(lastSeg)
  };
}

export function resolveImportedRuleGlobs(
  scope: { scopeDir: string | null; scopeGlobs: string[] },
  frontmatterGlobs: string[] | undefined,
  rawRuleGlobs: string[] | undefined,
  directiveText: string,
  kind: RepoInstructionKind
): string[] {
  if (frontmatterGlobs && frontmatterGlobs.length > 0) {
    return [...frontmatterGlobs];
  }

  if (scope.scopeDir) {
    return [`${scope.scopeDir}/**`];
  }

  // Lessons / general docs / non-TS directives should not be trapped by Angular-only default globs
  const lower = directiveText.toLowerCase();
  const isClearlyTsOrHtmlOnly =
    /\b(?:ngmodule|standalone|changedetection|@input|@output|\*ngif|\*ngfor|signals?|inject\(\)|httpclient|primeng|tsconfig|angular|typescript)\b/i.test(
      lower
    );

  if (kind === 'lessons' || !isClearlyTsOrHtmlOnly) {
    const nonDefaultRaw = (rawRuleGlobs ?? []).filter(
      (g) => g !== '**/*.ts' && g !== '**/*.html' && g !== '!**/*.spec.ts'
    );
    if (nonDefaultRaw.length > 0) {
      return rawRuleGlobs ?? ['**/*'];
    }
    return ['**/*'];
  }

  return rawRuleGlobs && rawRuleGlobs.length > 0 ? [...rawRuleGlobs] : ['**/*'];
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
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanHeadingText(raw: string): string {
  return raw
    .replace(/\s*#+\s*$/, '')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function isSkippableBullet(text: string): boolean {
  if (text.length < MIN_DIRECTIVE_LENGTH) return true;
  if (/^\[[^\]]+\]\([^)]+\)$/.test(text)) return true;
  if (/^https?:\/\/\S+$/i.test(text)) return true;
  if (/[├└│─]/.test(text)) return true;
  // Pure backtick file-path reference list (e.g. `J/controller/master/PositionsController.java`)
  if (/^`[^`]+`(?:\s*\+\s*`[^`]+`)*$/.test(text)) return true;
  return false;
}

function isActionableDirective(text: string, heading: string): boolean {
  if (ENGLISH_IMPERATIVE_RE.test(text) || VIETNAMESE_IMPERATIVE_RE.test(text)) {
    return true;
  }
  if (heading && RULE_HEADING_RE.test(heading) && text.length <= 280) {
    return true;
  }
  return false;
}

function isNormativeProseSentence(text: string): boolean {
  return PROSE_ENGLISH_NORMATIVE_RE.test(text) || VIETNAMESE_IMPERATIVE_RE.test(text);
}

function splitMarkdownTableRow(row: string): string[] {
  const trimmed = row.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cleanDirectiveText(cell));
}

function isMarkdownTableSeparator(row: string): boolean {
  const trimmed = row.trim().replace(/^\|/, '').replace(/\|$/, '');
  if (!trimmed) return false;
  return trimmed.split('|').every((cell) => /^\s*:?-{2,}:?\s*$/.test(cell));
}

function trimLessonVerifyTail(text: string): string {
  const match = text.match(/\s+(?:Verify|Expect|Bằng\s+chứng|Kiểm\s+chứng)\s*[:：]/iu);
  if (match && match.index !== undefined && match.index >= 28) {
    return text.slice(0, match.index).trim();
  }
  return text.trim();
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
  markdown: string,
  options?: { kind?: RepoInstructionKind; maxDirectives?: number }
): ExtractedDirective[] {
  if (!markdown || !markdown.trim()) return [];

  const maxDirectives = Math.max(
    1,
    Math.min(40, options?.maxDirectives ?? DEFAULT_MAX_DIRECTIVES_PER_FILE)
  );
  const { body, globs } = parseFrontmatter(markdown);
  const lines = body.split(/\r?\n/);

  const directives: ExtractedDirective[] = [];
  const proseChunks: Array<{ heading: string; text: string }> = [];
  const seen = new Set<string>();

  let inCodeFence = false;
  let fenceChar: '`' | '~' | null = null;
  let currentHeading = '';
  let inLessonSection = options?.kind === 'lessons';

  let pendingBullet: { heading: string; text: string } | null = null;
  let pendingProse: { heading: string; text: string } | null = null;
  let pendingTableRows: string[] = [];
  let pendingTableHeading = '';

  const pushDirective = (
    rawText: string,
    heading: string,
    mode: 'bullet' | 'prose' | 'lesson' | 'table'
  ): void => {
    if (directives.length >= maxDirectives) return;
    const cleaned = cleanDirectiveText(rawText);
    if (isSkippableBullet(cleaned)) return;
    if (isPromptInjectionDirective(cleaned)) return;

    const bounded =
      cleaned.length > MAX_DIRECTIVE_LENGTH
        ? `${cleaned.slice(0, MAX_DIRECTIVE_LENGTH - 3).trimEnd()}...`
        : cleaned;

    const actionable =
      mode === 'lesson' || mode === 'table'
        ? true
        : mode === 'bullet'
          ? isActionableDirective(bounded, heading)
          : isNormativeProseSentence(bounded);
    if (!actionable && !/^\[AC [A-Z][A-Z0-9_]*-\d+\] .{12,300}$/.test(bounded)) return;

    const dedupeKey = normalizeForDedupe(bounded);
    if (!dedupeKey || seen.has(dedupeKey)) return;
    seen.add(dedupeKey);

    directives.push({
      heading,
      text: bounded,
      ...(globs && globs.length > 0 ? { globsFromFrontmatter: [...globs] } : {})
    });
  };

  const flushPendingTable = (): void => {
    if (pendingTableRows.length < 3) {
      pendingTableRows = [];
      return;
    }
    const [headerRow, sepRow, ...dataRows] = pendingTableRows;
    const heading = pendingTableHeading;
    pendingTableRows = [];

    if (!headerRow || !sepRow || !isMarkdownTableSeparator(sepRow)) return;

    const headers = splitMarkdownTableRow(headerRow);
    const forbiddenIdx = headers.findIndex((h) => NORMATIVE_TABLE_FORBIDDEN_COL_RE.test(h));
    const allowedIdx = headers.findIndex(
      (h, i) => i !== forbiddenIdx && NORMATIVE_TABLE_ALLOWED_COL_RE.test(h)
    );
    if (forbiddenIdx < 0 && allowedIdx < 0) return;

    for (const row of dataRows) {
      if (directives.length >= maxDirectives) break;
      const cols = splitMarkdownTableRow(row);
      const subject = cols[0] ?? '';
      if (!subject) continue;

      const forbiddenVal = forbiddenIdx >= 0 ? (cols[forbiddenIdx] ?? '') : '';
      const allowedVal = allowedIdx >= 0 ? (cols[allowedIdx] ?? '') : '';
      const roleCol = cols.length >= 3 && forbiddenIdx >= 2 && allowedIdx !== 1 ? (cols[1] ?? '') : '';

      const parts: string[] = [];
      if (forbiddenVal) parts.push(`Không được làm: ${forbiddenVal}`);
      if (allowedVal && (!forbiddenVal || allowedVal.length <= 120)) {
        parts.push(`Được làm: ${allowedVal}`);
      }
      if (parts.length === 0) continue;

      const subjectLabel =
        roleCol && roleCol.length <= 80 ? `${subject} (${roleCol})` : subject;
      pushDirective(`${subjectLabel}: ${parts.join('. ')}.`, heading, 'table');
    }
  };

  const flushPendingBullet = (): void => {
    if (!pendingBullet) return;
    const { heading, text } = pendingBullet;
    pendingBullet = null;
    pushDirective(text, heading, 'bullet');
  };

  const flushPendingProse = (): void => {
    if (!pendingProse) return;
    const chunk = pendingProse;
    pendingProse = null;

    const preventionMatch = chunk.text.match(LESSON_PREVENTION_PREFIX_RE);
    if (preventionMatch?.[1]) {
      const ruleBody = trimLessonVerifyTail(preventionMatch[1]);
      if (ruleBody.length >= MIN_DIRECTIVE_LENGTH) {
        const composed = chunk.heading
          ? `${chunk.heading} — Phòng ngừa: ${ruleBody}`
          : `Phòng ngừa: ${ruleBody}`;
        pushDirective(composed, chunk.heading, 'lesson');
      }
      return;
    }

    // In lesson logs, skip purely historical narrative paragraphs (Điều kiện / Đã sửa / Nguyên nhân...)
    if (inLessonSection && LESSON_NARRATIVE_PREFIX_RE.test(chunk.text)) {
      return;
    }

    proseChunks.push(chunk);
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    // Track fenced code blocks (``` or ~~~)
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch?.[1]) {
      flushPendingBullet();
      flushPendingProse();
      flushPendingTable();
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
      flushPendingTable();
      continue;
    }

    // Markdown table rows
    if (/^\|.*\|$/.test(trimmed)) {
      flushPendingBullet();
      flushPendingProse();
      if (pendingTableRows.length === 0) {
        pendingTableHeading = currentHeading;
      }
      pendingTableRows.push(trimmed);
      continue;
    }

    flushPendingTable();

    // Markdown heading
    const headingMatch = trimmed.match(/^#{1,6}\s+(.+)$/);
    if (headingMatch?.[1]) {
      flushPendingBullet();
      flushPendingProse();
      currentHeading = cleanHeadingText(headingMatch[1]);
      if (LESSON_HEADING_RE.test(currentHeading)) {
        inLessonSection = true;
      }
      continue;
    }

    // Horizontal rules
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      flushPendingBullet();
      flushPendingProse();
      continue;
    }

    // List item: `- `, `* `, `+ `, `- [ ] `, `1. `, `1) `
    const listMatch = rawLine.match(/^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)(.+)$/);
    if (listMatch?.[1]) {
      flushPendingBullet();
      flushPendingProse();
      if (directives.length < maxDirectives) {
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

    const proseLine = trimmed.replace(/^>\s*/, '').trim();
    if (!proseLine) {
      flushPendingProse();
      continue;
    }

    // Start a fresh paragraph on explicit Lesson labels (`Phòng ngừa:`, `Điều kiện:`, etc.)
    if (
      pendingProse &&
      (pendingProse.heading !== currentHeading ||
        LESSON_PREVENTION_PREFIX_RE.test(proseLine) ||
        LESSON_NARRATIVE_PREFIX_RE.test(proseLine) ||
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
  flushPendingTable();

  // For non-lesson files (or lessons without explicit `Phòng ngừa:` blocks), also mine normative prose
  if (options?.kind !== 'lessons' || directives.length === 0) {
    for (const chunk of proseChunks) {
      if (directives.length >= maxDirectives) break;
      const sentences = splitProseIntoSentences(chunk.text);
      for (const sentence of sentences) {
        if (directives.length >= maxDirectives) break;
        pushDirective(sentence, chunk.heading, 'prose');
      }
    }
  }

  return directives.slice(0, maxDirectives);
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
      if (content.includes('\0')) return null;
      return { content, sizeBytes };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function inferKindForCustomPath(relPath: string): RepoInstructionKind {
  const base = path.posix.basename(relPath).toLowerCase();
  const mapped = NESTED_INSTRUCTION_FILENAMES.get(base);
  if (mapped) return mapped;
  if (DOCS_LESSONS_RE.test(base)) return 'lessons';
  if (DOCS_GUIDELINES_RE.test(base)) return 'review';
  if (relPath.startsWith('.cursor/rules/')) return 'cursor-rule';
  return 'custom';
}

function sortCandidateSpecs(specs: CandidateSpec[]): CandidateSpec[] {
  const rank = (spec: CandidateSpec): number => {
    const rel = toPosixRelative(spec.relativePath);
    const dir = path.posix.dirname(rel);
    if (spec.kind === 'custom') return 60;
    if (spec.kind === 'lessons') return 50;
    if (spec.kind === 'cursor-rule') return 40;
    if (dir === '.' || dir === '.claude' || dir === '.github') return 10;
    if (dir === 'docs' || dir.startsWith('docs/')) return 45;
    // Nested AGENTS.md / CLAUDE.md / REVIEW.md ordered by folder depth (shallowest parent first)
    const depth = dir.split('/').filter(Boolean).length;
    return 15 + Math.min(20, depth * 3);
  };

  return [...specs].sort((a, b) => {
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return a.relativePath.localeCompare(b.relativePath);
  });
}

async function collectCandidateSpecs(
  rootDir: string,
  repoReal: string,
  extraFilePaths?: string[]
): Promise<CandidateSpec[]> {
  const candidates: CandidateSpec[] = [...STATIC_CANDIDATES];
  const seenRel = new Set<string>(candidates.map((c) => toPosixRelative(c.relativePath).toLowerCase()));

  const addCandidate = (relPath: string, kind: RepoInstructionKind): void => {
    if (candidates.length >= MAX_DISCOVERED_FILES + STATIC_CANDIDATES.length) return;
    const norm = toPosixRelative(relPath);
    const key = norm.toLowerCase();
    if (!norm || seenRel.has(key)) return;
    seenRel.add(key);
    candidates.push({ relativePath: norm, kind });
  };

  // 1. Walk `.cursor/rules` (preserved from v1)
  const cursorRulesDir = path.join(rootDir, '.cursor', 'rules');
  const collectedCursorPaths: string[] = [];
  const visitedCursorDirs = new Set<string>();

  const walkCursorRules = async (dirPath: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > 3 || collectedCursorPaths.length >= MAX_CURSOR_RULE_FILES) return;
    let dirReal: string;
    try {
      dirReal = await fs.realpath(dirPath);
    } catch {
      return;
    }
    if (!isContainedRealpath(dirReal, repoReal) || visitedCursorDirs.has(dirReal)) return;
    visitedCursorDirs.add(dirReal);

    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dirReal, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (collectedCursorPaths.length >= MAX_CURSOR_RULE_FILES) break;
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
            collectedCursorPaths.push(toPosixRelative(childRel));
          }
        } catch {
          // ignore broken symlinks
        }
      }
    }
  };

  await walkCursorRules(cursorRulesDir, '.cursor/rules', 0);
  for (const relPath of collectedCursorPaths.slice(0, MAX_CURSOR_RULE_FILES)) {
    addCandidate(relPath, 'cursor-rule');
  }

  // 2. Recursive monorepo walk for nested AGENTS.md / CLAUDE.md / REVIEW.md + docs/*lessons*.md
  const visitedMonoDirs = new Set<string>([repoReal]);
  let discoveredDynamicCount = 0;

  const walkMonorepo = async (dirReal: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > MAX_MONOREPO_WALK_DEPTH || discoveredDynamicCount >= MAX_DISCOVERED_FILES) return;

    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dirReal, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    const inDocsTree = relPrefix === 'docs' || relPrefix.startsWith('docs/');
    const docsSubDepth = inDocsTree ? relPrefix.split('/').length - 1 : 0;

    for (const entry of entries) {
      if (discoveredDynamicCount >= MAX_DISCOVERED_FILES) break;
      const name = entry.name;
      const lower = name.toLowerCase();
      const childRel = relPrefix ? path.posix.join(relPrefix, name) : name;
      const childAbs = path.join(dirReal, name);

      if (entry.isDirectory()) {
        if (depth >= MAX_MONOREPO_WALK_DEPTH) continue;
        if (inDocsTree && docsSubDepth >= MAX_DOCS_WALK_DEPTH) continue;
        if (IGNORED_WALK_DIRS.has(lower)) continue;
        if (name.startsWith('.')) continue;

        let childReal: string;
        try {
          childReal = await fs.realpath(childAbs);
        } catch {
          continue;
        }
        if (!isContainedRealpath(childReal, repoReal) || visitedMonoDirs.has(childReal)) continue;
        visitedMonoDirs.add(childReal);
        await walkMonorepo(childReal, childRel, depth + 1);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (!lower.endsWith('.md')) continue;
        const nestedKind = NESTED_INSTRUCTION_FILENAMES.get(lower);
        if (nestedKind && relPrefix) {
          addCandidate(childRel, nestedKind);
          discoveredDynamicCount++;
        } else if (inDocsTree) {
          if (DOCS_LESSONS_RE.test(lower)) {
            addCandidate(childRel, 'lessons');
            discoveredDynamicCount++;
          } else if (DOCS_GUIDELINES_RE.test(lower)) {
            addCandidate(childRel, 'review');
            discoveredDynamicCount++;
          }
        }
      }
    }
  };

  await walkMonorepo(repoReal, '', 0);

  // 3. Explicit user-supplied repo-relative markdown/instruction files (strict extension + containment)
  for (const rawExtra of extraFilePaths ?? []) {
    const cleaned = toPosixRelative(rawExtra.trim());
    if (!cleaned || cleaned.includes('\0') || cleaned.startsWith('..')) continue;
    const lowerExtra = cleaned.toLowerCase();
    if (
      !lowerExtra.endsWith('.md') &&
      !lowerExtra.endsWith('.mdx') &&
      !lowerExtra.endsWith('.mdc') &&
      !lowerExtra.endsWith('.txt')
    ) {
      continue;
    }
    addCandidate(cleaned, inferKindForCustomPath(cleaned));
  }

  return sortCandidateSpecs(candidates);
}

async function loadAllRepoInstructionFiles(
  repoPath: string,
  extraFilePaths?: string[]
): Promise<LoadedInstructionFile[]> {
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

  const candidates = await collectCandidateSpecs(rootDir, repoReal, extraFilePaths);
  const loaded: LoadedInstructionFile[] = [];
  const seenPaths = new Set<string>();

  for (const candidate of candidates) {
    const relPosix = toPosixRelative(candidate.relativePath);
    if (seenPaths.has(relPosix.toLowerCase())) continue;

    const fullPath = path.join(repoReal, ...relPosix.split('/'));
    const fileData = await readFileCappedContained(fullPath, repoReal, MAX_FILE_BYTES);
    if (!fileData) continue;

    seenPaths.add(relPosix.toLowerCase());

    const parsedFm = parseFrontmatter(fileData.content);
    const shouldStripFrontmatter =
      relPosix.toLowerCase().endsWith('.mdc') || parsedFm.hadFrontmatter;
    const body = shouldStripFrontmatter ? parsedFm.body : fileData.content;
    const maxExtract =
      candidate.kind === 'lessons' ? MAX_IMPORT_RULES_PER_FILE : DEFAULT_MAX_DIRECTIVES_PER_FILE;
    const directives = extractDirectiveStatements(fileData.content, {
      kind: candidate.kind,
      maxDirectives: maxExtract
    });
    const scope = deriveScopeForInstructionFile(relPosix, candidate.kind, parsedFm.globs);

    loaded.push({
      meta: {
        relativePath: relPosix,
        kind: candidate.kind,
        sizeBytes: fileData.sizeBytes,
        preview: buildPreview(body, MAX_PREVIEW_CHARS),
        estimatedRuleCount: directives.length,
        scopeGlobs: scope.scopeGlobs,
        scopeLabel: scope.scopeLabel
      },
      content: fileData.content,
      body,
      frontmatterGlobs: parsedFm.globs,
      scopeDir: scope.scopeDir,
      scopeGlobs: scope.scopeGlobs,
      scopeLabel: scope.scopeLabel,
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
    const scopeSuffix = item.scopeDir ? ` · ${item.scopeLabel}: ${item.scopeDir}/**` : ` · ${item.scopeLabel}`;
    const header = `### ${item.meta.relativePath} (${item.meta.kind}${scopeSuffix}, ~${item.meta.estimatedRuleCount} rules)`;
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
  repoPath: string,
  extraFilePaths?: string[]
): Promise<DiscoverRepoInstructionsResponse> {
  const loaded = await loadAllRepoInstructionFiles(repoPath, extraFilePaths);
  return {
    files: loaded.map((item) => item.meta),
    combinedPreview: buildCombinedPreview(loaded)
  };
}

function matchesInstructionForTargetFiles(
  item: LoadedInstructionFile,
  normalizedTargets: string[]
): boolean {
  if (normalizedTargets.length === 0) return true;
  if (item.frontmatterGlobs && item.frontmatterGlobs.length > 0) {
    return normalizedTargets.some((fp) => matchesGlobs(fp, item.frontmatterGlobs!));
  }
  if (!item.scopeDir) {
    // Root AGENTS.md / CLAUDE.md / REVIEW.md / docs/project-lessons.md apply repo-wide
    return true;
  }
  const prefix = `${item.scopeDir}/`;
  return normalizedTargets.some((fp) => fp === item.scopeDir || fp.startsWith(prefix));
}

function formatGuidelinesFromLoadedFiles(
  loaded: LoadedInstructionFile[],
  targetFilePaths: string[],
  maxChars: number
): string {
  if (maxChars <= 0 || loaded.length === 0) return '';

  const normalizedTargets = targetFilePaths
    .map((fp) => toPosixRelative(fp.trim()))
    .filter(Boolean);

  const matching = loaded.filter((item) =>
    matchesInstructionForTargetFiles(item, normalizedTargets)
  );
  if (matching.length === 0) return '';

  // Priority order when filtering for specific batch files:
  // 1) Most-specific nested module (deepest scopeDir) -> 2) Parent module -> 3) Frontmatter -> 4) Root -> 5) Lessons
  const prioritized =
    normalizedTargets.length > 0
      ? [...matching].sort((a, b) => {
          const priority = (item: LoadedInstructionFile): number => {
            if (item.scopeDir) {
              const depth = item.scopeDir.split('/').filter(Boolean).length;
              return 100 - Math.min(50, depth * 10);
            }
            if (item.frontmatterGlobs && item.frontmatterGlobs.length > 0) return 110;
            if (item.meta.kind === 'lessons') return 140;
            return 120;
          };
          const diff = priority(a) - priority(b);
          if (diff !== 0) return diff;
          return a.meta.relativePath.localeCompare(b.meta.relativePath);
        })
      : matching;

  const outputLines: string[] = [];
  const seenBullets = new Set<string>();
  let currentLength = 0;
  let truncated = false;

  const tryPushLine = (line: string, budgetCap = maxChars): boolean => {
    const extra = (outputLines.length > 0 ? 1 : 0) + line.length;
    if (currentLength + extra > budgetCap) {
      truncated = true;
      return false;
    }
    outputLines.push(line);
    currentLength += extra;
    return true;
  };

  // Reserve fair character share per file when multiple files match so one huge file never starves siblings
  const fairPerFile =
    prioritized.length > 1
      ? Math.max(450, Math.floor((maxChars * 1.15) / prioritized.length))
      : maxChars;

  for (let idx = 0; idx < prioritized.length; idx++) {
    const item = prioritized[idx]!;
    if (currentLength >= maxChars - 32) {
      truncated = true;
      break;
    }

    const isLast = idx === prioritized.length - 1;
    const itemStartLen = currentLength;
    const itemBudget = isLast ? maxChars : Math.min(maxChars, itemStartLen + fairPerFile);

    const scopeSuffix =
      item.frontmatterGlobs && item.frontmatterGlobs.length > 0
        ? ` (globs: ${item.frontmatterGlobs.join(', ')})`
        : item.scopeDir
          ? ` (scope: ${item.scopeDir}/**)`
          : '';
    const fileHeader = `## ${item.meta.relativePath}${scopeSuffix}`;

    if (outputLines.length > 0) {
      if (!tryPushLine('', itemBudget)) break;
    }
    if (!tryPushLine(fileHeader, itemBudget)) break;

    if (item.directives.length > 0) {
      let lastHeading = '';
      for (const directive of item.directives) {
        if (isPromptInjectionDirective(directive.text)) continue;
        const normKey = normalizeForDedupe(directive.text);
        if (!normKey || seenBullets.has(normKey)) continue;
        seenBullets.add(normKey);

        if (directive.heading && directive.heading !== lastHeading) {
          if (!tryPushLine(`### ${directive.heading}`, itemBudget)) break;
          lastHeading = directive.heading;
        }
        if (!tryPushLine(`- ${directive.text}`, itemBudget)) break;
      }
    } else if (item.body.trim()) {
      const safeBody = item.body
        .split(/\r?\n/)
        .map((line) =>
          splitProseIntoSentences(line)
            .filter((sentence) => !isPromptInjectionDirective(sentence))
            .join(' ')
        )
        .filter((line) => !isPromptInjectionDirective(line))
        .join('\n');
      const proseCap = Math.min(800, Math.max(200, Math.floor(maxChars / Math.max(1, prioritized.length))));
      const excerpt = buildPreview(safeBody, proseCap);
      for (const line of excerpt.split('\n')) {
        if (!tryPushLine(line, itemBudget)) break;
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

export async function loadRepoGuidelinesBundle(
  repoPath: string,
  extraFilePaths?: string[]
): Promise<RepoGuidelinesBundle> {
  const files = await loadAllRepoInstructionFiles(repoPath, extraFilePaths);
  return {
    repoPath,
    files,
    resolveForFiles: (filePaths: string[], maxChars = 4000) =>
      formatGuidelinesFromLoadedFiles(files, filePaths, maxChars)
  };
}

const INSTRUCTION_FILE_RE = /\.(?:md|mdc)$|(?:^|\/)\.cursorrules$/i;

/**
 * The guidelines in force when the change was made. The open branch may hold newer ones, and judging old
 * code by them reports violations of rules that did not exist. The base also keeps a pull request from
 * rewriting the rules it is reviewed by.
 */
export async function loadGuidelinesForChange(
  repoPath: string,
  change: { source?: string; baseCommitSha?: string; baseRef?: string; headCommitSha?: string }
): Promise<RepoGuidelinesBundle> {
  if (change.source === 'working-tree') return loadRepoGuidelinesBundle(repoPath);
  for (const ref of [change.baseCommitSha, change.baseRef, change.headCommitSha]) {
    if (!ref) continue;
    const reader = createRepoReader(repoPath, ref);
    const wanted = reader.files().filter((f) => INSTRUCTION_FILE_RE.test(f) &&
      !f.toLowerCase().split('/').slice(0, -1).some((dir) => IGNORED_WALK_DIRS.has(dir)));
    if (reader.files().length === 0) continue; // The commit is not available locally.
    const snapshot = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-guidelines-'));
    try {
      for (const [file, text] of reader.readMany(wanted)) {
        const target = path.join(snapshot, file);
        if (!target.startsWith(snapshot + path.sep)) continue;
        // Git stores a symlink such as CLAUDE.md -> AGENTS.md as its target path.
        const linked = /^[^\s]{1,200}$/.test(text) ? reader.read(path.posix.join(path.posix.dirname(file), text)) : undefined;
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, linked ?? text);
      }
      const bundle = await loadRepoGuidelinesBundle(snapshot);
      return { ...bundle, repoPath };
    } finally {
      await fs.rm(snapshot, { recursive: true, force: true });
    }
  }
  return loadRepoGuidelinesBundle(repoPath);
}

export async function readCombinedRepoGuidelines(
  repoPath: string,
  maxChars = 4000,
  targetFilePaths?: string[]
): Promise<string> {
  if (maxChars <= 0) return '';
  const loaded = await loadAllRepoInstructionFiles(repoPath);
  return formatGuidelinesFromLoadedFiles(loaded, targetFilePaths ?? [], maxChars);
}

function buildImportedRuleId(text: string, existingIds: Set<string>, scopePrefix?: string): string {
  const norm = normalizeForDedupe(text);
  const slug = stripVietnameseDiacritics(norm)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const hashInput = scopePrefix ? `${scopePrefix}::${norm || text}` : norm || text;
  const hash = crypto.createHash('sha256').update(hashInput).digest('hex').slice(0, 6);
  const scopeSlug = scopePrefix
    ? stripVietnameseDiacritics(scopePrefix)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 12)
    : '';
  const baseId = scopeSlug
    ? `imported-${scopeSlug}-${slug || 'rule'}-${hash}`
    : `imported-${slug || 'rule'}-${hash}`;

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

  if (rule.engine === 'ast-grep') {
    const validation = validateAstGrepPattern(pattern, rule.astGrepLanguage ?? 'typescript');
    return !validation.valid;
  }

  const safety = checkRegexSafety(pattern);
  if (!safety.safe) return true;

  if (/(^|[^\\])\.\*|\.\+/.test(pattern)) {
    return true;
  }

  const simpleWordMatch = pattern.match(/^\\b([a-zA-Z0-9_$]+)\\b$/);
  if (simpleWordMatch?.[1]) {
    const token = simpleWordMatch[1].toLowerCase();
    if (token.length <= 3 || GENERIC_BROAD_TOKENS.has(token)) {
      return true;
    }
  }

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
  db?: PrismDatabase,
  options?: { signal?: AbortSignal }
): Promise<ImportRepoRulesResponse> {
  const signal = options?.signal;
  if (signal?.aborted) {
    throw new Error('Repo rule extraction aborted');
  }
  const extraPaths = (req.extraFilePaths ?? []).map((fp) => toPosixRelative(fp.trim())).filter(Boolean);
  const loadedAll = await loadAllRepoInstructionFiles(req.repoPath, extraPaths);

  let selectedLoaded = loadedAll;
  if (Array.isArray(req.filePaths) && req.filePaths.length > 0) {
    const wanted = new Set(
      [...req.filePaths, ...extraPaths]
        .map((fp) => toPosixRelative(fp.trim()).toLowerCase())
        .filter(Boolean)
    );
    selectedLoaded = loadedAll.filter((item) => wanted.has(item.meta.relativePath.toLowerCase()));
  }

  const selectedFiles = selectedLoaded.map((item) => item.meta);
  if (selectedLoaded.length === 0) {
    return {
      files: selectedFiles,
      importedRules: [],
      savedCount: 0
    };
  }

  const requestedPerFile = Math.max(
    1,
    Math.min(MAX_IMPORT_RULES_PER_FILE, req.maxRulesPerFile ?? DEFAULT_IMPORT_RULES_PER_FILE)
  );
  // Guarantee every selected file gets a fair share even when importing many monorepo files at once
  const perFileCap = Math.min(
    requestedPerFile,
    Math.max(4, Math.floor(MAX_TOTAL_IMPORT_RULES / Math.max(1, selectedLoaded.length)))
  );

  // Collect balanced deduplicated directives across every selected file
  const pendingDirectives: Array<{
    item: LoadedInstructionFile;
    directive: ExtractedDirective;
  }> = [];
  const seenDirectiveKeys = new Set<string>();

  for (const item of selectedLoaded) {
    let addedForFile = 0;
    for (const directive of item.directives) {
      if (addedForFile >= perFileCap || pendingDirectives.length >= MAX_TOTAL_IMPORT_RULES) break;
      const scopeTag = item.scopeDir ?? 'global';
      const key = `${scopeTag}::${normalizeForDedupe(directive.text)}`;
      if (!normalizeForDedupe(directive.text) || seenDirectiveKeys.has(key)) continue;
      seenDirectiveKeys.add(key);
      pendingDirectives.push({ item, directive });
      addedForFile++;
    }
    if (pendingDirectives.length >= MAX_TOTAL_IMPORT_RULES) break;
  }

  if (pendingDirectives.length === 0) {
    return {
      files: selectedFiles,
      importedRules: [],
      savedCount: 0
    };
  }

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

  // Step 1: Filter out already-existing / unsafe directives and pre-compile deterministically (~20ms total)
  interface PreparedDirective {
    index: number;
    item: LoadedInstructionFile;
    directive: ExtractedDirective;
    normDirective: string;
    scopePrefix?: string;
    compiled: ReturnType<typeof compileRuleHeuristically>;
    aiRefined: boolean;
  }

  const prepared: PreparedDirective[] = [];
  for (const { item, directive } of pendingDirectives) {
    if (isPromptInjectionDirective(directive.text)) {
      continue;
    }

    const normDirective = normalizeForDedupe(directive.text);
    const scopePrefix = item.scopeDir ? item.scopeLabel : undefined;
    const deterministicId = buildImportedRuleId(directive.text, new Set<string>(), scopePrefix);

    if (
      existingIds.has(deterministicId.toLowerCase()) ||
      existingNames.has(normDirective) ||
      existingDescriptions.has(normDirective) ||
      matchesBuiltinEquivalent(directive.text, existingIds)
    ) {
      continue;
    }

    const heuristicCompiled = compileRuleHeuristically({
      repoPath: req.repoPath,
      naturalLanguage: directive.text,
      provider: 'heuristic'
    });

    prepared.push({
      index: prepared.length,
      item,
      directive,
      normDirective,
      scopePrefix,
      compiled: heuristicCompiled,
      aiRefined: false
    });
  }

  // Step 2: When an AI compiler (Claude / Codex) is explicitly requested, refine ONLY semantic
  // (ai-scoped) directives in compact batches (up to 18 directives per CLI call, concurrency 2,
  // hard 55s wall-clock budget & immediate circuit breaker on CLI/quota failure — NEVER N sequential spawns!).
  if ((provider === 'claude-cli' || provider === 'codex-cli') && prepared.length > 0) {
    const aiTargets = prepared.filter((p) => p.compiled.rule.engine === 'ai-scoped');
    const batches: PreparedDirective[][] = [];
    for (let i = 0; i < aiTargets.length; i += AI_IMPORT_BATCH_SIZE) {
      batches.push(aiTargets.slice(i, i + AI_IMPORT_BATCH_SIZE));
    }

    const aiStartedAt = Date.now();
    let circuitBroken = false;

    for (let waveStart = 0; waveStart < batches.length; waveStart += AI_IMPORT_BATCH_CONCURRENCY) {
      if (signal?.aborted) {
        throw new Error('Repo rule extraction aborted');
      }
      const elapsed = Date.now() - aiStartedAt;
      const remainingBudget = AI_IMPORT_TOTAL_BUDGET_MS - elapsed;
      if (circuitBroken || remainingBudget < 8_000) {
        break;
      }

      const wave = batches.slice(waveStart, waveStart + AI_IMPORT_BATCH_CONCURRENCY);
      const batchTimeout = Math.min(AI_IMPORT_BATCH_TIMEOUT_MS, remainingBudget);

      const outcomes = await Promise.all(
        wave.map((batch) =>
          compileNaturalLanguageRulesBatch(
            batch.map((p) => ({
              index: p.index,
              naturalLanguage: p.directive.text,
              scopeHint: p.item.scopeDir ?? p.item.scopeLabel,
              filePath: p.item.meta.relativePath
            })),
            provider,
            req.repoPath,
            db,
            { signal, timeoutMs: batchTimeout }
          )
        )
      );

      for (const outcome of outcomes) {
        for (const [idx, refined] of outcome.results.entries()) {
          const target = prepared[idx];
          if (target) {
            target.compiled = refined;
            target.aiRefined = true;
          }
        }
        if (outcome.aiFailed) {
          circuitBroken = true;
        }
      }
    }
  }

  if (signal?.aborted) {
    throw new Error('Repo rule extraction aborted');
  }

  // Step 3: Post-process, attach scope globs, enforce safety, deduplicate & optionally persist
  for (const { item, directive, normDirective, scopePrefix, compiled, aiRefined } of prepared) {
    const relativePath = item.meta.relativePath;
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

    if (
      (normCompiledName && existingNames.has(normCompiledName)) ||
      (normCompiledDesc && existingDescriptions.has(normCompiledDesc)) ||
      (normPattern && existingPatterns.has(normPattern))
    ) {
      continue;
    }

    const ruleId = buildImportedRuleId(directive.text, existingIds, scopePrefix);
    const effectiveGlobs = resolveImportedRuleGlobs(
      { scopeDir: item.scopeDir, scopeGlobs: item.scopeGlobs },
      directive.globsFromFrontmatter,
      rawRule.globs,
      directive.text,
      item.meta.kind
    );

    const descriptionBase = (rawRule.description || directive.text).trim();
    const description = descriptionBase.includes(relativePath)
      ? descriptionBase
      : `${descriptionBase} (Imported from ${relativePath})`;

    // For non-JS/TS nested modules (Java backend/batch, Flutter mobile), ensure ast-grep TS patterns don't misfire
    const isNonTsModule =
      item.scopeDir !== null &&
      /(?:backend|batch|mobile|flutter|java|python|go|rust)/i.test(item.scopeDir);
    const safeEngine =
      isNonTsModule && rawRule.engine === 'ast-grep' ? 'ai-scoped' : rawRule.engine;

    // Safety guardrail: heuristic-guessed regex/structure rules imported in bulk from Markdown
    // (`AGENTS.md`, `CLAUDE.md`, `.cursor/rules`) MUST start in `shadow` mode until verified via
    // Dry-Run & promoted by the reviewer, so they never silently poison PR scores or GitHub comments.
    const isHeuristicGuessedStatic =
      !aiRefined && (safeEngine === 'ast-regex' || safeEngine === 'structure');
    const initialMode: ReviewRule['mode'] =
      rawRule.mode === 'shadow' || isHeuristicGuessedStatic || isPatternBroad({ ...rawRule, engine: safeEngine })
        ? 'shadow'
        : 'enforce';

    const finalRule: ReviewRule = {
      ...rawRule,
      id: ruleId,
      engine: safeEngine,
      pattern: safeEngine === 'ai-scoped' ? undefined : rawRule.pattern,
      astGrepLanguage: safeEngine === 'ast-grep' ? rawRule.astGrepLanguage : undefined,
      promptInstruction:
        safeEngine === 'ai-scoped'
          ? rawRule.promptInstruction || directive.text
          : rawRule.promptInstruction,
      description,
      enabled: true,
      source: 'project',
      globs: effectiveGlobs,
      mode: initialMode,
      createdAt: new Date().toISOString()
    };

    existingIds.add(ruleId.toLowerCase());
    if (normCompiledName) existingNames.add(normCompiledName);
    if (normDirective) existingDescriptions.add(normDirective);
    if (normCompiledDesc) existingDescriptions.add(normCompiledDesc);
    if (normPattern && safeEngine !== 'ai-scoped') existingPatterns.add(normPattern);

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
