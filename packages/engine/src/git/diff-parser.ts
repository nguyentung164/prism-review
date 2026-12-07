import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type {
  AngularFileRole,
  DiffHunk,
  DiffLine,
  FileChangeStatus,
  NoiseReason,
  ParsedFileDiff,
} from '@prism/shared';

export interface ParseUnifiedDiffOptions {
  headRef?: string;
  isWorkingTree?: boolean;
}

const LOCKFILE_NAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
  'cargo.lock',
  'poetry.lock',
  'gemfile.lock',
  'composer.lock',
]);

const ASSET_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.avif',
  '.svg',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',
  '.mp4',
  '.webm',
  '.mp3',
  '.wav',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
]);

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function classifyAngularFileRole(filePath: string): AngularFileRole {
  const norm = normalizePath(filePath);
  const lower = norm.toLowerCase();
  const base = path.posix.basename(lower);

  if (
    lower.includes('/generated/') ||
    lower.startsWith('generated/') ||
    lower.endsWith('.generated.ts') ||
    lower.endsWith('.generated.js') ||
    lower.endsWith('.g.ts') ||
    lower.endsWith('.pb.ts') ||
    lower.endsWith('.gen.ts')
  ) {
    return 'generated';
  }

  if (lower.endsWith('.spec.ts') || lower.endsWith('.test.ts')) {
    return 'spec';
  }
  if (lower.endsWith('.component.ts')) {
    return 'component-ts';
  }
  if (lower.endsWith('.component.html')) {
    return 'component-html';
  }
  if (
    lower.endsWith('.component.scss') ||
    lower.endsWith('.component.css') ||
    lower.endsWith('.component.sass') ||
    lower.endsWith('.component.less')
  ) {
    return 'component-scss';
  }
  if (lower.endsWith('.service.ts')) {
    return 'service';
  }
  if (lower.endsWith('.guard.ts')) {
    return 'guard';
  }
  if (lower.endsWith('.interceptor.ts')) {
    return 'interceptor';
  }
  if (lower.endsWith('.directive.ts')) {
    return 'directive';
  }
  if (lower.endsWith('.pipe.ts')) {
    return 'pipe';
  }
  if (
    lower.endsWith('.const.ts') ||
    lower.endsWith('.constants.ts') ||
    base === 'constants.ts' ||
    base === 'const.ts' ||
    (lower.endsWith('.ts') && /(^|\/)constants\//.test(lower))
  ) {
    return 'constant';
  }
  if (
    lower.endsWith('.model.ts') ||
    lower.endsWith('.models.ts') ||
    lower.endsWith('.interface.ts') ||
    lower.endsWith('.dto.ts') ||
    lower.endsWith('.types.ts') ||
    lower.endsWith('.type.ts') ||
    lower.endsWith('.enum.ts') ||
    (lower.endsWith('.ts') && /(^|\/)(models|types|interfaces)\//.test(lower))
  ) {
    return 'model';
  }
  if (
    lower.endsWith('.routes.ts') ||
    lower.endsWith('-routing.module.ts') ||
    lower.endsWith('.routing.ts') ||
    base === 'routes.ts' ||
    base === 'app.routes.ts'
  ) {
    return 'route';
  }
  if (
    lower.endsWith('.store.ts') ||
    lower.endsWith('.state.ts') ||
    lower.endsWith('.reducer.ts') ||
    lower.endsWith('.actions.ts') ||
    lower.endsWith('.effects.ts') ||
    lower.endsWith('.selectors.ts') ||
    lower.endsWith('.facade.ts')
  ) {
    return 'state';
  }
  if (
    lower.endsWith('.i18n.json') ||
    (lower.endsWith('.json') && /(^|\/)(i18n|locales)\//.test(lower))
  ) {
    return 'i18n';
  }
  if (
    base === 'angular.json' ||
    base === 'package.json' ||
    base === 'nx.json' ||
    base === 'project.json' ||
    base.startsWith('tsconfig') ||
    base.startsWith('.eslintrc') ||
    base.startsWith('eslint.config') ||
    base.startsWith('.prettierrc') ||
    base.startsWith('prettier.config') ||
    base.startsWith('tailwind.config') ||
    base.startsWith('vite.config') ||
    base.startsWith('vitest.config') ||
    base.startsWith('jest.config') ||
    base.startsWith('karma.conf') ||
    base.startsWith('proxy.conf') ||
    base.endsWith('.config.ts') ||
    base.endsWith('.config.js') ||
    base.endsWith('.config.mjs') ||
    lower.startsWith('.github/') ||
    base.startsWith('dockerfile') ||
    lower.endsWith('.yml') ||
    lower.endsWith('.yaml')
  ) {
    return 'config';
  }

  return 'other';
}

const GENERATED_HEADER_PATTERNS = [
  /@generated\b/i,
  /\b(?:this file (?:is|was) )?(?:auto-?generated|automatically generated)\b/i,
  /\bdo not edit(?:\s+this file)?(?:\s+manually)?\b/i,
];

function extractLeadingCommentText(content: string): string {
  const lines = content.slice(0, 2000).replace(/\r\n/g, '\n').split('\n');
  const commentLines: string[] = [];
  let inBlockComment = false;
  let inHtmlComment = false;

  for (let i = 0; i < lines.length && i < 25; i++) {
    const trimmed = lines[i].trim();
    if (i === 0 && trimmed.startsWith('#!')) {
      continue;
    }
    if (!trimmed) {
      continue;
    }

    if (inBlockComment) {
      commentLines.push(trimmed);
      if (trimmed.includes('*/')) {
        inBlockComment = false;
      }
      continue;
    }

    if (inHtmlComment) {
      commentLines.push(trimmed);
      if (trimmed.includes('-->')) {
        inHtmlComment = false;
      }
      continue;
    }

    if (trimmed.startsWith('//') || trimmed.startsWith('#')) {
      commentLines.push(trimmed);
      continue;
    }

    if (trimmed.startsWith('/*')) {
      commentLines.push(trimmed);
      if (!trimmed.includes('*/')) {
        inBlockComment = true;
      }
      continue;
    }

    if (trimmed.startsWith('<!--')) {
      commentLines.push(trimmed);
      if (!trimmed.includes('-->')) {
        inHtmlComment = true;
      }
      continue;
    }

    // Reached first non-comment code line — stop scanning
    break;
  }

  return commentLines.join('\n');
}

function hasGeneratedFileHeader(content: string): boolean {
  const leadingComments = extractLeadingCommentText(content);
  if (!leadingComments) return false;
  return GENERATED_HEADER_PATTERNS.some((re) => re.test(leadingComments));
}

const TS_JS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const JSX_EXT_RE = /\.[jt]sx$/i;
const INDENT_SENSITIVE_EXT_RE = /\.(?:ya?ml|sass|py|pug|jade|haml)$/i;
const ASI_TRAILING_CONTEXT_RE = /\b(?:return|throw|break|continue|yield)\s*$/;
const SIDE_EFFECT_IMPORT_RE = /^import\s+['"`]/;
const STYLE_IMPORT_RE = /['"`][^'"`]+\.(?:s?css|less|sass)['"`]\s*;?$/i;
const PURE_SINGLE_LINE_IMPORT_RE =
  /^import\s+(?:type\s+)?(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^}]+\}|[A-Za-z_$][\w$]*(?:\s*,\s*(?:\{[^}]+\}|\*\s+as\s+[A-Za-z_$][\w$]*))?)\s+from\s+['"`][^'"`]+['"`]\s*;?$/;

const ASI_SENSITIVE_PREV_TOKENS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.ReturnKeyword,
  ts.SyntaxKind.ThrowKeyword,
  ts.SyntaxKind.BreakKeyword,
  ts.SyntaxKind.ContinueKeyword,
  ts.SyntaxKind.YieldKeyword,
  ts.SyntaxKind.PlusPlusToken,
  ts.SyntaxKind.MinusMinusToken,
]);

function tokenizeTsBlock(text: string, isJsx: boolean): string[] {
  const variant = isJsx ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, variant, text);
  const tokens: string[] = [];
  let prevCodeToken: ts.SyntaxKind | null = null;
  let sawNewlineSinceCode = false;

  while (true) {
    const kind = scanner.scan();
    if (kind === ts.SyntaxKind.EndOfFileToken) break;

    if (kind === ts.SyntaxKind.WhitespaceTrivia) {
      continue;
    }
    if (kind === ts.SyntaxKind.NewLineTrivia) {
      sawNewlineSinceCode = true;
      continue;
    }
    if (
      kind === ts.SyntaxKind.SingleLineCommentTrivia ||
      kind === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      tokens.push(`CMT:${scanner.getTokenText().trim()}`);
      continue;
    }

    // Preserve ASI-significant newlines (e.g. `return\nvalue` vs `return value`)
    if (
      sawNewlineSinceCode &&
      prevCodeToken !== null &&
      (ASI_SENSITIVE_PREV_TOKENS.has(prevCodeToken) ||
        kind === ts.SyntaxKind.PlusPlusToken ||
        kind === ts.SyntaxKind.MinusMinusToken) &&
      kind !== ts.SyntaxKind.SemicolonToken &&
      kind !== ts.SyntaxKind.CloseBraceToken
    ) {
      tokens.push('ASI_NL');
    }

    tokens.push(`${kind}:${scanner.getTokenText()}`);
    prevCodeToken = kind;
    sawNewlineSinceCode = false;
  }

  return tokens;
}

interface ContiguousChangeBlock {
  del: string[];
  add: string[];
  prevContextLine?: string;
}

function extractContiguousChangeBlocks(hunks: DiffHunk[]): ContiguousChangeBlock[] {
  const blocks: ContiguousChangeBlock[] = [];
  for (const h of hunks) {
    let curDel: string[] = [];
    let curAdd: string[] = [];
    let lastContext: string | undefined;
    let blockPrevContext: string | undefined;

    const flush = () => {
      if (curDel.length > 0 || curAdd.length > 0) {
        blocks.push({ del: curDel, add: curAdd, prevContextLine: blockPrevContext });
        curDel = [];
        curAdd = [];
        blockPrevContext = undefined;
      }
    };

    for (const l of h.lines) {
      if (l.type === 'context') {
        flush();
        lastContext = l.content;
      } else {
        if (curDel.length === 0 && curAdd.length === 0) {
          blockPrevContext = lastContext;
        }
        if (l.type === 'del') curDel.push(l.content);
        else if (l.type === 'add') curAdd.push(l.content);
      }
    }
    flush();
  }
  return blocks;
}

function isFormatOnlyChangeBlocks(filePath: string, hunks: DiffHunk[]): boolean {
  if (INDENT_SENSITIVE_EXT_RE.test(filePath)) {
    return false;
  }

  const blocks = extractContiguousChangeBlocks(hunks);
  if (blocks.length === 0) return false;

  const isTsJs = TS_JS_EXT_RE.test(filePath);
  const isJsx = JSX_EXT_RE.test(filePath);

  for (const block of blocks) {
    const delAllBlank = block.del.every((l) => l.trim() === '');
    const addAllBlank = block.add.every((l) => l.trim() === '');

    if (delAllBlank && addAllBlank) {
      // Blank-line-only change is format-only unless preceded by an ASI keyword
      if (isTsJs && block.prevContextLine && ASI_TRAILING_CONTEXT_RE.test(block.prevContextLine)) {
        return false;
      }
      continue;
    }

    // Any block with only deletions or only additions (e.g. code moved across context/hunks) is NOT format-only
    if (block.del.length === 0 || block.add.length === 0) {
      return false;
    }

    if (isTsJs) {
      const delTokens = tokenizeTsBlock(block.del.join('\n'), isJsx);
      const addTokens = tokenizeTsBlock(block.add.join('\n'), isJsx);
      if (delTokens.length !== addTokens.length) return false;
      for (let i = 0; i < delTokens.length; i++) {
        if (delTokens[i] !== addTokens[i]) return false;
      }
    } else {
      // Non-TS/JS (.html, .css, .scss, .json, ...): only leading/trailing indentation changes on 1-to-1 lines
      const delNonBlank = block.del.map((l) => l.trim()).filter(Boolean);
      const addNonBlank = block.add.map((l) => l.trim()).filter(Boolean);
      if (delNonBlank.length !== addNonBlank.length) return false;
      for (let i = 0; i < delNonBlank.length; i++) {
        if (delNonBlank[i] !== addNonBlank[i]) return false;
      }
    }
  }

  return true;
}

function isPureImportSortOnly(filePath: string, hunks: DiffHunk[]): boolean {
  if (!TS_JS_EXT_RE.test(filePath)) return false;

  const addedLines: string[] = [];
  const deletedLines: string[] = [];

  for (const h of hunks) {
    let sawChangeInHunk = false;
    let lastChangeIdx = -1;
    for (let idx = 0; idx < h.lines.length; idx++) {
      if (h.lines[idx].type !== 'context') {
        lastChangeIdx = idx;
      }
    }
    for (let idx = 0; idx < h.lines.length; idx++) {
      const l = h.lines[idx];
      if (l.type === 'add') {
        sawChangeInHunk = true;
        addedLines.push(l.content);
      } else if (l.type === 'del') {
        sawChangeInHunk = true;
        deletedLines.push(l.content);
      } else if (sawChangeInHunk && idx < lastChangeIdx) {
        // Reordering imports across a side-effect import in context can change execution order
        const trimmedCtx = l.content.trim();
        if (SIDE_EFFECT_IMPORT_RE.test(trimmedCtx) || STYLE_IMPORT_RE.test(trimmedCtx)) {
          return false;
        }
      }
    }
  }

  const nonEmptyAdded = addedLines.map((l) => l.trim()).filter(Boolean);
  const nonEmptyDeleted = deletedLines.map((l) => l.trim()).filter(Boolean);
  if (nonEmptyAdded.length === 0 || nonEmptyAdded.length !== nonEmptyDeleted.length) {
    return false;
  }

  const isReorderableImport = (line: string): boolean => {
    if (SIDE_EFFECT_IMPORT_RE.test(line)) return false;
    if (STYLE_IMPORT_RE.test(line)) return false;
    return PURE_SINGLE_LINE_IMPORT_RE.test(line);
  };

  if (!nonEmptyAdded.every(isReorderableImport) || !nonEmptyDeleted.every(isReorderableImport)) {
    return false;
  }

  const sortedAdded = [...nonEmptyAdded].sort();
  const sortedDeleted = [...nonEmptyDeleted].sort();
  return sortedAdded.every((l, idx) => l === sortedDeleted[idx]);
}

function detectNoiseReason(
  filePath: string,
  status: FileChangeStatus,
  isBinary: boolean,
  additions: number,
  deletions: number,
  hunks: DiffHunk[],
  newContent?: string,
): NoiseReason | undefined {
  const norm = normalizePath(filePath);
  const lower = norm.toLowerCase();
  const base = path.posix.basename(lower);
  const ext = path.posix.extname(lower);

  if (LOCKFILE_NAMES.has(base)) {
    return 'lockfile';
  }

  if (
    lower.includes('/generated/') ||
    lower.startsWith('generated/') ||
    lower.endsWith('.generated.ts') ||
    lower.endsWith('.generated.js') ||
    lower.endsWith('.g.ts') ||
    lower.endsWith('.pb.ts') ||
    lower.endsWith('.gen.ts') ||
    lower.endsWith('.min.js') ||
    lower.endsWith('.min.css')
  ) {
    return 'generated';
  }

  if (newContent && hasGeneratedFileHeader(newContent)) {
    return 'generated';
  }

  if (lower.endsWith('.snap') || lower.includes('/__snapshots__/')) {
    return 'snapshot';
  }

  if (isBinary || ASSET_EXTENSIONS.has(ext)) {
    return 'asset';
  }

  if (status === 'renamed' && additions === 0 && deletions === 0) {
    return 'pure-rename';
  }

  if (additions > 0 && deletions > 0) {
    // Format-only check: strictly per contiguous change block (never across hunks/context)
    if (isFormatOnlyChangeBlocks(norm, hunks)) {
      return 'format-only';
    }

    // Import-sort-only check: pure side-effect-free single-line imports with identical multiset
    if (isPureImportSortOnly(norm, hunks)) {
      return 'import-sort-only';
    }
  }

  return undefined;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)) {
    return trimmed;
  }

  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1];
      // C-style octal UTF-8 byte escape: \ooo (3 octal digits)
      if (
        i + 3 < inner.length &&
        next >= '0' &&
        next <= '3' &&
        inner[i + 2] >= '0' &&
        inner[i + 2] <= '7' &&
        inner[i + 3] >= '0' &&
        inner[i + 3] <= '7'
      ) {
        const octalVal = Number.parseInt(inner.slice(i + 1, i + 4), 8);
        bytes.push(octalVal);
        i += 3;
        continue;
      }

      switch (next) {
        case 'a':
          bytes.push(0x07);
          break;
        case 'b':
          bytes.push(0x08);
          break;
        case 'f':
          bytes.push(0x0c);
          break;
        case 'n':
          bytes.push(0x0a);
          break;
        case 'r':
          bytes.push(0x0d);
          break;
        case 't':
          bytes.push(0x09);
          break;
        case 'v':
          bytes.push(0x0b);
          break;
        case '\\':
          bytes.push(0x5c);
          break;
        case '"':
          bytes.push(0x22);
          break;
        default:
          for (const b of Buffer.from(next, 'utf8')) {
            bytes.push(b);
          }
          break;
      }
      i++;
      continue;
    }

    for (const b of Buffer.from(ch, 'utf8')) {
      bytes.push(b);
    }
  }

  return Buffer.from(bytes).toString('utf8');
}

