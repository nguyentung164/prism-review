import { execFile as execFileCb, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  CliToolStatus,
  EnvironmentStatus,
  Finding,
  GitHubPublishResult,
  GitHubReviewComment,
  PrSummary,
  WorkingTreeMode,
  WorkingTreeStatus,
} from '@prism/shared';

const execFile = promisify(execFileCb);

const DEFAULT_TIMEOUT_MS = 10_000;
const DIFF_MAX_BUFFER = 50 * 1024 * 1024; // 50 MB for huge PR diffs

interface ExecResult {
  stdout: string;
  stderr: string;
  ok: boolean;
}

async function safeExec(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; maxBuffer?: number } = {},
): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFile(cmd, args, {
      cwd: opts.cwd,
      timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBuffer: opts.maxBuffer ?? 10 * 1024 * 1024,
      env: process.env,
    });
    return { stdout: stdout ?? '', stderr: stderr ?? '', ok: true };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string };
    return {
      stdout: typeof e?.stdout === 'string' ? e.stdout : '',
      stderr: typeof e?.stderr === 'string' ? e.stderr : '',
      ok: false,
    };
  }
}

async function resolveBinaryPath(cmd: string): Promise<string | undefined> {
  const lookup = process.platform === 'win32' ? 'where' : 'which';
  const res = await safeExec(lookup, [cmd], { timeoutMs: 4000 });
  if (!res.ok) return undefined;
  const firstLine = res.stdout.trim().split(/\r?\n/)[0]?.trim();
  return firstLine || undefined;
}

function extractFirstLine(text: string): string | undefined {
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return line;
}

async function detectCliTool(
  cmd: string,
  versionArgs: string[] = ['--version'],
): Promise<CliToolStatus> {
  const binPath = await resolveBinaryPath(cmd);
  const ver = await safeExec(cmd, versionArgs, { timeoutMs: 5000 });
  if (!ver.ok && !binPath) {
    return { installed: false };
  }
  const versionText = extractFirstLine(ver.stdout) ?? extractFirstLine(ver.stderr);
  return {
    installed: Boolean(binPath || ver.ok),
    path: binPath,
    version: versionText,
  };
}

