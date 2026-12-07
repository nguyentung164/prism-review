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
const DEFAULT_POLL_WITH_WATCHER_MS = 3_000;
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

const IGNORED_GIT_PREFIXES = ['.git/objects', '.git/logs', '.git/refs'];

export interface WorkingTreeWatcherHandle {
  close(): void;
}

interface InternalFingerprintSnapshot {
  fingerprint: string;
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

function stripGitQuotes(rawPath: string): string {
  let cleaned = rawPath.trim();
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1);
  }
  return normalizeRelPath(cleaned);
}

function normalizePorcelainPath(rawPath: string): string {
  let cleaned = rawPath.trim();
  const arrowIdx = cleaned.lastIndexOf(' -> ');
  if (arrowIdx !== -1) {
    cleaned = cleaned.slice(arrowIdx + 4).trim();
  }
  return stripGitQuotes(cleaned);
}

function isIgnoredWatchPath(rawPath: string): boolean {
  const normalized = normalizeRelPath(rawPath);
  if (!normalized) return false;

  // Explicitly allow .git/index and .git/HEAD so git add / git commit trigger updates
  if (normalized === '.git/index' || normalized === '.git/HEAD') {
    return false;
  }

  for (const prefix of IGNORED_GIT_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return true;
    }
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
      env: process.env,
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

async function computeWorkingTreeSnapshot(
  repoPath: string,
): Promise<InternalFingerprintSnapshot> {
  const resolvedRoot = path.resolve(repoPath);
  const rootStat = await fs.stat(resolvedRoot);
  if (!rootStat.isDirectory()) {
    throw new Error(`Repository path is not a directory: ${resolvedRoot}`);
  }

  // Single `git status` call derives both WorkingTreeStatus and fingerprint data (no duplicate subprocess)
  const [porcelainRes, headRes] = await Promise.all([
    safeGitExec(resolvedRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall']),
    safeGitExec(resolvedRoot, ['rev-parse', 'HEAD']),
  ]);

  const headSha = headRes.ok ? headRes.stdout.trim() || 'UNBORN' : 'UNBORN';
  const porcelainLines: string[] = [];
  const dirtySet = new Set<string>();
  const porcelainByFile = new Map<string, string>();

  let stagedFiles = 0;
  let unstagedFiles = 0;
  let untrackedFiles = 0;
  const statusSeenFiles = new Set<string>();

  if (porcelainRes.ok && porcelainRes.stdout) {
    for (const line of porcelainRes.stdout.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const x = line[0];
      const y = line[1];
      if (x === '!' && y === '!') continue;

      const filePath = normalizePorcelainPath(line.slice(3));
      if (!filePath) continue;

      // Ignore PrismReview's own metadata (.review-rules/) and build caches so saving
      // False Positive suppressions or rules never triggers a spurious Live Watch rescan
      if (isIgnoredWatchPath(filePath)) continue;

      if (x === '?' && y === '?') {
        untrackedFiles++;
      } else {
        if (x !== ' ' && x !== '?') stagedFiles++;
        if (y !== ' ' && y !== '?') unstagedFiles++;
      }
      statusSeenFiles.add(filePath);

      porcelainLines.push(line);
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

  if (result.size === 0) {
    for (const file of nextDirty) {
      if (!isIgnoredWatchPath(file)) {
        result.add(file);
        if (result.size >= 10) break;
      }
    }
  }
  if (result.size === 0) {
    for (const hint of gitHints) {
      result.add(hint);
    }
  }

  return Array.from(result).slice(0, MAX_EMITTED_CHANGED_FILES);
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
  let lastFingerprint: string | null = null;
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
      const snapshot = await computeWorkingTreeSnapshot(resolvedRepoPath);
      if (closed) return;

      const timestamp = new Date().toISOString();

      if (!ready) {
        ready = true;
        lastFingerprint = snapshot.fingerprint;
        lastDirtyFiles = new Set(snapshot.dirtyFiles);
        lastFileStats = snapshot.fileStats;
        lastPorcelainByFile = snapshot.porcelainByFile;
        emit({
          type: 'ready',
          repoPath: resolvedRepoPath,
          fingerprint: snapshot.fingerprint,
          changedFiles: [],
          workingTree: snapshot.workingTree,
          timestamp,
        });
      } else if (snapshot.fingerprint !== lastFingerprint) {
        const changedFiles = collectChangedFiles(
          hints,
          lastDirtyFiles,
          snapshot.dirtyFiles,
          lastFileStats,
          snapshot.fileStats,
          lastPorcelainByFile,
          snapshot.porcelainByFile,
        );
        lastFingerprint = snapshot.fingerprint;
        lastDirtyFiles = new Set(snapshot.dirtyFiles);
        lastFileStats = snapshot.fileStats;
        lastPorcelainByFile = snapshot.porcelainByFile;
        emit({
          type: 'changed',
          repoPath: resolvedRepoPath,
          fingerprint: snapshot.fingerprint,
          changedFiles,
          workingTree: snapshot.workingTree,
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