function stripDiffPrefix(raw: string, prefix: 'a/' | 'b/'): string {
  const unquoted = unquoteGitPath(raw);
  if (unquoted.startsWith(prefix)) return unquoted.slice(2);
  return unquoted;
}

function parseDiffGitHeader(headerLine: string): { oldPath: string; newPath: string } | null {
  if (!headerLine.startsWith('diff --git ')) return null;
  const rest = headerLine.slice('diff --git '.length);
  if (!rest) return null;

  // Case 1: first path is C-quoted ("a/...")
  if (rest.startsWith('"')) {
    let end = 1;
    while (end < rest.length) {
      if (rest[end] === '\\') {
        end += 2;
        continue;
      }
      if (rest[end] === '"') break;
      end++;
    }
    if (end < rest.length && rest[end] === '"' && rest[end + 1] === ' ') {
      const rawOld = rest.slice(0, end + 1);
      const rawNew = rest.slice(end + 2).trim();
      return {
        oldPath: stripDiffPrefix(rawOld, 'a/'),
        newPath: stripDiffPrefix(rawNew, 'b/'),
      };
    }
  }

  // Case 2: standard unquoted `a/<old> b/<new>` or `a/<old> "b/<new>"` (handles spaces in paths!)
  if (rest.startsWith('a/')) {
    // Check quoted second path first: `a/... "b/..."`
    const quotedBIdx = rest.indexOf(' "b/');
    if (quotedBIdx !== -1 && rest.endsWith('"')) {
      const rawOld = rest.slice(0, quotedBIdx);
      const rawNew = rest.slice(quotedBIdx + 1);
      return {
        oldPath: stripDiffPrefix(rawOld, 'a/'),
        newPath: stripDiffPrefix(rawNew, 'b/'),
      };
    }

    // Collect all candidate ` b/` split positions
    const splitPositions: number[] = [];
    let searchFrom = 2;
    while (searchFrom < rest.length) {
      const pos = rest.indexOf(' b/', searchFrom);
      if (pos === -1) break;
      splitPositions.push(pos);
      searchFrom = pos + 3;
    }

    if (splitPositions.length > 0) {
      // Prefer exact symmetric match (`old === new`), which unambiguously resolves spaces in non-rename paths
      for (const pos of splitPositions) {
        const candOld = rest.slice(2, pos);
        const candNew = rest.slice(pos + 3);
        if (candOld === candNew) {
          return { oldPath: candOld, newPath: candNew };
        }
      }
      // For renames with spaces, pick the last ` b/` split
      const pos = splitPositions[splitPositions.length - 1];
      return {
        oldPath: rest.slice(2, pos),
        newPath: rest.slice(pos + 3),
      };
    }
  }

  // Fallback for non-standard prefixes (e.g. `i/`, `w/`)
  const fallbackMatch = rest.match(/^(\S+)\s+(\S+)$/);
  if (fallbackMatch) {
    return {
      oldPath: stripDiffPrefix(fallbackMatch[1], 'a/'),
      newPath: stripDiffPrefix(fallbackMatch[2], 'b/'),
    };
  }
  return null;
}