export async function detectEnvironment(): Promise<EnvironmentStatus> {
  const [ghBase, claude, codex, ollama] = await Promise.all([
    detectCliTool('gh'),
    detectCliTool('claude'),
    detectCliTool('codex'),
    detectCliTool('ollama'),
  ]);

  const gh: CliToolStatus = { ...ghBase };
  if (gh.installed) {
    const authRes = await safeExec('gh', ['auth', 'status'], { timeoutMs: 6000 });
    const combined = `${authRes.stdout}\n${authRes.stderr}`;
    gh.authenticated = authRes.ok;
    const accountMatch =
      combined.match(/Logged in to [^\s]+ account ([^\s(]+)/i) ??
      combined.match(/Logged in to [^\s]+ as ([^\s(]+)/i);
    if (accountMatch?.[1]) {
      gh.account = accountMatch[1].trim();
    }
  }

  return {
    gh,
    claude,
    codex,
    ollama,
    platform: os.platform(),
    arch: os.arch(),
    cpuModel: os.cpus()[0]?.model,
    memoryGb: Math.round(os.totalmem() / 1024 ** 3),
  };
}

interface GhPrRaw {
  number: number;
  title: string;
  author?: { login?: string; name?: string };
  baseRefName: string;
  headRefName: string;
  url?: string;
  state?: 'OPEN' | 'CLOSED' | 'MERGED';
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  updatedAt?: string;
  labels?: Array<{ name: string }>;
}

function mapGhPrToSummary(raw: GhPrRaw): PrSummary {
  return {
    id: `pr-${raw.number}`,
    source: 'github-pr',
    number: raw.number,
    title: raw.title || `PR #${raw.number}`,
    author: raw.author?.login ?? raw.author?.name ?? 'unknown',
    baseRef: raw.baseRefName,
    headRef: raw.headRefName,
    url: raw.url,
    state: raw.state ?? 'OPEN',
    additions: raw.additions ?? 0,
    deletions: raw.deletions ?? 0,
    changedFiles: raw.changedFiles ?? 0,
    updatedAt: raw.updatedAt ?? new Date().toISOString(),
    labels: (raw.labels ?? []).map((l) => l.name).filter(Boolean),
  };
}

function parseRepoNameFromRemote(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return undefined;
  // Matches git@github.com:owner/repo.git or https://github.com/owner/repo.git
  const sshMatch = trimmed.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/);
  if (sshMatch?.[1]) return sshMatch[1];
  return undefined;
}

async function detectDefaultBaseBranch(
  repoPath: string,
  branches: string[],
): Promise<string> {
  // Try origin/HEAD first
  const sym = await safeExec('git', ['symbolic-ref', 'refs/remotes/origin/HEAD'], {
    cwd: repoPath,
  });
  if (sym.ok) {
    const ref = sym.stdout.trim().replace(/^refs\/remotes\/origin\//, '');
    if (ref && branches.includes(ref)) return ref;
  }
  if (branches.includes('main')) return 'main';
  if (branches.includes('master')) return 'master';
  if (branches.includes('develop')) return 'develop';
  return branches[0] ?? 'main';
}

function parseShortStat(shortStat: string): {
  changedFiles: number;
  additions: number;
  deletions: number;
} {
  const filesMatch = shortStat.match(/(\d+)\s+files?\s+changed/);
  const insMatch = shortStat.match(/(\d+)\s+insertions?\(\+\)/);
  const delMatch = shortStat.match(/(\d+)\s+deletions?\(-\)/);
  return {
    changedFiles: filesMatch ? Number.parseInt(filesMatch[1], 10) : 0,
    additions: insMatch ? Number.parseInt(insMatch[1], 10) : 0,
    deletions: delMatch ? Number.parseInt(delMatch[1], 10) : 0,
  };
}

async function getCommitMeta(
  repoPath: string,
  ref: string,
): Promise<{ title: string; author: string; updatedAt: string }> {
  const res = await safeExec('git', ['log', '-1', '--format=%s%x1f%an%x1f%aI', ref], {
    cwd: repoPath,
  });
  if (!res.ok || !res.stdout.trim()) {
    return {
      title: ref,
      author: 'local',
      updatedAt: new Date().toISOString(),
    };
  }
  const [title, author, updatedAt] = res.stdout.trim().split('\x1f');
  return {
    title: title || ref,
    author: author || 'local',
    updatedAt: updatedAt || new Date().toISOString(),
  };
}

export async function getRepoName(repoPath: string): Promise<string> {
  const resolved = path.resolve(repoPath);
  const remoteRes = await safeExec('git', ['config', '--get', 'remote.origin.url'], {
    cwd: resolved,
    timeoutMs: 3000,
  });
  const remoteUrl = remoteRes.ok ? remoteRes.stdout.trim() || undefined : undefined;
  return (remoteUrl ? parseRepoNameFromRemote(remoteUrl) : undefined) ?? path.basename(resolved);
}

const MAX_LOCAL_BRANCHES = 15;
const LOCAL_BRANCH_CONCURRENCY = 6;
const UNTRACKED_MAX_BYTES = 512 * 1024;
const BINARY_CHECK_BYTES = 4096;
const UNTRACKED_CONCURRENCY = 8;

function stripGitQuotes(rawPath: string): string {
  let cleaned = rawPath.trim();
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1);
  }
  return cleaned.replace(/\\/g, '/').replace(/^\.\//, '');
}

function normalizePorcelainPath(rawPath: string): string {
  let cleaned = rawPath.trim();
  const arrowIdx = cleaned.lastIndexOf(' -> ');
  if (arrowIdx !== -1) {
    cleaned = cleaned.slice(arrowIdx + 4).trim();
  }
  return stripGitQuotes(cleaned);
}

export async function getWorkingTreeStatus(repoPath: string): Promise<WorkingTreeStatus> {
  try {
    const res = await safeExec(
      'git',
      ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'],
      { cwd: repoPath, timeoutMs: 8000 },
    );
    if (!res.ok || !res.stdout) {
      return {
        hasChanges: false,
        stagedFiles: 0,
        unstagedFiles: 0,
        untrackedFiles: 0,
        totalFiles: 0,
        sampleFiles: [],
      };
    }

    let stagedFiles = 0;
    let unstagedFiles = 0;
    let untrackedFiles = 0;
    const seenFiles = new Set<string>();

    for (const line of res.stdout.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const x = line[0];
      const y = line[1];
      if (x === '!' && y === '!') continue;

      const filePath = normalizePorcelainPath(line.slice(3));
      if (!filePath) continue;

      if (x === '?' && y === '?') {
        untrackedFiles++;
      } else {
        if (x !== ' ' && x !== '?') stagedFiles++;
        if (y !== ' ' && y !== '?') unstagedFiles++;
      }
      seenFiles.add(filePath);
    }

    const totalFiles = seenFiles.size;
    return {
      hasChanges: totalFiles > 0,
      stagedFiles,
      unstagedFiles,
      untrackedFiles,
      totalFiles,
      sampleFiles: Array.from(seenFiles).slice(0, 8),
    };
  } catch {
    return {
      hasChanges: false,
      stagedFiles: 0,
      unstagedFiles: 0,
      untrackedFiles: 0,
      totalFiles: 0,
      sampleFiles: [],
    };
  }
}

export async function getRepoInfo(repoPath: string): Promise<{
  repoName: string;
  currentBranch: string;
  prs: PrSummary[];
  branches: string[];
  remoteUrl?: string;
  workingTree: WorkingTreeStatus;
}> {
  const workingTreePromise = getWorkingTreeStatus(repoPath);

  const [branchRes, remoteRes, allBranchesRes] = await Promise.all([
    safeExec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoPath }),
    safeExec('git', ['config', '--get', 'remote.origin.url'], { cwd: repoPath }),
    safeExec(
      'git',
      ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads'],
      { cwd: repoPath },
    ),
  ]);

  const currentBranch = branchRes.ok ? branchRes.stdout.trim() || 'HEAD' : 'HEAD';
  const remoteUrl = remoteRes.ok ? remoteRes.stdout.trim() || undefined : undefined;
  const branches = allBranchesRes.ok
    ? allBranchesRes.stdout
        .split(/\r?\n/)
        .map((b) => b.trim())
        .filter(Boolean)
    : currentBranch && currentBranch !== 'HEAD'
      ? [currentBranch]
      : [];

  const repoName =
    (remoteUrl ? parseRepoNameFromRemote(remoteUrl) : undefined) ??
    path.basename(path.resolve(repoPath));

  const prs: PrSummary[] = [];
  const ghHeadBranches = new Set<string>();

  // Fetch GitHub PRs gracefully if gh is available and remote is configured
  const ghRes = await safeExec(
    'gh',
    [
      'pr',
      'list',
      '--json',
      'number,title,author,baseRefName,headRefName,url,state,additions,deletions,changedFiles,updatedAt,labels',
      '--limit',
      '30',
    ],
    { cwd: repoPath, timeoutMs: 12_000 },
  );

  if (ghRes.ok && ghRes.stdout.trim()) {
    try {
      const parsed = JSON.parse(ghRes.stdout) as GhPrRaw[];
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const summary = mapGhPrToSummary(item);
          prs.push(summary);
          ghHeadBranches.add(summary.headRef);
        }
      }
    } catch {
      // Ignore malformed JSON gracefully
    }
  }

  // Also include up to 15 most recently committed local non-default branches as PrSummary items
  const defaultBranch = await detectDefaultBaseBranch(repoPath, branches);
  const protectedDefaults = new Set([defaultBranch, 'main', 'master', 'HEAD']);

  const localFeatureBranches = branches
    .filter((b) => !protectedDefaults.has(b) && !ghHeadBranches.has(b))
    .slice(0, MAX_LOCAL_BRANCHES);

  if (localFeatureBranches.length > 0) {
    const localPrs = new Array<PrSummary>(localFeatureBranches.length);
    let cursor = 0;
    const workerCount = Math.min(LOCAL_BRANCH_CONCURRENCY, localFeatureBranches.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < localFeatureBranches.length) {
          const idx = cursor++;
          const branch = localFeatureBranches[idx];
          const [statRes, meta] = await Promise.all([
            safeExec('git', ['diff', '--shortstat', `${defaultBranch}...${branch}`], {
              cwd: repoPath,
            }),
            getCommitMeta(repoPath, branch),
          ]);
          const stats = statRes.ok
            ? parseShortStat(statRes.stdout)
            : { changedFiles: 0, additions: 0, deletions: 0 };

          localPrs[idx] = {
            id: `local-${branch}`,
            source: 'local-branch',
            title: meta.title || branch,
            author: meta.author,
            baseRef: defaultBranch,
            headRef: branch,
            state: 'LOCAL',
            additions: stats.additions,
            deletions: stats.deletions,
            changedFiles: stats.changedFiles,
            updatedAt: meta.updatedAt,
            labels: ['local-branch'],
          };
        }
      }),
    );
    prs.push(...localPrs);
  }

  const workingTree = await workingTreePromise;

  return {
    repoName,
    currentBranch,
    prs,
    branches,
    remoteUrl,
    workingTree,
  };
}

