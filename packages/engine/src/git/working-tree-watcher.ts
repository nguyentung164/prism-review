import { execFile as execFileCb } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync, { type FSWatcher } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WorkingTreeStatus, WorkingTreeWatchEvent } from '@prism/shared';

const execFile = promisify(execFileCb);

const GIT_TIMEOUT_MS = 8_000;
const GIT_MAX_BUFFER = 10 * 1024 * 1024;
const MAX_STAT_FILES = 500;
const STAT_CONCURRENCY = 32;
const MAX_EMITTED_CHANGED_FILES = 50;
const DEFAULT_DEBOUNCE_MS = 450;
const DEFAULT_POLL_WITH_WATCHER_MS = 15_000;
const DEFAULT_POLL_WORKTREE_MS = 3_000;
const DEFAULT_POLL_FALLBACK_MS = 1_800;

const IGNORED_PATH_SEGMENTS = new Set([
  'node_modules',
  'dist',
  'build',
  'target',
  '.angular',
  '.vite',
  '.turbo',
  '.next',
  'coverage',
  '.DS_Store',
  '.review-rules',
]);

export interface WorkingTreeWatcherHandle {
  close(): void;
}

interface InternalFingerprintSnapshot {
  fingerprint: string;
  headSha: string;
  currentBranch: string;
  gitIndexSig: string;
  workingTree: WorkingTreeStatus;
  dirtyFiles: string[];
  fileStats: Map<string, string>;
  porcelainByFile: Map<string, string>;
}

function emptyWorkingTreeStatus(): WorkingTreeStatus {
  return {
    hasChanges: false,
    stagedFiles: 0,
    unstagedFiles: 0,
    untrackedFiles: 0,
    totalFiles: 0,
    sampleFiles: [],
  };
}

function normalizeRelPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function isIgnoredWatchPath(rawPath: string): boolean {
  const normalized = normalizeRelPath(rawPath);
  if (!normalized) return false;

  // Explicitly allow .git/index, .git/HEAD, .git/packed-refs, and .git/refs/heads/*
  // (excluding *.lock) so CLI `git add`, `git commit`, `git reset`, `git checkout`, `git rebase`
  // trigger instant updates instead of waiting for the fallback poll.
  if (
    normalized === '.git/index' ||
    normalized === '.git/HEAD' ||
    normalized === '.git/packed-refs' ||
    (normalized.startsWith('.git/refs/heads/') && !normalized.endsWith('.lock'))
  ) {
    return false;
  }

  // Ignore all other internal .git/ files (e.g. .git/index.lock, .git/FETCH_HEAD,
  // .git/ORIG_HEAD, .git/COMMIT_EDITMSG, .git/config, .git/objects, .git/logs)
  if (normalized === '.git' || normalized.startsWith('.git/')) {
    return true;
  }

  const segments = normalized.split('/');
  for (const segment of segments) {
    if (IGNORED_PATH_SEGMENTS.has(segment)) {
      return true;
    }
  }

  return false;
}

async function safeGitExec(
  repoPath: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFile('git', args, {
      cwd: repoPath,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      windowsHide: true,
    });
    return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string };
    return {
      ok: false,
      stdout: typeof e?.stdout === 'string' ? e.stdout : '',
      stderr: typeof e?.stderr === 'string' ? e.stderr : '',
    };
  }
}

function extractNthSpaceTail(record: string, spaceCount: number): string {
  let seen = 0;
  for (let i = 0; i < record.length; i++) {
    if (record.charCodeAt(i) === 32) {
      seen++;
      if (seen === spaceCount) {
        return record.slice(i + 1);
      }
    }
  }
  return '';
}

interface ResolvedGitLayout {
  absGitIndexPath: string;
  isExternalGitDir: boolean;
}

async function resolveGitLayout(resolvedRoot: string): Promise<ResolvedGitLayout> {
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  const res = await safeGitExec(resolvedRoot, [
    'rev-parse',
    '--git-path',
    'index',
    '--git-dir',
    '--git-common-dir',
  ]);
  const lines = res.ok
    ? res.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
    : [];
  const rawIndex = lines[0] || path.join('.git', 'index');
  const rawGitDir = lines[1] || '.git';
  const rawCommonDir = lines[2] || rawGitDir;

  const absGitIndexPath = path.isAbsolute(rawIndex)
    ? rawIndex
    : path.resolve(resolvedRoot, rawIndex);
  const absGitDir = path.isAbsolute(rawGitDir)
    ? rawGitDir
    : path.resolve(resolvedRoot, rawGitDir);
  const absCommonDir = path.isAbsolute(rawCommonDir)
    ? rawCommonDir
    : path.resolve(resolvedRoot, rawCommonDir);

  const isExternalGitDir =
    !absGitDir.startsWith(rootPrefix) || !absCommonDir.startsWith(rootPrefix);

  return { absGitIndexPath, isExternalGitDir };
}