interface GitShowBudget {
  disabled: boolean;
  calls: number;
  consecutiveMisses: number;
}

const MAX_GIT_SHOW_CALLS = 60;
const MAX_GIT_SHOW_CONSECUTIVE_MISSES = 2;

function isSafeGitRefForShow(ref?: string): string | undefined {
  if (!ref) return undefined;
  const trimmed = ref.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('-') || trimmed.startsWith(':')) return undefined;
  if (/[\s\x00-\x1f\x7f]/.test(trimmed) || trimmed.includes('..')) return undefined;
  return trimmed;
}

function contentMatchesHunks(content: string, hunks: DiffHunk[]): boolean {
  if (hunks.length === 0) return true;
  const fileLines = content.replace(/\r\n/g, '\n').split('\n');

  for (const hunk of hunks) {
    let trailingDelAfterLastNew: string | undefined;
    let lastNewLineNum = hunk.newStart - 1;

    for (const l of hunk.lines) {
      if (l.type === 'add' || l.type === 'context') {
        if (l.newLineNumber === null) continue;
        if (l.newLineNumber < 1 || l.newLineNumber > fileLines.length) {
          return false;
        }
        if (fileLines[l.newLineNumber - 1] !== l.content) {
          return false;
        }
        lastNewLineNum = l.newLineNumber;
        trailingDelAfterLastNew = undefined;
      } else if (l.type === 'del') {
        if (trailingDelAfterLastNew === undefined) {
          trailingDelAfterLastNew = l.content;
        }
      }
    }

    // Guard against EOF-only deletion where all preceding context lines still match on an older branch
    if (
      trailingDelAfterLastNew !== undefined &&
      trailingDelAfterLastNew.trim().length > 0 &&
      lastNewLineNum >= 0 &&
      lastNewLineNum < fileLines.length &&
      fileLines[lastNewLineNum] === trailingDelAfterLastNew
    ) {
      return false;
    }

    // Guard against pure-deletion hunk with zero context lines (e.g. unified=0)
    if (hunk.newCount === 0 && hunk.lines.length > 0 && hunk.lines.every((l) => l.type === 'del')) {
      const startIdx = Math.max(0, hunk.oldStart - 1);
      if (startIdx + hunk.lines.length <= fileLines.length) {
        const allStillPresent = hunk.lines.every(
          (l, idx) => fileLines[startIdx + idx] === l.content,
        );
        if (allStillPresent) return false;
      }
    }
  }

  return true;
}