function countDiffStatsFromRaw(rawDiff: string): {
  additions: number;
  deletions: number;
  changedFiles: number;
} {
  let additions = 0;
  let deletions = 0;
  let changedFiles = 0;

  for (const line of rawDiff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      changedFiles++;
    } else if (line.startsWith('+') && !line.startsWith('+++ ')) {
      additions++;
    } else if (line.startsWith('-') && !line.startsWith('--- ')) {
      deletions++;
    }
  }
  return { additions, deletions, changedFiles };
}

export async function fetchPrDiff(
  repoPath: string,
  opts: { prNumber?: number; baseRef?: string; headRef?: string },
): Promise<{ pr: PrSummary; rawDiff: string }> {
  if (typeof opts.prNumber === 'number') {
    const [viewRes, diffRes] = await Promise.all([
      safeExec(
        'gh',
        [
          'pr',
          'view',
          String(opts.prNumber),
          '--json',
          'number,title,author,baseRefName,headRefName,url,state,additions,deletions,changedFiles,updatedAt,labels',
        ],
        { cwd: repoPath, timeoutMs: 15_000 },
      ),
      safeExec('gh', ['pr', 'diff', String(opts.prNumber)], {
        cwd: repoPath,
        timeoutMs: 30_000,
        maxBuffer: DIFF_MAX_BUFFER,
      }),
    ]);

    if (!diffRes.ok) {
      throw new Error(
        `Failed to fetch diff for PR #${opts.prNumber}: ${diffRes.stderr.trim() || 'gh pr diff failed'}`,
      );
    }

    let pr: PrSummary;
    if (viewRes.ok && viewRes.stdout.trim()) {
      const parsed = JSON.parse(viewRes.stdout) as GhPrRaw;
      pr = mapGhPrToSummary(parsed);
    } else {
      const stats = countDiffStatsFromRaw(diffRes.stdout);
      pr = {
        id: `pr-${opts.prNumber}`,
        source: 'github-pr',
        number: opts.prNumber,
        title: `PR #${opts.prNumber}`,
        author: 'unknown',
        baseRef: opts.baseRef ?? 'main',
        headRef: opts.headRef ?? `pr-${opts.prNumber}`,
        state: 'OPEN',
        additions: stats.additions,
        deletions: stats.deletions,
        changedFiles: stats.changedFiles,
        updatedAt: new Date().toISOString(),
      };
    }

    return { pr, rawDiff: diffRes.stdout };
  }

  // Local git diff mode
  const [branchRes, allBranchesRes] = await Promise.all([
    safeExec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoPath }),
    safeExec('git', ['branch', '--format=%(refname:short)'], { cwd: repoPath }),
  ]);

  const currentBranch = branchRes.ok ? branchRes.stdout.trim() || 'HEAD' : 'HEAD';
  const branches = allBranchesRes.ok
    ? allBranchesRes.stdout
        .split(/\r?\n/)
        .map((b) => b.trim())
        .filter(Boolean)
    : [];
  const defaultBranch = await detectDefaultBaseBranch(repoPath, branches);

  const headRef = opts.headRef?.trim() || currentBranch || 'HEAD';
  let baseRef = opts.baseRef?.trim();
  let useCommitRange = false;

  if (!baseRef) {
    if (
      headRef === defaultBranch ||
      (headRef === 'HEAD' && (currentBranch === 'main' || currentBranch === 'master'))
    ) {
      // On main/master: diff HEAD~1..HEAD if HEAD~1 exists
      const prevCheck = await safeExec('git', ['rev-parse', '--verify', 'HEAD~1'], {
        cwd: repoPath,
      });
      if (prevCheck.ok) {
        baseRef = 'HEAD~1';
        useCommitRange = true;
      } else {
        // Initial commit: diff against git's empty tree
        baseRef = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
        useCommitRange = true;
      }
    } else {
      baseRef = defaultBranch;
    }
  }

  // Try three-dot merge-base diff first for branches, fall back to two-dot diff
  let diffRes = useCommitRange
    ? await safeExec('git', ['diff', `${baseRef}..${headRef}`], {
        cwd: repoPath,
        timeoutMs: 30_000,
        maxBuffer: DIFF_MAX_BUFFER,
      })
    : await safeExec('git', ['diff', `${baseRef}...${headRef}`], {
        cwd: repoPath,
        timeoutMs: 30_000,
        maxBuffer: DIFF_MAX_BUFFER,
      });

  if (!diffRes.ok) {
    diffRes = await safeExec('git', ['diff', baseRef, headRef], {
      cwd: repoPath,
      timeoutMs: 30_000,
      maxBuffer: DIFF_MAX_BUFFER,
    });
  }

  if (!diffRes.ok) {
    throw new Error(
      `Failed to compute git diff (${baseRef}..${headRef}): ${diffRes.stderr.trim() || 'git diff failed'}`,
    );
  }

  const rawDiff = diffRes.stdout;
  const stats = countDiffStatsFromRaw(rawDiff);
  const meta = await getCommitMeta(repoPath, headRef);
  const isLocalBranch = !useCommitRange && headRef !== 'HEAD' && branches.includes(headRef);

  const pr: PrSummary = {
    id: isLocalBranch ? `local-${headRef}` : `local-${baseRef}..${headRef}`,
    source: isLocalBranch ? 'local-branch' : 'local-commit-range',
    title: meta.title || `${baseRef}..${headRef}`,
    author: meta.author,
    baseRef,
    headRef,
    state: 'LOCAL',
    additions: stats.additions,
    deletions: stats.deletions,
    changedFiles: stats.changedFiles,
    updatedAt: meta.updatedAt,
    labels: [isLocalBranch ? 'local-branch' : 'commit-range'],
  };

  return { pr, rawDiff };
}

function isExcludedUntrackedPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return (
    normalized.startsWith('node_modules/') ||
    normalized.includes('/node_modules/') ||
    normalized.startsWith('dist/') ||
    normalized.includes('/dist/') ||
    normalized.startsWith('.angular/') ||
    normalized.includes('/.angular/')
  );
}

function isBinaryBuffer(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, BINARY_CHECK_BYTES);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function buildSyntheticNewFileDiff(relPath: string, content: string): string {
  const normalizedPath = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const header = [
    `diff --git a/${normalizedPath} b/${normalizedPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${normalizedPath}`,
  ];

  if (content.length === 0) {
    return `${header.join('\n')}\n`;
  }

  const normalizedContent = content.replace(/\r\n/g, '\n');
  const lines = normalizedContent.endsWith('\n')
    ? normalizedContent.slice(0, -1).split('\n')
    : normalizedContent.split('\n');

  const bodyLines = lines.map((line) => `+${line}`);
  return `${[...header, `@@ -0,0 +1,${lines.length} @@`, ...bodyLines].join('\n')}\n`;
}

async function synthesizeUntrackedDiffs(repoPath: string): Promise<string> {
  const lsRes = await safeExec(
    'git',
    ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard'],
    { cwd: repoPath, timeoutMs: 10_000, maxBuffer: DIFF_MAX_BUFFER },
  );
  if (!lsRes.ok || !lsRes.stdout.trim()) return '';

  const relPaths = lsRes.stdout
    .split(/\r?\n/)
    .map((line) => stripGitQuotes(line))
    .filter((rel) => rel.length > 0 && !isExcludedUntrackedPath(rel));

  if (relPaths.length === 0) return '';

  const resolvedRoot = path.resolve(repoPath);
  const blocks = new Array<string | null>(relPaths.length).fill(null);
  let cursor = 0;
  const workerCount = Math.min(UNTRACKED_CONCURRENCY, relPaths.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < relPaths.length) {
        const idx = cursor++;
        const rel = relPaths[idx];
        const absPath = path.resolve(resolvedRoot, rel);
        if (absPath !== resolvedRoot && !absPath.startsWith(`${resolvedRoot}${path.sep}`)) {
          continue;
        }
        try {
          const stat = await fs.stat(absPath);
          if (!stat.isFile() || stat.size > UNTRACKED_MAX_BYTES) continue;
          const buf = await fs.readFile(absPath);
          if (buf.length > UNTRACKED_MAX_BYTES || isBinaryBuffer(buf)) continue;
          blocks[idx] = buildSyntheticNewFileDiff(rel, buf.toString('utf8'));
        } catch {
          // Skip unreadable or vanished files gracefully
        }
      }
    }),
  );

  return blocks.filter((b): b is string => b !== null).join('');
}