async function computeWorkingTreeSnapshot(
  repoPath: string,
  cachedLayout?: ResolvedGitLayout | null,
): Promise<InternalFingerprintSnapshot> {
  const resolvedRoot = path.resolve(repoPath);
  const rootStat = await fs.stat(resolvedRoot);
  if (!rootStat.isDirectory()) {
    throw new Error(`Repository path is not a directory: ${resolvedRoot}`);
  }

  // Single atomic `git status --porcelain=v2 --branch -uall -z` subprocess gives
  // HEAD SHA, current branch, and exact NUL-delimited file statuses without escaping bugs.
  const [porcelainRes, layout] = await Promise.all([
    safeGitExec(resolvedRoot, [
      '-c',
      'core.quotepath=false',
      'status',
      '--porcelain=v2',
      '--branch',
      '-uall',
      '-z',
    ]),
    cachedLayout ? Promise.resolve(cachedLayout) : resolveGitLayout(resolvedRoot),
  ]);

  let headSha = 'UNBORN';
  let currentBranch = '';
  let gitIndexSig = 'missing';
  try {
    const idxStat = await fs.stat(layout.absGitIndexPath);
    gitIndexSig = `${idxStat.size}:${idxStat.mtimeMs}`;
  } catch {
    gitIndexSig = 'missing';
  }
  const porcelainLines: string[] = [];
  const dirtySet = new Set<string>();
  const porcelainByFile = new Map<string, string>();

  let stagedFiles = 0;
  let unstagedFiles = 0;
  let untrackedFiles = 0;
  const statusSeenFiles = new Set<string>();

  if (porcelainRes.ok && porcelainRes.stdout) {
    const records = porcelainRes.stdout.split('\0');
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (!rec) continue;

      if (rec.startsWith('# ')) {
        if (rec.startsWith('# branch.oid ')) {
          const oid = rec.slice('# branch.oid '.length).trim();
          headSha = oid && oid !== '(initial)' ? oid : 'UNBORN';
        } else if (rec.startsWith('# branch.head ')) {
          const head = rec.slice('# branch.head '.length).trim();
          currentBranch = head === '(detached)' ? 'HEAD' : head;
        }
        continue;
      }

      const tag = rec[0];
      if (tag === '!') continue;

      let x = '.';
      let y = '.';
      let rawFilePath = '';
      let fingerprintLine = rec;

      if (tag === '?') {
        if (rec.length < 3 || rec[1] !== ' ') continue;
        x = '?';
        y = '?';
        rawFilePath = rec.slice(2);
      } else if (tag === '1') {
        if (rec.length < 5 || rec[1] !== ' ') continue;
        x = rec[2];
        y = rec[3];
        rawFilePath = extractNthSpaceTail(rec, 8);
      } else if (tag === '2') {
        if (rec.length < 5 || rec[1] !== ' ') continue;
        x = rec[2];
        y = rec[3];
        rawFilePath = extractNthSpaceTail(rec, 9);
        // Porcelain v2 `-z` emits `<origPath>` as the immediately following NUL-delimited record
        const origPath = i + 1 < records.length ? records[++i] : '';
        if (origPath) {
          fingerprintLine = `${rec}\t${origPath}`;
        }
      } else if (tag === 'u') {
        if (rec.length < 5 || rec[1] !== ' ') continue;
        x = rec[2];
        y = rec[3];
        rawFilePath = extractNthSpaceTail(rec, 10);
      } else {
        continue;
      }

      const filePath = normalizeRelPath(rawFilePath);
      if (!filePath) continue;

      // Ignore PrismReview's own metadata (.review-rules/) and build caches so saving
      // False Positive suppressions or rules never triggers a spurious Live Watch rescan
      if (isIgnoredWatchPath(filePath)) continue;

      if (x === '?' && y === '?') {
        untrackedFiles++;
      } else {
        if (x !== '.' && x !== ' ' && x !== '?') stagedFiles++;
        if (y !== '.' && y !== ' ' && y !== '?') unstagedFiles++;
      }
      statusSeenFiles.add(filePath);

      porcelainLines.push(fingerprintLine);
      dirtySet.add(filePath);
      porcelainByFile.set(filePath, `${x}${y}`);
    }
  }

  const workingTree: WorkingTreeStatus = {
    hasChanges: statusSeenFiles.size > 0,
    stagedFiles,
    unstagedFiles,
    untrackedFiles,
    totalFiles: statusSeenFiles.size,
    sampleFiles: Array.from(statusSeenFiles).slice(0, 8),
  };

  const dirtyFiles = Array.from(dirtySet).sort();
  const filesToStat = dirtyFiles.slice(0, MAX_STAT_FILES);
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;

  const statEntries = new Array<[string, string]>(filesToStat.length);
  let statCursor = 0;
  const workerCount = Math.min(STAT_CONCURRENCY, filesToStat.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (statCursor < filesToStat.length) {
        const idx = statCursor++;
        const relPath = filesToStat[idx];
        const absPath = path.resolve(resolvedRoot, relPath);
        if (!absPath.startsWith(rootPrefix)) {
          statEntries[idx] = [relPath, 'outside'];
          continue;
        }
        try {
          const stat = await fs.stat(absPath);
          statEntries[idx] = [relPath, `${stat.size}:${stat.mtimeMs}`];
        } catch {
          statEntries[idx] = [relPath, 'missing'];
        }
      }
    }),
  );

  const fileStats = new Map<string, string>(statEntries);

  const hash = crypto.createHash('sha1');
  hash.update(`head:${headSha}\n`);
  hash.update(`branch:${currentBranch}\n`);
  hash.update(`git-index:${gitIndexSig}\n`);
  hash.update(
    `counts:${workingTree.stagedFiles}:${workingTree.unstagedFiles}:${workingTree.untrackedFiles}:${workingTree.totalFiles}\n`,
  );
  for (const line of porcelainLines.sort()) {
    hash.update(`p:${line}\n`);
  }
  for (const [relPath, sig] of statEntries) {
    hash.update(`s:${relPath}:${sig}\n`);
  }

  return {
    fingerprint: hash.digest('hex'),
    headSha,
    currentBranch,
    gitIndexSig,
    workingTree,
    dirtyFiles,
    fileStats,
    porcelainByFile,
  };
}

