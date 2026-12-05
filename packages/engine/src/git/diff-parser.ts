import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AngularFileRole,
  DiffHunk,
  DiffLine,
  FileChangeStatus,
  NoiseReason,
  ParsedFileDiff,
} from '@prism/shared';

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

function hasGeneratedFileHeader(content: string): boolean {
  const head = content.slice(0, 400).toLowerCase();
  return (
    head.includes('@generated') ||
    head.includes('auto-generated') ||
    head.includes('do not edit manually') ||
    head.includes('automatically generated')
  );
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
    const addedLines: string[] = [];
    const deletedLines: string[] = [];
    for (const h of hunks) {
      for (const l of h.lines) {
        if (l.type === 'add') addedLines.push(l.content);
        else if (l.type === 'del') deletedLines.push(l.content);
      }
    }

    // Format-only check: whitespace-stripped added === deleted
    const addedNoWs = addedLines.join('').replace(/\s+/g, '');
    const deletedNoWs = deletedLines.join('').replace(/\s+/g, '');
    if (addedNoWs === deletedNoWs) {
      return 'format-only';
    }

    // Import-sort-only check: all non-empty changed lines are import statements with identical multiset
    const nonEmptyAdded = addedLines.map((l) => l.trim()).filter(Boolean);
    const nonEmptyDeleted = deletedLines.map((l) => l.trim()).filter(Boolean);
    if (
      nonEmptyAdded.length > 0 &&
      nonEmptyAdded.length === nonEmptyDeleted.length &&
      nonEmptyAdded.every((l) => /^import\s+/.test(l)) &&
      nonEmptyDeleted.every((l) => /^import\s+/.test(l))
    ) {
      const sortedAdded = [...nonEmptyAdded].sort();
      const sortedDeleted = [...nonEmptyDeleted].sort();
      if (sortedAdded.every((l, idx) => l === sortedDeleted[idx])) {
        return 'import-sort-only';
      }
    }
  }

  return undefined;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  return trimmed;
}

function stripDiffPrefix(raw: string, prefix: 'a/' | 'b/'): string {
  const unquoted = unquoteGitPath(raw);
  if (unquoted.startsWith(prefix)) return unquoted.slice(2);
  return unquoted;
}

interface GitShowBudget {
  disabled: boolean;
  calls: number;
  consecutiveMisses: number;
}

const MAX_GIT_SHOW_CALLS = 12;
const MAX_GIT_SHOW_CONSECUTIVE_MISSES = 2;

function findSampleAddedLine(hunks: DiffHunk[]): string | undefined {
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.type === 'add') {
        const trimmed = l.content.trim();
        if (trimmed.length >= 8) return trimmed;
      }
    }
  }
  return undefined;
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
): string | undefined {
  if (status === 'deleted' || isBinary) return undefined;

  const sampleAdd = findSampleAddedLine(hunks);
  let existedOnDisk = false;

  if (repoPath) {
    const abs = path.join(repoPath, filePath);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        existedOnDisk = true;
        const diskContent = fs.readFileSync(abs, 'utf8');
        // Verify disk content is reasonably consistent with the diff's added lines
        // (guards against viewing a PR branch while another branch is checked out)
        if (!sampleAdd || diskContent.includes(sampleAdd)) {
          return diskContent;
        }
      }
    } catch {
      // Fall through to hunk reconstruction / bounded git show
    }

    // For added files, hunks already contain the entire file — never spawn `git show`
    if (status === 'added' && hunks.length > 0) {
      return reconstructFromHunks(status, hunks);
    }

    // Bounded fallback: try `git show HEAD:<filePath>` ONLY if budget remains and HEAD may match.
    // Avoids spawning hundreds of `git show` subprocesses when reviewing a PR while on another branch.
    const budget = gitShowBudget;
    const canTryGitShow =
      !existedOnDisk &&
      (!budget ||
        (!budget.disabled &&
          budget.calls < MAX_GIT_SHOW_CALLS &&
          budget.consecutiveMisses < MAX_GIT_SHOW_CONSECUTIVE_MISSES));

    if (canTryGitShow) {
      if (budget) budget.calls++;
      try {
        const gitContent = execFileSync('git', ['show', `HEAD:${filePath}`], {
          cwd: repoPath,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          maxBuffer: 10 * 1024 * 1024,
        });
        if (!sampleAdd || gitContent.includes(sampleAdd)) {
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

export function parseUnifiedDiff(rawDiff: string, repoPath?: string): ParsedFileDiff[] {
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

  for (const section of sections) {
    const headerLine = section[0] ?? '';
    let oldPathFromHeader = '';
    let newPathFromHeader = '';

    const headerMatch = headerLine.match(/^diff --git ("?.+?"?) ("?.+?"?)$/);
    if (headerMatch) {
      oldPathFromHeader = stripDiffPrefix(headerMatch[1], 'a/');
      newPathFromHeader = stripDiffPrefix(headerMatch[2], 'b/');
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
        const p = l.slice(4).trim();
        if (p === '/dev/null') {
          status = 'added';
        } else if (!oldPath) {
          oldPath = stripDiffPrefix(p, 'a/');
        }
      } else if (l.startsWith('+++ ')) {
        const p = l.slice(4).trim();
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
      status === 'deleted' ? (oldPath ?? oldPathFromHeader ?? newPath) : (newPath || newPathFromHeader),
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
        if (hl.startsWith('\\ No newline at end of file')) {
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
        } else if (hl === '' && i === section.length - 1) {
          // Trailing newline from splitting rawDiff
          break;
        } else if (hl === '') {
          // Empty context line (some git diffs omit the leading space on blank lines)
          if (oldLine < oldStart + oldCount || newLine < newStart + newCount) {
            hunkLines.push({
              type: 'context',
              content: '',
              oldLineNumber: oldLine++,
              newLineNumber: newLine++,
            });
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
      newContent = loadNewContent(finalPath, status, isBinary, hunks, repoPath, gitShowBudget);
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