function joinDiffChunks(chunks: string[]): string {
  return chunks
    .filter((c) => c.length > 0)
    .map((c) => (c.endsWith('\n') ? c : `${c}\n`))
    .join('');
}

export async function fetchWorkingTreeDiff(
  repoPath: string,
  mode: WorkingTreeMode = 'all',
): Promise<{ pr: PrSummary; diffText: string }> {
  const [branchRes, authorRes] = await Promise.all([
    safeExec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoPath }),
    safeExec('git', ['config', 'user.name'], { cwd: repoPath }),
  ]);

  let currentBranch = branchRes.ok ? branchRes.stdout.trim() : '';
  if (!currentBranch) {
    const symRes = await safeExec('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: repoPath });
    currentBranch = symRes.ok && symRes.stdout.trim() ? symRes.stdout.trim() : 'HEAD';
  }
  const author = authorRes.ok && authorRes.stdout.trim() ? authorRes.stdout.trim() : 'local';

  let diffText = '';
  const diffExecOpts = {
    cwd: repoPath,
    timeoutMs: 30_000,
    maxBuffer: DIFF_MAX_BUFFER,
  };

  if (mode === 'staged') {
    const stagedRes = await safeExec(
      'git',
      ['-c', 'core.quotepath=false', 'diff', '--cached', '--unified=3', '--no-color'],
      diffExecOpts,
    );
    diffText = stagedRes.ok ? stagedRes.stdout : '';
  } else if (mode === 'unstaged') {
    const [unstagedRes, untrackedDiff] = await Promise.all([
      safeExec(
        'git',
        ['-c', 'core.quotepath=false', 'diff', '--unified=3', '--no-color'],
        diffExecOpts,
      ),
      synthesizeUntrackedDiffs(repoPath),
    ]);
    diffText = joinDiffChunks([unstagedRes.ok ? unstagedRes.stdout : '', untrackedDiff]);
  } else {
    const [headDiffRes, untrackedDiff] = await Promise.all([
      safeExec(
        'git',
        ['-c', 'core.quotepath=false', 'diff', 'HEAD', '--unified=3', '--no-color'],
        diffExecOpts,
      ),
      synthesizeUntrackedDiffs(repoPath),
    ]);

    if (headDiffRes.ok) {
      diffText = joinDiffChunks([headDiffRes.stdout, untrackedDiff]);
    } else {
      const [cachedRes, unstagedRes] = await Promise.all([
        safeExec(
          'git',
          ['-c', 'core.quotepath=false', 'diff', '--cached', '--unified=3', '--no-color'],
          diffExecOpts,
        ),
        safeExec(
          'git',
          ['-c', 'core.quotepath=false', 'diff', '--unified=3', '--no-color'],
          diffExecOpts,
        ),
      ]);
      diffText = joinDiffChunks([
        cachedRes.ok ? cachedRes.stdout : '',
        unstagedRes.ok ? unstagedRes.stdout : '',
        untrackedDiff,
      ]);
    }
  }

  const stats = countDiffStatsFromRaw(diffText);
  const title =
    mode === 'staged'
      ? 'Thay đổi đã stage (Staged Diff)'
      : mode === 'unstaged'
        ? 'Thay đổi chưa stage (Unstaged Diff)'
        : 'Thay đổi chưa commit (Working Tree)';

  const pr: PrSummary = {
    id: `working-tree-${mode}`,
    source: 'working-tree',
    title,
    author,
    baseRef: 'HEAD',
    headRef: `${currentBranch} (working tree)`,
    state: 'LOCAL',
    additions: stats.additions,
    deletions: stats.deletions,
    changedFiles: stats.changedFiles,
    updatedAt: new Date().toISOString(),
    labels: ['working-tree', mode],
  };

  return { pr, diffText };
}