export async function computeWorkingTreeFingerprint(repoPath: string): Promise<{
  fingerprint: string;
  workingTree: WorkingTreeStatus;
  dirtyFiles: string[];
}> {
  const snapshot = await computeWorkingTreeSnapshot(repoPath);
  return {
    fingerprint: snapshot.fingerprint,
    workingTree: snapshot.workingTree,
    dirtyFiles: snapshot.dirtyFiles,
  };
}

function collectChangedFiles(
  hints: string[],
  prevDirty: Set<string>,
  nextDirty: string[],
  prevStats: Map<string, string>,
  nextStats: Map<string, string>,
  prevPorcelain: Map<string, string>,
  nextPorcelain: Map<string, string>,
  indexChanged: boolean,
  headChanged: boolean,
): string[] {
  const result = new Set<string>();
  const gitHints: string[] = [];

  for (const hint of hints) {
    if (hint.startsWith('.git/') || hint === '.git') {
      gitHints.push(hint);
    } else if (hint && !isIgnoredWatchPath(hint)) {
      result.add(hint);
    }
  }

  const nextDirtySet = new Set(nextDirty);
  for (const file of nextDirty) {
    if (isIgnoredWatchPath(file)) continue;
    if (
      !prevDirty.has(file) ||
      prevStats.get(file) !== nextStats.get(file) ||
      prevPorcelain.get(file) !== nextPorcelain.get(file)
    ) {
      result.add(file);
    }
  }
  for (const file of prevDirty) {
    if (isIgnoredWatchPath(file)) continue;
    if (!nextDirtySet.has(file)) {
      result.add(file);
    }
  }

  // Always preserve `.git/index` & `.git/HEAD` markers when the index/HEAD changed (even if
  // workspace files also changed in the same debounce window) so Desktop staged-mode refresh
  // (`indexTouched`) triggers reliably on `git add -p` and simultaneous edit + `git add`!
  const preservedGitPaths: string[] = [];
  const hasIndexHint = gitHints.some((h) => h === '.git/index' || h.startsWith('.git/index'));
  const hasHeadHint = gitHints.some((h) => h === '.git/HEAD' || h.startsWith('.git/refs/'));
  if (indexChanged || hasIndexHint) {
    preservedGitPaths.push('.git/index');
  }
  if (headChanged || hasHeadHint) {
    preservedGitPaths.push('.git/HEAD');
  }

  if (result.size === 0 && preservedGitPaths.length === 0) {
    for (const file of nextDirty) {
      if (!isIgnoredWatchPath(file)) {
        result.add(file);
        if (result.size >= 10) break;
      }
    }
  }
  if (result.size === 0 && preservedGitPaths.length === 0) {
    for (const hint of gitHints) {
      preservedGitPaths.push(hint);
    }
  }

  const maxWorkspaceFiles = Math.max(0, MAX_EMITTED_CHANGED_FILES - preservedGitPaths.length);
  const combined: string[] = [];
  const seen = new Set<string>();
  for (const file of Array.from(result).slice(0, maxWorkspaceFiles)) {
    if (!seen.has(file)) {
      seen.add(file);
      combined.push(file);
    }
  }
  for (const gitPath of preservedGitPaths) {
    if (!seen.has(gitPath) && combined.length < MAX_EMITTED_CHANGED_FILES) {
      seen.add(gitPath);
      combined.push(gitPath);
    }
  }

  return combined;
}