function reconstructFromHunks(status: FileChangeStatus, hunks: DiffHunk[]): string | undefined {
  if (hunks.length === 0) return undefined;

  // For added files, the diff hunks contain the complete file text
  if (status === 'added') {
    const out: string[] = [];
    for (const h of hunks) {
      for (const l of h.lines) {
        if (l.type === 'add' || l.type === 'context') {
          out.push(l.content);
        }
      }
    }
    return out.join('\n');
  }

  // For modified files when disk content isn't available or is from another branch,
  // reconstruct a sparse line-aligned buffer so AST/line checks still anchor accurately.
  let maxLine = 0;
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.newLineNumber && l.newLineNumber > maxLine) {
        maxLine = l.newLineNumber;
      }
    }
  }
  if (maxLine > 0 && maxLine <= 50_000) {
    const buffer = new Array<string>(maxLine).fill('');
    for (const h of hunks) {
      for (const l of h.lines) {
        if (l.newLineNumber !== null && l.type !== 'del') {
          buffer[l.newLineNumber - 1] = l.content;
        }
      }
    }
    return buffer.join('\n');
  }

  return undefined;
}

function loadNewContent(
  filePath: string,
  status: FileChangeStatus,
  isBinary: boolean,
  hunks: DiffHunk[],
  repoPath?: string,
  gitShowBudget?: GitShowBudget,
  options?: ParseUnifiedDiffOptions,
): string | undefined {
  if (status === 'deleted' || isBinary) return undefined;

  const safeHeadRef = options?.isWorkingTree ? undefined : isSafeGitRefForShow(options?.headRef);

  if (repoPath) {
    // 1. If we have an explicit non-working-tree headRef, check disk ONLY if it strictly matches all hunks
    //    (fast path when PR branch IS checked out), otherwise fall through to `git show <headRef>:<filePath>`.
    const abs = path.join(repoPath, filePath);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        const diskContent = fs.readFileSync(abs, 'utf8');
        if (contentMatchesHunks(diskContent, hunks)) {
          return diskContent;
        }
      }
    } catch {
      // Fall through to hunk reconstruction / bounded git show
    }

    // 2. For added files, hunks already contain the entire file — never spawn `git show`
    if (status === 'added' && hunks.length > 0) {
      return reconstructFromHunks(status, hunks);
    }

    // 3. Bounded `git show <headRef|HEAD>:<filePath>` for modified files (even if file existed on disk
    //    from a different checked-out branch like `main`)
    const budget = gitShowBudget;
    const canTryGitShow =
      !options?.isWorkingTree &&
      (!budget ||
        (!budget.disabled &&
          budget.calls < MAX_GIT_SHOW_CALLS &&
          budget.consecutiveMisses < MAX_GIT_SHOW_CONSECUTIVE_MISSES));

    if (canTryGitShow) {
      if (budget) budget.calls++;
      const targetRef = safeHeadRef ?? 'HEAD';
      try {
        const gitContent = execFileSync('git', ['show', `${targetRef}:${filePath}`], {
          cwd: repoPath,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          maxBuffer: 10 * 1024 * 1024,
          windowsHide: true,
        });
        if (contentMatchesHunks(gitContent, hunks)) {
          if (budget) budget.consecutiveMisses = 0;
          return gitContent;
        }
        if (budget) {
          budget.consecutiveMisses++;
          if (budget.consecutiveMisses >= MAX_GIT_SHOW_CONSECUTIVE_MISSES) {
            budget.disabled = true;
          }
        }
      } catch {
        if (budget) {
          budget.consecutiveMisses++;
          if (budget.consecutiveMisses >= MAX_GIT_SHOW_CONSECUTIVE_MISSES) {
            budget.disabled = true;
          }
        }
      }
    }
  }

  return reconstructFromHunks(status, hunks);
}