async function resolveOwnerRepo(repoPath: string): Promise<string> {
  const ghView = await safeExec(
    'gh',
    ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'],
    { cwd: repoPath, timeoutMs: 8000 },
  );
  if (ghView.ok && ghView.stdout.trim().includes('/')) {
    return ghView.stdout.trim();
  }
  const remoteRes = await safeExec('git', ['config', '--get', 'remote.origin.url'], {
    cwd: repoPath,
  });
  const parsed = remoteRes.ok ? parseRepoNameFromRemote(remoteRes.stdout) : undefined;
  if (parsed) return parsed;
  throw new Error('Could not determine GitHub owner/repo from git remote or gh CLI.');
}

function runGhApiWithStdin(
  repoPath: string,
  endpoint: string,
  payloadJson: string,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn('gh', ['api', endpoint, '--method', 'POST', '--input', '-'], {
      cwd: repoPath,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      resolve({ stdout, stderr: err.message, ok: false });
    });
    child.on('close', (code) => {
      resolve({ stdout, stderr, ok: code === 0 });
    });

    child.stdin.write(payloadJson);
    child.stdin.end();
  });
}

export async function getHeadCommitSha(
  repoPath: string,
  ref?: string,
): Promise<string | undefined> {
  const targetRef = ref?.trim() || 'HEAD';
  const res = await safeExec('git', ['rev-parse', targetRef], {
    cwd: repoPath,
    timeoutMs: 5000,
  });
  if (!res.ok) return undefined;
  const sha = res.stdout.trim();
  return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : undefined;
}

export async function getChangedFilesBetween(
  repoPath: string,
  fromSha: string,
  toSha: string,
): Promise<string[]> {
  if (!fromSha?.trim() || !toSha?.trim() || fromSha.trim() === toSha.trim()) {
    return [];
  }
  const res = await safeExec(
    'git',
    ['-c', 'core.quotepath=false', 'diff', '--name-only', `${fromSha.trim()}..${toSha.trim()}`],
    {
      cwd: repoPath,
      timeoutMs: 10_000,
    },
  );
  if (!res.ok || !res.stdout.trim()) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter(Boolean);
}

interface GhGraphqlReviewCommentNode {
  databaseId?: number | string | null;
  author?: { login?: string | null } | null;
  body?: string | null;
  createdAt?: string | null;
  url?: string | null;
}

interface GhGraphqlReviewThreadNode {
  id?: string | null;
  isResolved?: boolean | null;
  isOutdated?: boolean | null;
  path?: string | null;
  line?: number | null;
  originalLine?: number | null;
  comments?: {
    nodes?: Array<GhGraphqlReviewCommentNode | null> | null;
  } | null;
}

interface GhGraphqlThreadsResponse {
  data?: {
    repository?: {
      pullRequest?: {
        reviewThreads?: {
          nodes?: Array<GhGraphqlReviewThreadNode | null> | null;
        } | null;
      } | null;
    } | null;
  } | null;
}

interface GhRestPrComment {
  id: number | string;
  in_reply_to_id?: number | string | null;
  path?: string | null;
  line?: number | null;
  original_line?: number | null;
  user?: { login?: string | null } | null;
  body?: string | null;
  created_at?: string | null;
  html_url?: string | null;
  position?: number | null;
}

const PR_REVIEW_THREADS_GRAPHQL = `
query($owner: String!, $name: String!, $pr: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      reviewThreads(first: 100) {
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          comments(first: 20) {
            nodes {
              databaseId
              author { login }
              body
              createdAt
              url
            }
          }
        }
      }
    }
  }
}
`.trim();