export function startWorkingTreeWatch(
  repoPath: string,
  onEvent: (event: WorkingTreeWatchEvent) => void,
  opts?: { debounceMs?: number; pollIntervalMs?: number },
): WorkingTreeWatcherHandle {
  const resolvedRepoPath = path.resolve(repoPath);
  const debounceMs = Math.max(50, Math.floor(opts?.debounceMs ?? DEFAULT_DEBOUNCE_MS));

  let closed = false;
  let ready = false;
  let checking = false;
  let pendingRecheck = false;
  let cachedGitLayout: ResolvedGitLayout | null = null;
  let adjustedWorktreePoll = false;
  let lastFingerprint: string | null = null;
  let lastHeadSha: string | null = null;
  let lastBranch: string | null = null;
  let lastGitIndexSig: string | null = null;
  let lastDirtyFiles = new Set<string>();
  let lastFileStats = new Map<string, string>();
  let lastPorcelainByFile = new Map<string, string>();
  const pendingHintFiles = new Set<string>();

  let watcher: FSWatcher | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  const emit = (event: WorkingTreeWatchEvent): void => {
    if (closed) return;
    try {
      onEvent(event);
    } catch {
      // Protect watcher internals from downstream listener errors
    }
  };

  const runCheck = async (fromFsEvent: boolean): Promise<void> => {
    if (closed) return;
    if (checking) {
      if (fromFsEvent) {
        pendingRecheck = true;
      }
      return;
    }

    checking = true;
    const hints = Array.from(pendingHintFiles);
    pendingHintFiles.clear();

    try {
      if (!cachedGitLayout) {
        cachedGitLayout = await resolveGitLayout(resolvedRepoPath);
        if (closed) return;
        // Worktrees store `.git/refs/heads/*` outside `resolvedRepoPath`, so keep a faster
        // 3s safety poll for external gitdirs while normal repos stay calm at 15s.
        if (
          fsWatchAvailable &&
          cachedGitLayout.isExternalGitDir &&
          !adjustedWorktreePoll &&
          opts?.pollIntervalMs === undefined
        ) {
          adjustedWorktreePoll = true;
          startPollTimer(DEFAULT_POLL_WORKTREE_MS);
        }
      }
      const snapshot = await computeWorkingTreeSnapshot(resolvedRepoPath, cachedGitLayout);
      if (closed) return;

      const timestamp = new Date().toISOString();

      if (!ready) {
        ready = true;
        lastFingerprint = snapshot.fingerprint;
        lastHeadSha = snapshot.headSha;
        lastBranch = snapshot.currentBranch;
        lastGitIndexSig = snapshot.gitIndexSig;
        lastDirtyFiles = new Set(snapshot.dirtyFiles);
        lastFileStats = snapshot.fileStats;
        lastPorcelainByFile = snapshot.porcelainByFile;
        emit({
          type: 'ready',
          repoPath: resolvedRepoPath,
          fingerprint: snapshot.fingerprint,
          changedFiles: [],
          workingTree: snapshot.workingTree,
          headSha: snapshot.headSha,
          ...(snapshot.currentBranch ? { currentBranch: snapshot.currentBranch } : {}),
          headChanged: false,
          timestamp,
        });
      } else if (snapshot.fingerprint !== lastFingerprint) {
        const indexChanged =
          lastGitIndexSig !== null && snapshot.gitIndexSig !== lastGitIndexSig;
        const headChanged =
          (lastHeadSha !== null && snapshot.headSha !== lastHeadSha) ||
          (lastBranch !== null && snapshot.currentBranch !== lastBranch);
        const changedFiles = collectChangedFiles(
          hints,
          lastDirtyFiles,
          snapshot.dirtyFiles,
          lastFileStats,
          snapshot.fileStats,
          lastPorcelainByFile,
          snapshot.porcelainByFile,
          indexChanged,
          headChanged,
        );
        lastFingerprint = snapshot.fingerprint;
        lastHeadSha = snapshot.headSha;
        lastBranch = snapshot.currentBranch;
        lastGitIndexSig = snapshot.gitIndexSig;
        lastDirtyFiles = new Set(snapshot.dirtyFiles);
        lastFileStats = snapshot.fileStats;
        lastPorcelainByFile = snapshot.porcelainByFile;
        emit({
          type: 'changed',
          repoPath: resolvedRepoPath,
          fingerprint: snapshot.fingerprint,
          changedFiles,
          workingTree: snapshot.workingTree,
          headSha: snapshot.headSha,
          ...(snapshot.currentBranch ? { currentBranch: snapshot.currentBranch } : {}),
          headChanged,
          timestamp,
        });
      }
    } catch (err: unknown) {
      if (closed) return;
      emit({
        type: 'error',
        repoPath: resolvedRepoPath,
        fingerprint: lastFingerprint ?? '',
        changedFiles: [],
        workingTree: emptyWorkingTreeStatus(),
        timestamp: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      checking = false;
      if (!closed && pendingRecheck) {
        pendingRecheck = false;
        void runCheck(true);
      }
    }
  };

  const scheduleDebouncedCheck = (): void => {
    if (closed) return;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runCheck(true);
    }, debounceMs);
    if (typeof debounceTimer.unref === 'function') {
      debounceTimer.unref();
    }
  };

  const startPollTimer = (intervalMs: number): void => {
    if (closed) return;
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    pollTimer = setInterval(() => {
      void runCheck(false);
    }, intervalMs);
    if (typeof pollTimer.unref === 'function') {
      pollTimer.unref();
    }
  };

  let fsWatchAvailable = false;
  try {
    watcher = fsSync.watch(resolvedRepoPath, { recursive: true }, (_eventType, filename) => {
      if (closed) return;

      if (filename) {
        const normalized = normalizeRelPath(filename);
        if (normalized && isIgnoredWatchPath(normalized)) {
          return;
        }
        if (normalized) {
          pendingHintFiles.add(normalized);
        }
      }

      scheduleDebouncedCheck();
    });

    watcher.on('error', () => {
      if (closed) return;
      try {
        watcher?.close();
      } catch {
        // Ignore close errors
      }
      watcher = null;
      const fallbackMs = Math.max(250, Math.floor(opts?.pollIntervalMs ?? DEFAULT_POLL_FALLBACK_MS));
      startPollTimer(fallbackMs);
    });

    fsWatchAvailable = true;
  } catch {
    watcher = null;
    fsWatchAvailable = false;
  }

  const effectivePollMs = Math.max(
    250,
    Math.floor(
      opts?.pollIntervalMs ??
        (fsWatchAvailable ? DEFAULT_POLL_WITH_WATCHER_MS : DEFAULT_POLL_FALLBACK_MS),
    ),
  );
  startPollTimer(effectivePollMs);

  // Immediately compute initial fingerprint and emit 'ready'
  void runCheck(false);

  return {
    close(): void {
      if (closed) return;
      closed = true;

      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (watcher !== null) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors
        }
        watcher = null;
      }
      pendingHintFiles.clear();
    },
  };
}