export function parseUnifiedDiff(
  rawDiff: string,
  repoPath?: string,
  options?: ParseUnifiedDiffOptions,
): ParsedFileDiff[] {
  if (!rawDiff || !rawDiff.trim()) return [];

  const normalized = rawDiff.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');

  // Split into per-file sections starting with "diff --git "
  const sections: string[][] = [];
  let current: string[] | null = null;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (current) sections.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) sections.push(current);

  const parsedFiles: ParsedFileDiff[] = [];
  const gitShowBudget: GitShowBudget = {
    disabled: !repoPath || !fs.existsSync(path.join(repoPath, '.git')),
    calls: 0,
    consecutiveMisses: 0,
  };

  for (let sectionIdx = 0; sectionIdx < sections.length; sectionIdx++) {
    const section = sections[sectionIdx];
    const headerLine = section[0] ?? '';
    let oldPathFromHeader = '';
    let newPathFromHeader = '';

    const parsedHeader = parseDiffGitHeader(headerLine);
    if (parsedHeader) {
      oldPathFromHeader = parsedHeader.oldPath;
      newPathFromHeader = parsedHeader.newPath;
    }

    let status: FileChangeStatus = 'modified';
    let oldPath: string | undefined;
    let newPath = newPathFromHeader;
    let isBinary = false;
    const hunks: DiffHunk[] = [];

    let i = 1;
    // Parse file metadata header lines before the first hunk
    while (i < section.length && !section[i].startsWith('@@ ')) {
      const l = section[i];
      if (l.startsWith('new file mode ')) {
        status = 'added';
      } else if (l.startsWith('deleted file mode ')) {
        status = 'deleted';
      } else if (l.startsWith('rename from ')) {
        status = 'renamed';
        oldPath = unquoteGitPath(l.slice('rename from '.length));
      } else if (l.startsWith('rename to ')) {
        status = 'renamed';
        newPath = unquoteGitPath(l.slice('rename to '.length));
      } else if (l.startsWith('--- ')) {
        const p = l.slice(4).split('\t')[0].trim();
        if (p === '/dev/null') {
          status = 'added';
        } else if (!oldPath) {
          oldPath = stripDiffPrefix(p, 'a/');
        }
      } else if (l.startsWith('+++ ')) {
        const p = l.slice(4).split('\t')[0].trim();
        if (p === '/dev/null') {
          status = 'deleted';
        } else {
          newPath = stripDiffPrefix(p, 'b/');
        }
      } else if (l.startsWith('Binary files ') || l === 'GIT binary patch') {
        isBinary = true;
      }
      i++;
    }

    const finalPath = normalizePath(
      status === 'deleted'
        ? (oldPath || oldPathFromHeader || newPath)
        : (newPath || newPathFromHeader || oldPath || oldPathFromHeader),
    );
    const normalizedOldPath =
      status === 'renamed' && oldPath && normalizePath(oldPath) !== finalPath
        ? normalizePath(oldPath)
        : undefined;

    // Parse hunks
    let additions = 0;
    let deletions = 0;

    while (i < section.length) {
      const l = section[i];
      const hunkMatch = l.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
      if (!hunkMatch) {
        i++;
        continue;
      }

      const oldStart = Number.parseInt(hunkMatch[1], 10);
      const oldCount = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3], 10);
      const newCount = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;

      let oldLine = oldStart;
      let newLine = newStart;
      const hunkLines: DiffLine[] = [];
      i++;

      while (i < section.length && !section[i].startsWith('@@ ')) {
        const hl = section[i];
        // Match `\ No newline at end of file` locale-agnostically per unified diff spec
        if (hl.startsWith('\\ ')) {
          i++;
          continue;
        }
        if (hl.startsWith('+')) {
          additions++;
          hunkLines.push({
            type: 'add',
            content: hl.slice(1),
            oldLineNumber: null,
            newLineNumber: newLine++,
          });
        } else if (hl.startsWith('-')) {
          deletions++;
          hunkLines.push({
            type: 'del',
            content: hl.slice(1),
            oldLineNumber: oldLine++,
            newLineNumber: null,
          });
        } else if (hl.startsWith(' ')) {
          hunkLines.push({
            type: 'context',
            content: hl.slice(1),
            oldLineNumber: oldLine++,
            newLineNumber: newLine++,
          });
        } else if (hl === '') {
          // Empty context line (some git diffs omit the leading space on blank lines).
          // Only treat as trailing split artifact if both old & new hunk counts are already satisfied.
          if (oldLine < oldStart + oldCount && newLine < newStart + newCount) {
            hunkLines.push({
              type: 'context',
              content: '',
              oldLineNumber: oldLine++,
              newLineNumber: newLine++,
            });
          } else if (i === section.length - 1) {
            break;
          }
        }
        i++;
      }

      hunks.push({
        header: l,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: hunkLines,
      });
    }

    const role = classifyAngularFileRole(finalPath);
    // Run noise detection BEFORE loading file content so lockfiles, assets, snapshots,
    // generated paths, pure renames, format-only, and import-sort-only files never touch disk or git.
    let noiseReason = detectNoiseReason(
      finalPath,
      status,
      isBinary,
      additions,
      deletions,
      hunks,
    );
    let newContent: string | undefined;
    if (!isBinary && status !== 'deleted' && !noiseReason) {
      newContent = loadNewContent(
        finalPath,
        status,
        isBinary,
        hunks,
        repoPath,
        gitShowBudget,
        options,
      );
      if (newContent && hasGeneratedFileHeader(newContent)) {
        noiseReason = 'generated';
        newContent = undefined;
      }
    }

    parsedFiles.push({
      path: finalPath,
      oldPath: normalizedOldPath,
      status,
      role,
      additions,
      deletions,
      isBinary,
      isNoise: Boolean(noiseReason),
      noiseReason,
      hunks,
      newContent,
    });
  }

  return parsedFiles;
}