export async function fetchGitHubPrComments(
  repoPath: string,
  prNumber: number,
): Promise<GitHubReviewComment[]> {
  if (!Number.isFinite(prNumber) || prNumber <= 0) return [];

  let ownerRepo: string;
  try {
    ownerRepo = await resolveOwnerRepo(repoPath);
  } catch {
    return [];
  }

  const slashIdx = ownerRepo.indexOf('/');
  if (slashIdx <= 0) return [];
  const owner = ownerRepo.slice(0, slashIdx);
  const name = ownerRepo.slice(slashIdx + 1);

  // Primary: GraphQL reviewThreads (preserves isResolved, isOutdated, threadId & nested replies)
  const gqlRes = await safeExec(
    'gh',
    [
      'api',
      'graphql',
      '-f',
      `query=${PR_REVIEW_THREADS_GRAPHQL}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `pr=${prNumber}`,
    ],
    { cwd: repoPath, timeoutMs: 12_000 },
  );

  if (gqlRes.ok && gqlRes.stdout.trim()) {
    try {
      const parsed = JSON.parse(gqlRes.stdout) as GhGraphqlThreadsResponse;
      const threadNodes = parsed?.data?.repository?.pullRequest?.reviewThreads?.nodes;
      if (Array.isArray(threadNodes)) {
        const mapped: GitHubReviewComment[] = [];
        for (const thread of threadNodes) {
          if (!thread) continue;
          const comments = (thread.comments?.nodes ?? []).filter(
            (c): c is GhGraphqlReviewCommentNode => Boolean(c),
          );
          if (comments.length === 0) continue;

          const root = comments[0];
          const filePath = (thread.path ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
          if (!filePath) continue;

          const lineRaw = thread.line ?? thread.originalLine ?? 1;
          const line = Number.isFinite(lineRaw) && Number(lineRaw) >= 1 ? Number(lineRaw) : 1;

          const replies = comments.slice(1).map((c) => ({
            author: c.author?.login ?? 'unknown',
            body: c.body ?? '',
            createdAt: c.createdAt ?? new Date().toISOString(),
          }));

          mapped.push({
            id: String(root.databaseId ?? thread.id ?? `${filePath}:${line}`),
            ...(thread.id ? { threadId: thread.id } : {}),
            filePath,
            line,
            author: root.author?.login ?? 'unknown',
            body: root.body ?? '',
            createdAt: root.createdAt ?? new Date().toISOString(),
            isResolved: Boolean(thread.isResolved),
            isOutdated: Boolean(thread.isOutdated),
            ...(root.url ? { url: root.url } : {}),
            ...(replies.length > 0 ? { replies } : {}),
          });
        }
        return mapped;
      }
    } catch {
      // Fall through to REST fallback
    }
  }

  // Fallback: REST pulls/{prNumber}/comments
  const restRes = await safeExec(
    'gh',
    ['api', `repos/${ownerRepo}/pulls/${prNumber}/comments?per_page=100`],
    { cwd: repoPath, timeoutMs: 12_000 },
  );

  if (!restRes.ok || !restRes.stdout.trim()) {
    return [];
  }

  try {
    const rawComments = JSON.parse(restRes.stdout) as GhRestPrComment[];
    if (!Array.isArray(rawComments)) return [];

    const roots = new Map<string, GitHubReviewComment>();
    const pendingReplies: GhRestPrComment[] = [];

    for (const c of rawComments) {
      if (c.in_reply_to_id) {
        pendingReplies.push(c);
        continue;
      }
      const filePath = (c.path ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
      if (!filePath) continue;
      const lineRaw = c.line ?? c.original_line ?? 1;
      const line = Number.isFinite(lineRaw) && Number(lineRaw) >= 1 ? Number(lineRaw) : 1;
      const id = String(c.id);
      roots.set(id, {
        id,
        filePath,
        line,
        author: c.user?.login ?? 'unknown',
        body: c.body ?? '',
        createdAt: c.created_at ?? new Date().toISOString(),
        isResolved: false,
        isOutdated: c.position === null,
        ...(c.html_url ? { url: c.html_url } : {}),
      });
    }

    for (const reply of pendingReplies) {
      const parent = roots.get(String(reply.in_reply_to_id));
      if (!parent) continue;
      if (!parent.replies) parent.replies = [];
      parent.replies.push({
        author: reply.user?.login ?? 'unknown',
        body: reply.body ?? '',
        createdAt: reply.created_at ?? new Date().toISOString(),
      });
    }

    return Array.from(roots.values());
  } catch {
    return [];
  }
}

function normalizeHeadlineWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3);
}

export function isDuplicateGitHubComment(
  finding: Finding,
  existingComments: GitHubReviewComment[],
): boolean {
  if (!existingComments || existingComments.length === 0) return false;
  const normFile = finding.filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const headlineWords = normalizeHeadlineWords(finding.title || '');
  const ruleIdLower = (finding.ruleId || '').trim().toLowerCase();

  for (const comment of existingComments) {
    if (comment.isResolved) continue;
    const commentPath = comment.filePath.replace(/\\/g, '/').replace(/^\.\//, '');
    if (commentPath !== normFile) continue;
    if (Math.abs(comment.line - finding.line) > 2) continue;

    const bodyLower = (comment.body || '').toLowerCase();
    if (ruleIdLower.length > 0 && bodyLower.includes(ruleIdLower)) {
      return true;
    }

    if (headlineWords.length > 0) {
      const commentWordSet = new Set(normalizeHeadlineWords(comment.body || ''));
      let overlap = 0;
      for (const word of headlineWords) {
        if (commentWordSet.has(word)) overlap++;
      }
      if (overlap / headlineWords.length >= 0.5) {
        return true;
      }
    }
  }

  return false;
}

interface GitHubReviewCommentPayload {
  path: string;
  line: number;
  side: 'RIGHT' | 'LEFT';
  body: string;
  start_line?: number;
  start_side?: 'RIGHT' | 'LEFT';
}

export function formatFindingForGitHubComment(finding: Finding): GitHubReviewCommentPayload {
  const text = finding.editedMessage?.trim() || finding.message;
  const suggestionBlock = finding.suggestion ? `\n\n**Suggestion:**\n${finding.suggestion}` : '';
  const ghSuggestionBlock = finding.githubSuggestion
    ? `\n\n\`\`\`suggestion\n${finding.githubSuggestion.replacement}\n\`\`\``
    : '';

  const line = finding.githubSuggestion?.endLine ?? finding.line;
  const payload: GitHubReviewCommentPayload = {
    path: finding.filePath,
    line,
    side: finding.side,
    body: `**[${finding.severity.toUpperCase()}] ${finding.title}** (\`${finding.ruleId}\`)\n\n${text}${suggestionBlock}${ghSuggestionBlock}`,
  };

  if (
    finding.githubSuggestion?.startLine &&
    finding.githubSuggestion.startLine < line
  ) {
    payload.start_line = finding.githubSuggestion.startLine;
    payload.start_side = finding.side;
  }

  return payload;
}

export async function publishGitHubReview(
  repoPath: string,
  prNumber: number,
  req: {
    mode: 'pending-draft' | 'comment' | 'request-changes';
    summaryBody: string;
    comments?: GitHubReviewCommentPayload[];
  },
  findings?: Finding[],
  existingComments?: GitHubReviewComment[],
): Promise<GitHubPublishResult> {
  let commentsToPost: GitHubReviewCommentPayload[] = [];
  let skippedDuplicates = 0;

  if (Array.isArray(findings)) {
    const existing = existingComments ?? [];
    for (const finding of findings) {
      if (isDuplicateGitHubComment(finding, existing)) {
        skippedDuplicates++;
        continue;
      }
      commentsToPost.push(formatFindingForGitHubComment(finding));
    }
  } else if (Array.isArray(req.comments)) {
    commentsToPost = req.comments.map((c) => ({
      path: c.path,
      line: c.line,
      side: c.side,
      body: c.body,
      ...(c.start_line !== undefined ? { start_line: c.start_line } : {}),
      ...(c.start_side !== undefined ? { start_side: c.start_side } : {}),
    }));
  }

  try {
    const ownerRepo = await resolveOwnerRepo(repoPath);
    const endpoint = `repos/${ownerRepo}/pulls/${prNumber}/reviews`;

    const payload: Record<string, unknown> = {
      body: req.summaryBody,
      comments: commentsToPost,
    };

    // GitHub creates a PENDING draft review when `event` is omitted!
    if (req.mode === 'comment') {
      payload.event = 'COMMENT';
    } else if (req.mode === 'request-changes') {
      payload.event = 'REQUEST_CHANGES';
    }

    const res = await runGhApiWithStdin(repoPath, endpoint, JSON.stringify(payload));
    if (!res.ok) {
      return {
        success: false,
        postedComments: 0,
        skippedComments: skippedDuplicates + commentsToPost.length,
        error: res.stderr.trim() || res.stdout.trim() || 'GitHub API review submission failed',
      };
    }

    let reviewUrl: string | undefined;
    try {
      const parsed = JSON.parse(res.stdout) as { html_url?: string };
      reviewUrl = parsed.html_url;
    } catch {
      reviewUrl = `https://github.com/${ownerRepo}/pull/${prNumber}`;
    }

    return {
      success: true,
      reviewUrl,
      postedComments: commentsToPost.length,
      skippedComments: skippedDuplicates,
    };
  } catch (err: unknown) {
    return {
      success: false,
      postedComments: 0,
      skippedComments: skippedDuplicates + commentsToPost.length,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
