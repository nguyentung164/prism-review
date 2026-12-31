import { execFile as execFileCb, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildGhAuthEnv, resolveGhRepoAuth, runWithGhRepoAuth } from './gh-auth.js';
import type {
  CliToolStatus,
  DeleteLocalBranchResponse,
  EnvironmentStatus,
  Finding,
  GitHubDeletePendingReviewResult,
  GitHubPendingReviewStatus,
  GitHubPublishMode,
  GitHubPublishResult,
  GitHubReviewComment,
  LocalBranchRemoteState,
  LocalBranchSafetyStatus,
  ParsedFileDiff,
  PrSummary,
  ReviewCompletionTarget,
  ReviewRun,
  WorkingTreeMode,
  WorkingTreeStatus,
} from '@prism/shared';

const execFile = promisify(execFileCb);

const DEFAULT_TIMEOUT_MS = 10_000;
const GH_API_PUBLISH_TIMEOUT_MS = 30_000;
const DIFF_MAX_BUFFER = 50 * 1024 * 1024; // 50 MB for huge PR diffs
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function assertSafeGitRef(rawRef: string, label = 'git ref'): string {
  const trimmed = rawRef.trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    trimmed.startsWith(':') ||
    /[\s\x00-\x1f\x7f]/.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.includes('@{')
  ) {
    throw new Error(`Invalid ${label}: "${rawRef}"`);
  }
  return trimmed;
}

function normalizePosixRelPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

interface ExecResult {
  stdout: string;
  stderr: string;
  ok: boolean;
  code?: string | number;
  killed?: boolean;
  signal?: string | null;
}

function isMaxBufferError(res: ExecResult): boolean {
  return res.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /maxBuffer/i.test(res.stderr);
}

function isTimeoutError(res: ExecResult): boolean {
  return Boolean(res.killed) && !isMaxBufferError(res);
}

const LARGE_DIFF_BLOAT_EXCLUDES = [
  ':(exclude,glob)docs/**',
  ':(exclude,glob)**/docs/**',
  ':(exclude,glob)*.md',
  ':(exclude,glob)**/*.md',
  ':(exclude,glob)*.mdx',
  ':(exclude,glob)**/*.mdx',
  ':(exclude,glob)*.lock',
  ':(exclude,glob)**/*.lock',
  ':(exclude,glob)package-lock.json',
  ':(exclude,glob)**/package-lock.json',
  ':(exclude,glob)pnpm-lock.yaml',
  ':(exclude,glob)**/pnpm-lock.yaml',
  ':(exclude,glob)yarn.lock',
  ':(exclude,glob)**/yarn.lock',
  ':(exclude,glob)*.min.js',
  ':(exclude,glob)**/*.min.js',
  ':(exclude,glob)*.min.css',
  ':(exclude,glob)**/*.min.css',
  ':(exclude,glob)*.map',
  ':(exclude,glob)**/*.map',
  ':(exclude,glob)*.snap',
  ':(exclude,glob)**/*.snap',
  ':(exclude,glob)*.svg',
  ':(exclude,glob)**/*.svg',
  ':(exclude,glob)dist/**',
  ':(exclude,glob)**/dist/**',
  ':(exclude,glob)build/**',
  ':(exclude,glob)**/build/**',
];

async function safeExec(
  cmd: string,
  args: string[],
  opts: {
    cwd?: string;
    timeoutMs?: number;
    maxBuffer?: number;
    shell?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ExecResult> {
  const effectiveArgs =
    cmd === 'git' && args[0] !== '--version' && !args.includes('core.longpaths=true')
      ? ['-c', 'core.longpaths=true', ...args]
      : args;
  try {
    const { stdout, stderr } = await execFile(cmd, effectiveArgs, {
      cwd: opts.cwd,
      timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBuffer: opts.maxBuffer ?? 10 * 1024 * 1024,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      windowsHide: true,
      ...(opts.shell ? { shell: true } : {}),
    });
    return { stdout: stdout ?? '', stderr: stderr ?? '', ok: true };
  } catch (err: unknown) {
    const e = err as {
      stdout?: string;
      stderr?: string;
      code?: string | number;
      killed?: boolean;
      signal?: string | null;
      message?: string;
    };
    const stderrStr = typeof e?.stderr === 'string' ? e.stderr : '';
    const fallbackMsg =
      !stderrStr.trim() && typeof e?.message === 'string' && e.message.trim()
        ? e.message.trim()
        : '';
    return {
      stdout: typeof e?.stdout === 'string' ? e.stdout : '',
      stderr: stderrStr || fallbackMsg,
      ok: false,
      code: e?.code,
      killed: Boolean(e?.killed),
      signal: e?.signal ?? null,
    };
  }
}

async function execGhForRepo(
  githubSlug: string | undefined,
  args: string[],
  opts: {
    cwd?: string;
    timeoutMs?: number;
    maxBuffer?: number;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ExecResult> {
  const { result } = await runWithGhRepoAuth({
    githubSlug,
    runner: (authEnv) =>
      safeExec('gh', args, {
        ...opts,
        env: authEnv ? { ...(opts.env ?? {}), ...authEnv } : opts.env,
      }),
  });
  return result;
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
  const needsWinShell =
    process.platform === 'win32' &&
    Boolean(
      (binPath && /\.(cmd|bat)$/i.test(binPath)) ||
        cmd === 'claude' ||
        cmd === 'codex'
    );
  let ver = await safeExec(cmd, versionArgs, {
    timeoutMs: 5000,
    shell: needsWinShell,
  });
  if (!ver.ok && process.platform === 'win32' && !needsWinShell && binPath) {
    ver = await safeExec(cmd, versionArgs, { timeoutMs: 5000, shell: true });
  }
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
  const [ghBase, claude, codex] = await Promise.all([
    detectCliTool('gh'),
    detectCliTool('claude'),
    detectCliTool('codex'),
  ]);
  const ollama: CliToolStatus = { installed: false };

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
  body?: string;
  author?: { login?: string; name?: string };
  baseRefName: string;
  headRefName: string;
  headRefOid?: string;
  baseRefOid?: string;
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

function isLocalRemotePath(trimmed: string): boolean {
  return (
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('~/') ||
    trimmed.startsWith('~\\') ||
    trimmed.startsWith('\\\\') ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    /^file:\/\//i.test(trimmed)
  );
}

function getConfiguredGitHubHosts(): Set<string> {
  const hosts = new Set<string>(['github.com', 'www.github.com', 'ssh.github.com']);
  for (const envHost of [process.env.GH_HOST, process.env.GITHUB_HOST]) {
    const clean = envHost
      ?.trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '')
      .replace(/:\d+$/, '');
    if (clean) hosts.add(clean);
  }
  return hosts;
}

function isAllowedGitHubHost(hostname: string, allowSshAlias: boolean): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  const allowed = getConfiguredGitHubHosts();
  if (allowed.has(host)) return true;
  if (host.endsWith('.ghe.com') && host.length > '.ghe.com'.length) return true;
  if (allowSshAlias && !host.includes('.') && /^github[-_][a-z0-9_-]+$/i.test(host)) {
    return true;
  }
  return false;
}

function extractStrictOwnerRepo(rawRepoPath: string): string | undefined {
  const cleaned = rawRepoPath
    .trim()
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length !== 2) return undefined;
  const [owner, repo] = parts;
  if (
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..' ||
    !/^[A-Za-z0-9._-]+$/.test(owner) ||
    !/^[A-Za-z0-9._-]+$/.test(repo)
  ) {
    return undefined;
  }
  return `${owner}/${repo}`;
}

export function parseGitHubSlugFromRemote(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim().replace(/\/+$/, '');
  if (!trimmed || isLocalRemotePath(trimmed)) return undefined;

  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.protocol !== 'https:' &&
        parsed.protocol !== 'http:' &&
        parsed.protocol !== 'ssh:' &&
        parsed.protocol !== 'git:'
      ) {
        return undefined;
      }
      if (!isAllowedGitHubHost(parsed.hostname, parsed.protocol === 'ssh:')) {
        return undefined;
      }
      return extractStrictOwnerRepo(parsed.pathname);
    } catch {
      return undefined;
    }
  }

  // SCP-style SSH remote: [user@]host:owner/repo(.git)?
  const scpMatch = trimmed.match(/^(?:[^@/\s]+@)?([A-Za-z0-9._-]+):(.+)$/);
  if (!scpMatch) return undefined;
  const [, host, repoPathPart] = scpMatch;
  if (!isAllowedGitHubHost(host, true)) return undefined;
  return extractStrictOwnerRepo(repoPathPart);
}

function parseRepoNameFromRemote(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim().replace(/\/+$/, '');
  if (!trimmed || isLocalRemotePath(trimmed)) return undefined;
  const ghSlug = parseGitHubSlugFromRemote(trimmed);
  if (ghSlug) return ghSlug;
  // Non-GitHub remote URL display name (never treated as a GitHub slug)
  const sshMatch = trimmed.match(/[:/]([^/:@]+\/[^/:]+?)(?:\.git)?$/);
  if (sshMatch?.[1]) return sshMatch[1];
  return undefined;
}

async function findGitHubRemoteSlug(
  repoPath: string,
  originRemoteUrl?: string,
): Promise<string | undefined> {
  if (originRemoteUrl !== undefined) {
    const fromOrigin = parseGitHubSlugFromRemote(originRemoteUrl);
    if (fromOrigin) return fromOrigin;
  }
  const remotesRes = await safeExec('git', ['remote', '-v'], {
    cwd: repoPath,
    timeoutMs: 4_000,
  });
  if (!remotesRes.ok || !remotesRes.stdout.trim()) return undefined;
  for (const line of remotesRes.stdout.split(/\r?\n/)) {
    const match = line.match(/^\S+\s+(\S+)(?:\s+\((fetch|push)\))?$/);
    if (!match?.[1]) continue;
    const slug = parseGitHubSlugFromRemote(match[1]);
    if (slug) return slug;
  }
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
  let safeRef: string;
  try {
    safeRef = assertSafeGitRef(ref, 'commit ref');
  } catch {
    return {
      title: ref,
      author: 'local',
      updatedAt: new Date().toISOString(),
    };
  }
  const res = await safeExec('git', ['log', '-1', '--format=%s%x1f%an%x1f%aI', safeRef, '--'], {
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

/** The commit messages of a range, which is all a change without a pull request says about itself. */
export async function getChangeDescription(repoPath: string, baseRef: string, headRef: string): Promise<string | undefined> {
  const range = `${assertSafeGitRef(baseRef, 'baseRef')}..${assertSafeGitRef(headRef, 'headRef')}`;
  const res = await safeExec('git', ['log', '--no-merges', '-n', '20', '--format=%B', range, '--'], { cwd: repoPath });
  const text = res.ok ? res.stdout.replace(/^(?:Co-authored-by|Signed-off-by):.*$/gim, '').replace(/\n{3,}/g, '\n\n').trim() : '';
  return text ? text.slice(0, 4_000) : undefined;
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
      if (!filePath || isExcludedUntrackedPath(filePath)) continue;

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

export async function getRepoInfo(
  repoPath: string,
  opts?: { localOnly?: boolean },
): Promise<{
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

  // Fetch GitHub PRs ONLY when not localOnly and the repo has a valid GitHub remote
  // (never spam `gh pr list` on local watch updates or non-GitHub remotes)
  const githubRemoteSlug = opts?.localOnly
    ? null
    : await findGitHubRemoteSlug(repoPath, remoteUrl ?? '');
  if (githubRemoteSlug) {
    const ghRes = await execGhForRepo(
      githubRemoteSlug,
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
            safeExec(
              'git',
              [
                '-c',
                'diff.mnemonicPrefix=false',
                'diff',
                '--no-color',
                '--no-ext-diff',
                '--shortstat',
                `${defaultBranch}...${branch}`,
              ],
              { cwd: repoPath },
            ),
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

/**
 * Inspects whether a local Git branch's commits are safely backed up on remote
 * (live via `git ls-remote` with graceful fallback to local remote-tracking refs)
 * or already merged into the repository's default branch.
 */
export async function inspectLocalBranchSafety(
  repoPath: string,
  rawBranch: string,
): Promise<{ statusCode: number; result?: LocalBranchSafetyStatus; error?: string }> {
  let branch: string;
  try {
    branch = assertSafeGitRef(rawBranch, 'branch');
  } catch (err) {
    return {
      statusCode: 400,
      error: err instanceof Error ? err.message : 'Tên nhánh Git không hợp lệ.',
    };
  }

  const [localShaRes, branchesRes, currentRes, originUrlRes, upstreamRes] = await Promise.all([
    safeExec('git', ['rev-parse', '--verify', `refs/heads/${branch}`], { cwd: repoPath }),
    safeExec('git', ['branch', '--format=%(refname:short)'], { cwd: repoPath }),
    safeExec('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: repoPath }),
    safeExec('git', ['config', '--get', 'remote.origin.url'], { cwd: repoPath }),
    safeExec('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${branch}@{upstream}`], {
      cwd: repoPath,
    }),
  ]);

  if (!localShaRes.ok || !localShaRes.stdout.trim()) {
    return {
      statusCode: 404,
      error: `Nhánh local "${branch}" không tồn tại trong repo.`,
    };
  }

  const localSha = localShaRes.stdout.trim();
  const branches = branchesRes.ok
    ? branchesRes.stdout
        .split(/\r?\n/)
        .map((b) => b.trim())
        .filter(Boolean)
    : [];
  const defaultBranch = await detectDefaultBaseBranch(repoPath, branches);
  const currentBranch = currentRes.ok ? currentRes.stdout.trim() : '';
  const hasRemoteOrigin = originUrlRes.ok && originUrlRes.stdout.trim().length > 0;

  // Resolve configured upstream remote/branch if present; otherwise probe origin/<branch>
  const upstreamFull = upstreamRes.ok ? upstreamRes.stdout.trim() : '';
  let remoteName = hasRemoteOrigin ? 'origin' : '';
  let remoteBranch = branch;
  if (upstreamFull && upstreamFull.includes('/')) {
    const slashIdx = upstreamFull.indexOf('/');
    remoteName = upstreamFull.slice(0, slashIdx);
    remoteBranch = upstreamFull.slice(slashIdx + 1);
  }

  // Check whether branch is merged into local defaultBranch or origin/defaultBranch
  const [mergedLocalDefaultRes, mergedOriginDefaultRes, aheadDefaultRes] = await Promise.all([
    safeExec(
      'git',
      ['merge-base', '--is-ancestor', `refs/heads/${branch}`, `refs/heads/${defaultBranch}`],
      { cwd: repoPath },
    ),
    remoteName
      ? safeExec(
          'git',
          [
            'merge-base',
            '--is-ancestor',
            `refs/heads/${branch}`,
            `refs/remotes/${remoteName}/${defaultBranch}`,
          ],
          { cwd: repoPath },
        )
      : Promise.resolve({ ok: false, stdout: '', stderr: '' }),
    safeExec('git', ['rev-list', '--count', `${defaultBranch}..refs/heads/${branch}`], {
      cwd: repoPath,
    }),
  ]);

  const mergedIntoDefault = mergedLocalDefaultRes.ok || mergedOriginDefaultRes.ok;
  const commitsAheadOfDefault = aheadDefaultRes.ok
    ? Math.max(0, Number.parseInt(aheadDefaultRes.stdout.trim(), 10) || 0)
    : 0;

  let existsOnRemote = false;
  let remoteRef: string | undefined;
  let remoteCheckSource: LocalBranchSafetyStatus['remoteCheckSource'] = remoteName
    ? 'local-tracking-ref'
    : 'no-remote';
  let unpushedCommits = 0;

  if (remoteName) {
    const trackingRef = `refs/remotes/${remoteName}/${remoteBranch}`;
    const [lsRemoteRes, trackingShaRes] = await Promise.all([
      safeExec('git', ['ls-remote', '--heads', remoteName, `refs/heads/${remoteBranch}`], {
        cwd: repoPath,
        timeoutMs: 3500,
        env: {
          GIT_TERMINAL_PROMPT: '0',
          ...(process.env.GIT_SSH_COMMAND ? {} : { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }),
        },
      }),
      safeExec('git', ['rev-parse', '--verify', trackingRef], { cwd: repoPath }),
    ]);

    const trackingSha = trackingShaRes.ok ? trackingShaRes.stdout.trim() : '';

    if (lsRemoteRes.ok) {
      remoteCheckSource = 'live-remote';
      const match = lsRemoteRes.stdout.match(/^([0-9a-f]{40})\trefs\/heads\//m);
      if (match?.[1]) {
        const liveSha = match[1];
        existsOnRemote = true;
        remoteRef = `${remoteName}/${remoteBranch}`;
        if (liveSha === localSha) {
          unpushedCommits = 0;
        } else {
          const liveKnownRes = await safeExec('git', ['cat-file', '-e', `${liveSha}^{commit}`], {
            cwd: repoPath,
          });
          if (liveKnownRes.ok) {
            const countRes = await safeExec('git', ['rev-list', '--count', `${liveSha}..${localSha}`], {
              cwd: repoPath,
            });
            unpushedCommits = countRes.ok
              ? Math.max(0, Number.parseInt(countRes.stdout.trim(), 10) || 0)
              : 1;
          } else if (trackingSha) {
            const countRes = await safeExec(
              'git',
              ['rev-list', '--count', `${trackingSha}..${localSha}`],
              { cwd: repoPath },
            );
            unpushedCommits = countRes.ok
              ? Math.max(0, Number.parseInt(countRes.stdout.trim(), 10) || 0)
              : Math.max(1, commitsAheadOfDefault);
          } else {
            unpushedCommits = Math.max(1, commitsAheadOfDefault);
          }
        }
      } else {
        // Confirmed live: remote branch does not exist on server
        existsOnRemote = false;
      }
    } else if (trackingSha) {
      // Offline / non-interactive fallback to local remote-tracking ref
      remoteCheckSource = 'local-tracking-ref';
      existsOnRemote = true;
      remoteRef = `${remoteName}/${remoteBranch}`;
      if (trackingSha === localSha) {
        unpushedCommits = 0;
      } else {
        const countRes = await safeExec(
          'git',
          ['rev-list', '--count', `${trackingSha}..${localSha}`],
          { cwd: repoPath },
        );
        unpushedCommits = countRes.ok
          ? Math.max(0, Number.parseInt(countRes.stdout.trim(), 10) || 0)
          : Math.max(1, commitsAheadOfDefault);
      }
    }
  }

  if (!existsOnRemote) {
    if (mergedIntoDefault) {
      unpushedCommits = 0;
    } else if (remoteName) {
      // Count commits reachable from this branch that exist on NO remote tracking ref at all
      const unbackedRes = await safeExec(
        'git',
        ['rev-list', '--count', `refs/heads/${branch}`, '--not', '--remotes'],
        { cwd: repoPath },
      );
      unpushedCommits = unbackedRes.ok
        ? Math.max(0, Number.parseInt(unbackedRes.stdout.trim(), 10) || 0)
        : commitsAheadOfDefault;
    } else {
      unpushedCommits = commitsAheadOfDefault;
    }
  }

  let remoteState: LocalBranchRemoteState;
  let riskOfDataLoss: boolean;
  let summary: string;

  if (existsOnRemote && unpushedCommits === 0) {
    remoteState = 'synced-remote';
    riskOfDataLoss = false;
    summary = `Nhánh đã có trên remote (${remoteRef}) và đồng bộ 100% (0 commit chưa push). Xóa ở local không làm mất source code.`;
  } else if (existsOnRemote && unpushedCommits > 0) {
    remoteState = 'ahead-of-remote';
    riskOfDataLoss = !mergedIntoDefault;
    summary = `Nhánh có trên remote (${remoteRef}) nhưng còn ${unpushedCommits} commit ở local chưa push. Nếu xóa bắt buộc (-D) sẽ mất ${unpushedCommits} commit chưa push này.`;
  } else if (mergedIntoDefault) {
    remoteState = 'local-only-merged';
    riskOfDataLoss = false;
    summary = `Không có nhánh tương ứng trên remote, nhưng toàn bộ commit đã được merge vào ${defaultBranch}. An toàn để xóa ở local.`;
  } else if (unpushedCommits === 0 && commitsAheadOfDefault > 0 && remoteName) {
    remoteState = 'synced-remote';
    riskOfDataLoss = false;
    summary = `Nhánh này không còn ref riêng trên remote, nhưng toàn bộ commit đã tồn tại trên remote khác (0 commit chỉ ở local).`;
  } else {
    remoteState = 'local-only-unmerged';
    riskOfDataLoss = true;
    const count = unpushedCommits || commitsAheadOfDefault;
    summary =
      count > 0
        ? `CHƯA có trên remote và chưa merge vào ${defaultBranch} (còn ${count} commit chỉ nằm trên máy local). Hãy git push nếu cần giữ lại source code!`
        : `CHƯA có trên remote và chưa merge vào ${defaultBranch}. Hãy kiểm tra kỹ trước khi xóa.`;
  }

  return {
    statusCode: 200,
    result: {
      branch,
      defaultBranch,
      isCurrentBranch: currentBranch === branch,
      hasRemoteOrigin: Boolean(remoteName),
      existsOnRemote,
      ...(remoteRef ? { remoteRef } : {}),
      remoteCheckSource,
      unpushedCommits,
      mergedIntoDefault,
      commitsAheadOfDefault,
      remoteState,
      riskOfDataLoss,
      summary,
    },
  };
}

/**
 * Safely deletes a local Git branch from `repoPath`.
 * - Never deletes protected/default branches (`main`, `master`, `dev`, `develop`, `HEAD`, or detected default branch).
 * - Uses `git branch -d` by default and returns `{ deleted: false, unmerged: true, code: 'BRANCH_NOT_MERGED' }`
 *   if the branch has unmerged commits, allowing the caller to confirm `force: true` (`git branch -D`).
 * - If the branch is currently checked out, either returns `CHECKED_OUT` or safely switches to `checkoutBase`
 *   when the working tree has zero uncommitted tracked changes.
 */
export async function deleteLocalBranch(
  repoPath: string,
  rawBranch: string,
  options: { force?: boolean; checkoutBase?: string } = {},
): Promise<{ statusCode: number; result: DeleteLocalBranchResponse }> {
  let branch: string;
  try {
    branch = assertSafeGitRef(rawBranch, 'branch');
  } catch (err) {
    return {
      statusCode: 400,
      result: {
        deleted: false,
        branch: rawBranch.trim(),
        forced: false,
        code: 'INVALID_BRANCH',
        error: err instanceof Error ? err.message : 'Tên nhánh Git không hợp lệ.',
      },
    };
  }

  const refFormatRes = await safeExec('git', ['check-ref-format', '--branch', branch], {
    cwd: repoPath,
  });
  if (!refFormatRes.ok) {
    return {
      statusCode: 400,
      result: {
        deleted: false,
        branch,
        forced: false,
        code: 'INVALID_BRANCH',
        error: `Tên nhánh "${branch}" không hợp lệ theo chuẩn Git.`,
      },
    };
  }

  const [branchesRes, currentRes, existsRes] = await Promise.all([
    safeExec('git', ['branch', '--format=%(refname:short)'], { cwd: repoPath }),
    safeExec('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: repoPath }),
    safeExec('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
      cwd: repoPath,
    }),
  ]);

  const branches = branchesRes.ok
    ? branchesRes.stdout
        .split(/\r?\n/)
        .map((b) => b.trim())
        .filter(Boolean)
    : [];
  const defaultBranch = await detectDefaultBaseBranch(repoPath, branches);
  const protectedDefaults = new Set([defaultBranch, 'main', 'master', 'dev', 'develop', 'HEAD']);

  if (protectedDefaults.has(branch)) {
    return {
      statusCode: 400,
      result: {
        deleted: false,
        branch,
        forced: false,
        code: 'PROTECTED_BRANCH',
        error: `Không cho phép xóa nhánh chính/mặc định "${branch}".`,
      },
    };
  }

  if (!existsRes.ok) {
    return {
      statusCode: 404,
      result: {
        deleted: false,
        branch,
        forced: false,
        code: 'NOT_FOUND',
        error: `Nhánh local "${branch}" không còn tồn tại trong repo.`,
      },
    };
  }

  const currentBranch = currentRes.ok ? currentRes.stdout.trim() : '';
  let switchedToBranch: string | undefined;

  if (currentBranch === branch) {
    const requestedBase = options.checkoutBase?.trim();
    if (!requestedBase) {
      return {
        statusCode: 409,
        result: {
          deleted: false,
          branch,
          forced: false,
          code: 'CHECKED_OUT',
          error: `Bạn đang checkout nhánh "${branch}". Hãy chuyển sang nhánh khác (ví dụ: ${defaultBranch}) trước khi xóa.`,
        },
      };
    }

    let safeBase: string;
    try {
      safeBase = assertSafeGitRef(requestedBase, 'base branch');
    } catch {
      return {
        statusCode: 400,
        result: {
          deleted: false,
          branch,
          forced: false,
          code: 'INVALID_BRANCH',
          error: `Nhánh đích "${requestedBase}" không hợp lệ.`,
        },
      };
    }

    if (safeBase === branch) {
      return {
        statusCode: 400,
        result: {
          deleted: false,
          branch,
          forced: false,
          code: 'CHECKED_OUT',
          error: `Không thể chuyển sang chính nhánh "${branch}" đang cần xóa.`,
        },
      };
    }

    const baseExistsRes = await safeExec(
      'git',
      ['show-ref', '--verify', '--quiet', `refs/heads/${safeBase}`],
      { cwd: repoPath },
    );
    if (!baseExistsRes.ok) {
      return {
        statusCode: 400,
        result: {
          deleted: false,
          branch,
          forced: false,
          code: 'NOT_FOUND',
          error: `Nhánh đích "${safeBase}" chưa tồn tại ở local.`,
        },
      };
    }

    const dirtyRes = await safeExec('git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: repoPath,
    });
    if (!dirtyRes.ok || dirtyRes.stdout.trim().length > 0) {
      return {
        statusCode: 409,
        result: {
          deleted: false,
          branch,
          forced: false,
          code: 'DIRTY_WORKING_TREE',
          error: `Working Tree đang có thay đổi chưa commit trên nhánh "${branch}". Hãy commit hoặc stash trước khi chuyển sang "${safeBase}" và xóa nhánh.`,
        },
      };
    }

    const switchRes = await safeExec('git', ['checkout', safeBase], { cwd: repoPath });
    if (!switchRes.ok) {
      return {
        statusCode: 409,
        result: {
          deleted: false,
          branch,
          forced: false,
          code: 'GIT_ERROR',
          error:
            extractFirstLine(switchRes.stderr) ||
            `Không thể chuyển từ "${branch}" sang "${safeBase}".`,
        },
      };
    }
    switchedToBranch = safeBase;
  }

  const flag = options.force ? '-D' : '-d';
  const delRes = await safeExec('git', ['branch', flag, '--', branch], { cwd: repoPath });
  if (delRes.ok) {
    return {
      statusCode: 200,
      result: {
        deleted: true,
        branch,
        forced: Boolean(options.force),
        ...(switchedToBranch ? { switchedToBranch } : {}),
      },
    };
  }

  const rawErr = delRes.stderr.trim() || delRes.stdout.trim();
  if (!options.force && /not fully merged/i.test(rawErr)) {
    return {
      statusCode: 409,
      result: {
        deleted: false,
        branch,
        forced: false,
        unmerged: true,
        code: 'BRANCH_NOT_MERGED',
        ...(switchedToBranch ? { switchedToBranch } : {}),
        error: `Nhánh "${branch}" còn commit chưa được merge vào nhánh hiện tại (hoặc PR đã squash-merge trên GitHub). Bạn có thể chọn "Xóa bắt buộc (git branch -D)" nếu chắc chắn muốn xóa.`,
      },
    };
  }

  if (/used by worktree/i.test(rawErr)) {
    return {
      statusCode: 409,
      result: {
        deleted: false,
        branch,
        forced: false,
        code: 'WORKTREE_IN_USE',
        ...(switchedToBranch ? { switchedToBranch } : {}),
        error: `Nhánh "${branch}" đang được mở trong một Git worktree/thư mục PR cô lập. Hãy xóa thư mục cô lập trước khi xóa nhánh.`,
      },
    };
  }

  // Handle concurrent delete race (e.g. double-click or external `git branch -d` between show-ref & delete,
  // including Windows lock/unlink/permission errors when two `git branch -d` race on the same ref).
  if (/\bnot found\b|no such ref/i.test(rawErr)) {
    return {
      statusCode: 404,
      result: {
        deleted: false,
        branch,
        forced: Boolean(options.force),
        code: 'NOT_FOUND',
        ...(switchedToBranch ? { switchedToBranch } : {}),
        error: `Nhánh local "${branch}" không còn tồn tại trong repo.`,
      },
    };
  }

  const stillExists = await safeExec(
    'git',
    ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
    { cwd: repoPath },
  );
  if (!stillExists.ok) {
    return {
      statusCode: 404,
      result: {
        deleted: false,
        branch,
        forced: Boolean(options.force),
        code: 'NOT_FOUND',
        ...(switchedToBranch ? { switchedToBranch } : {}),
        error: `Nhánh local "${branch}" đã được xóa bởi một thao tác khác.`,
      },
    };
  }

  if (/cannot lock ref|unable to lock|could not lock|file exists|reference already exists|permission denied|unable to unlink|cannot unlink|resource busy/i.test(rawErr)) {
    return {
      statusCode: 409,
      result: {
        deleted: false,
        branch,
        forced: Boolean(options.force),
        code: 'GIT_ERROR',
        ...(switchedToBranch ? { switchedToBranch } : {}),
        error: `Git đang khóa ref cho nhánh "${branch}" do có thao tác song song. Vui lòng thử lại.`,
      },
    };
  }

  return {
    statusCode: 500,
    result: {
      deleted: false,
      branch,
      forced: Boolean(options.force),
      code: 'GIT_ERROR',
      ...(switchedToBranch ? { switchedToBranch } : {}),
      error: extractFirstLine(rawErr) || `Không thể xóa nhánh local "${branch}".`,
    },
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

export async function computeGitDiffWithLargeDiffFallback(
  repoPath: string,
  resolvedBaseRef: string,
  resolvedHeadRef: string,
  options: {
    useCommitRange: boolean;
    displayRange: string;
    maxBuffer?: number;
    timeoutMs?: number;
  },
): Promise<{ stdout: string; filteredLargeDiff: boolean }> {
  const maxBuffer = options.maxBuffer ?? DIFF_MAX_BUFFER;
  const timeoutMs = options.timeoutMs ?? 45_000;
  const commonDiffPrefix = [
    '-c',
    'core.quotepath=false',
    '-c',
    'diff.mnemonicPrefix=false',
    'diff',
    '--no-color',
    '--no-ext-diff',
  ];
  const rangeExpr = options.useCommitRange
    ? `${resolvedBaseRef}..${resolvedHeadRef}`
    : `${resolvedBaseRef}...${resolvedHeadRef}`;

  let diffRes = await safeExec('git', [...commonDiffPrefix, rangeExpr, '--'], {
    cwd: repoPath,
    timeoutMs,
    maxBuffer,
  });

  // Only fall back to 2-dot diff for ref/merge-base issues (not buffer overflow or timeout)
  if (!diffRes.ok && !isMaxBufferError(diffRes) && !isTimeoutError(diffRes)) {
    diffRes = await safeExec('git', [...commonDiffPrefix, resolvedBaseRef, resolvedHeadRef, '--'], {
      cwd: repoPath,
      timeoutMs,
      maxBuffer,
    });
  }

  if (diffRes.ok) {
    return { stdout: diffRes.stdout, filteredLargeDiff: false };
  }

  if (isMaxBufferError(diffRes)) {
    const statRes = await safeExec('git', ['diff', '--shortstat', rangeExpr, '--'], {
      cwd: repoPath,
      timeoutMs: 15_000,
    });
    const shortStat = statRes.ok ? statRes.stdout.trim() : '';

    const filteredRes = await safeExec(
      'git',
      [...commonDiffPrefix, rangeExpr, '--', ...LARGE_DIFF_BLOAT_EXCLUDES],
      { cwd: repoPath, timeoutMs, maxBuffer },
    );
    if (filteredRes.ok) {
      return { stdout: filteredRes.stdout, filteredLargeDiff: true };
    }

    const limitMb = Math.max(1, Math.round(maxBuffer / (1024 * 1024)));
    throw new Error(
      `Diff giữa ${options.displayRange} quá lớn${shortStat ? ` (${shortStat})` : ''} — vượt giới hạn bộ nhớ ${limitMb} MB ngay cả khi đã lọc bỏ docs/lockfile/build. Hãy so sánh một PR nhỏ hơn hoặc thu hẹp khoảng commit.`,
    );
  }

  if (isTimeoutError(diffRes)) {
    throw new Error(
      `Quá thời gian tính git diff (${options.displayRange}) sau ${Math.round(timeoutMs / 1000)}s. Khoảng thay đổi quá lớn — hãy chọn PR/nhánh nhỏ hơn hoặc thu hẹp khoảng commit.`,
    );
  }

  throw new Error(
    `Failed to compute git diff (${options.displayRange}): ${diffRes.stderr.trim() || 'git diff failed'}`,
  );
}

export async function fetchPrDiff(
  repoPath: string,
  opts: { prNumber?: number; baseRef?: string; headRef?: string },
): Promise<{ pr: PrSummary; rawDiff: string; headCommitSha?: string }> {
  if (typeof opts.prNumber === 'number') {
    const originRes = await safeExec('git', ['remote', 'get-url', 'origin'], { cwd: repoPath });
    const githubSlug =
      (await findGitHubRemoteSlug(repoPath, originRes.ok ? originRes.stdout.trim() : '')) ??
      undefined;
    const [viewRes, diffRes] = await Promise.all([
      execGhForRepo(
        githubSlug,
        [
          'pr',
          'view',
          String(opts.prNumber),
          '--json',
          'number,title,body,author,baseRefName,headRefName,headRefOid,baseRefOid,url,state,additions,deletions,changedFiles,updatedAt,labels',
        ],
        { cwd: repoPath, timeoutMs: 15_000 },
      ),
      execGhForRepo(githubSlug, ['pr', 'diff', String(opts.prNumber)], {
        cwd: repoPath,
        timeoutMs: 30_000,
        maxBuffer: DIFF_MAX_BUFFER,
      }),
    ]);

    if (!diffRes.ok) {
      // Fallback for isolated PR worktrees (e.g. non-GitHub remotes or offline PR ref refs/prism/pr-<N>)
      const prRef = `refs/prism/pr-${opts.prNumber}`;
      const prRefCheck = await safeExec('git', ['rev-parse', '--verify', `${prRef}^{commit}`], {
        cwd: repoPath,
      });
      if (prRefCheck.ok && prRefCheck.stdout.trim()) {
        const prHeadSha = prRefCheck.stdout.trim();
        const candidateBases = [
          opts.baseRef,
          opts.baseRef ? `origin/${opts.baseRef}` : undefined,
          'origin/main',
          'main',
          'origin/master',
          'master',
          `${prRef}~1`,
        ].filter((b): b is string => Boolean(b));

        let resolvedBase: string | undefined;
        for (const cand of candidateBases) {
          const bCheck = await safeExec('git', ['rev-parse', '--verify', `${cand}^{commit}`], {
            cwd: repoPath,
          });
          if (bCheck.ok) {
            resolvedBase = cand;
            break;
          }
        }
        let localFallbackStdout: string | null = null;
        if (resolvedBase) {
          try {
            const fallback = await computeGitDiffWithLargeDiffFallback(
              repoPath,
              resolvedBase,
              prRef,
              {
                useCommitRange: false,
                displayRange: `${opts.baseRef ?? resolvedBase}..PR#${opts.prNumber}`,
              },
            );
            localFallbackStdout = fallback.stdout;
          } catch {
            localFallbackStdout = null;
          }
        }

        if (localFallbackStdout !== null) {
          const cleanRawDiff = stripExcludedDiffSections(localFallbackStdout);
          const stats = countDiffStatsFromRaw(cleanRawDiff);
          const meta = await getCommitMeta(repoPath, prRef);
          const pr: PrSummary = {
            id: `pr-${opts.prNumber}`,
            source: 'github-pr',
            number: opts.prNumber,
            title: meta.title || `PR #${opts.prNumber}`,
            author: meta.author || 'unknown',
            baseRef: opts.baseRef ?? resolvedBase?.replace(/^origin\//, '') ?? 'main',
            headRef: opts.headRef ?? `pr-${opts.prNumber}`,
            state: 'OPEN',
            additions: stats.additions,
            deletions: stats.deletions,
            changedFiles: stats.changedFiles,
            updatedAt: meta.updatedAt || new Date().toISOString(),
          };
          return { pr, rawDiff: cleanRawDiff, headCommitSha: prHeadSha };
        }
      }

      throw new Error(
        `Failed to fetch diff for PR #${opts.prNumber}: ${diffRes.stderr.trim() || 'gh pr diff failed'}`,
      );
    }

    let pr: PrSummary | null = null;
    let headCommitSha: string | undefined;
    if (viewRes.ok && viewRes.stdout.trim()) {
      try {
        const parsed = JSON.parse(viewRes.stdout) as GhPrRaw;
        pr = mapGhPrToSummary(parsed);
        pr.description = `${parsed.title}\n\n${parsed.body ?? ''}`.trim().slice(0, 4_000);
        if (parsed.baseRefOid && /^[0-9a-f]{40}$/i.test(parsed.baseRefOid)) pr.baseCommitSha = parsed.baseRefOid;
        if (
          typeof parsed.headRefOid === 'string' &&
          /^[0-9a-f]{7,40}$/i.test(parsed.headRefOid.trim())
        ) {
          headCommitSha = parsed.headRefOid.trim();
        }
      } catch {
        // Fall through to raw-diff fallback if gh printed non-JSON warning lines
        pr = null;
      }
    }

    const cleanRawDiff = stripExcludedDiffSections(diffRes.stdout);

    if (!pr) {
      const stats = countDiffStatsFromRaw(cleanRawDiff);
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

    return { pr, rawDiff: cleanRawDiff, ...(headCommitSha ? { headCommitSha } : {}) };
  }

  // Validate caller-provided refs against git flag injection (e.g. `--output=...`, `--no-index`)
  const validatedOptHead = opts.headRef?.trim()
    ? assertSafeGitRef(opts.headRef, 'headRef')
    : undefined;
  const validatedOptBase = opts.baseRef?.trim()
    ? assertSafeGitRef(opts.baseRef, 'baseRef')
    : undefined;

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

  const headRef = assertSafeGitRef(validatedOptHead || currentBranch || 'HEAD', 'headRef');
  let baseRef = validatedOptBase;
  let useCommitRange = false;

  if (!baseRef) {
    let isDefaultBranchCommit =
      headRef === defaultBranch ||
      (headRef === 'HEAD' && (currentBranch === 'main' || currentBranch === 'master'));

    // Autopilot commit scan on `main`: when headRef is a commit SHA matching defaultBranch (or already on defaultBranch)
    // with no baseRef, diff `${headRef}~1..${headRef}` instead of `main...${headRef}` (which is always empty!).
    if (!isDefaultBranchCommit && /^[0-9a-f]{7,40}$/i.test(headRef)) {
      const [headShaRes, defaultShaRes] = await Promise.all([
        safeExec('git', ['rev-parse', '--verify', `${headRef}^{commit}`], { cwd: repoPath }),
        safeExec('git', ['rev-parse', '--verify', `${defaultBranch}^{commit}`], { cwd: repoPath }),
      ]);
      if (headShaRes.ok && defaultShaRes.ok) {
        const resolvedHead = headShaRes.stdout.trim();
        const resolvedDefault = defaultShaRes.stdout.trim();
        if (resolvedHead && resolvedDefault) {
          if (resolvedHead === resolvedDefault) {
            isDefaultBranchCommit = true;
          } else {
            const isAnc = await safeExec(
              'git',
              ['merge-base', '--is-ancestor', resolvedHead, resolvedDefault],
              { cwd: repoPath },
            );
            if (isAnc.ok) {
              isDefaultBranchCommit = true;
            }
          }
        }
      }
    }

    if (isDefaultBranchCommit) {
      // On main/master (or a commit SHA on defaultBranch): diff `${headRef}~1..${headRef}` if parent exists
      const parentRef = `${headRef}~1`;
      const prevCheck = await safeExec('git', ['rev-parse', '--verify', `${parentRef}^{commit}`], {
        cwd: repoPath,
      });
      if (prevCheck.ok) {
        baseRef = parentRef;
        useCommitRange = true;
      } else {
        // Initial commit: diff against git's empty tree
        baseRef = EMPTY_TREE_SHA;
        useCommitRange = true;
      }
    } else {
      baseRef = assertSafeGitRef(defaultBranch, 'baseRef');
    }
  }

  // Resolve remote-tracking refs cleanly when a bare branch name doesn't exist locally (e.g. isolated worktrees)
  const resolveDiffRef = async (ref: string): Promise<string> => {
    const direct = await safeExec('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd: repoPath });
    if (direct.ok) return ref;
    const remote = await safeExec('git', ['rev-parse', '--verify', `origin/${ref}^{commit}`], { cwd: repoPath });
    if (remote.ok) return `origin/${ref}`;
    return ref;
  };
  const resolvedBaseRef = useCommitRange ? baseRef : await resolveDiffRef(baseRef);
  const resolvedHeadRef = await resolveDiffRef(headRef);

  const computedDiff = await computeGitDiffWithLargeDiffFallback(
    repoPath,
    resolvedBaseRef,
    resolvedHeadRef,
    {
      useCommitRange,
      displayRange: `${baseRef}..${headRef}`,
    },
  );

  const rawDiff = stripExcludedDiffSections(computedDiff.stdout);
  const stats = countDiffStatsFromRaw(rawDiff);
  const meta = await getCommitMeta(repoPath, resolvedHeadRef);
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
    labels: [
      isLocalBranch ? 'local-branch' : 'commit-range',
      ...(computedDiff.filteredLargeDiff ? ['large-diff-code-only'] : []),
    ],
  };

  return { pr, rawDiff };
}

function isExcludedUntrackedPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return (
    normalized === '.review-rules' ||
    normalized.startsWith('.review-rules/') ||
    normalized.includes('/.review-rules/') ||
    normalized.endsWith('/.review-rules') ||
    normalized === 'node_modules' ||
    normalized.startsWith('node_modules/') ||
    normalized.includes('/node_modules/') ||
    normalized.endsWith('/node_modules') ||
    normalized === 'dist' ||
    normalized.startsWith('dist/') ||
    normalized.includes('/dist/') ||
    normalized.endsWith('/dist') ||
    normalized === '.angular' ||
    normalized.startsWith('.angular/') ||
    normalized.includes('/.angular/') ||
    normalized.endsWith('/.angular')
  );
}

function parseDiffGitHeaderPaths(line: string): { aPath: string; bPath: string } {
  const clean = line.replace(/\r$/, '');
  const quotedBoth = clean.match(/^diff --git "a\/((?:[^"\\]|\\.)+)" "b\/((?:[^"\\]|\\.)+)"$/);
  if (quotedBoth) {
    return {
      aPath: stripGitQuotes(`"${quotedBoth[1]}"`),
      bPath: stripGitQuotes(`"${quotedBoth[2]}"`),
    };
  }
  const quotedA = clean.match(/^diff --git "a\/((?:[^"\\]|\\.)+)" b\/(.+)$/);
  if (quotedA) {
    return {
      aPath: stripGitQuotes(`"${quotedA[1]}"`),
      bPath: stripGitQuotes(quotedA[2]),
    };
  }
  const quotedB = clean.match(/^diff --git a\/(.+?) "b\/((?:[^"\\]|\\.)+)"$/);
  if (quotedB) {
    return {
      aPath: stripGitQuotes(quotedB[1]),
      bPath: stripGitQuotes(`"${quotedB[2]}"`),
    };
  }
  const standard = clean.match(/^diff --git a\/(.+?) b\/(.+)$/);
  if (standard) {
    return {
      aPath: stripGitQuotes(standard[1]),
      bPath: stripGitQuotes(standard[2]),
    };
  }
  return { aPath: '', bPath: '' };
}

export function stripExcludedDiffSections(rawDiff: string): string {
  if (
    !rawDiff ||
    (!rawDiff.includes('.review-rules') &&
      !rawDiff.includes('node_modules') &&
      !rawDiff.includes('dist') &&
      !rawDiff.includes('.angular'))
  ) {
    return rawDiff;
  }
  const lines = rawDiff.split('\n');
  const out: string[] = [];
  let skipSection = false;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const { aPath, bPath } = parseDiffGitHeaderPaths(line);
      skipSection = isExcludedUntrackedPath(aPath) || isExcludedUntrackedPath(bPath);
    }
    if (!skipSection) {
      out.push(line);
    }
  }
  return out.join('\n');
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
  let repoReal: string;
  try {
    repoReal = await fs.realpath(resolvedRoot);
  } catch {
    return '';
  }
  const blocks = new Array<string | null>(relPaths.length).fill(null);
  let cursor = 0;
  const workerCount = Math.min(UNTRACKED_CONCURRENCY, relPaths.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < relPaths.length) {
        const idx = cursor++;
        const rel = relPaths[idx];
        const absPath = path.resolve(repoReal, rel);
        const relCheck = path.relative(repoReal, absPath);
        if (
          relCheck === '' ||
          relCheck === '..' ||
          relCheck.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relCheck)
        ) {
          continue;
        }
        try {
          // Guard against symlinks pointing outside repository root BEFORE stat/read
          const realTarget = await fs.realpath(absPath);
          const realRel = path.relative(repoReal, realTarget);
          if (
            realRel === '' ||
            realRel === '..' ||
            realRel.startsWith(`..${path.sep}`) ||
            path.isAbsolute(realRel)
          ) {
            continue;
          }
          const stat = await fs.stat(realTarget);
          if (!stat.isFile() || stat.size > UNTRACKED_MAX_BYTES) continue;
          const buf = await fs.readFile(realTarget);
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

  const wtDiffBase = [
    '-c',
    'core.quotepath=false',
    '-c',
    'diff.mnemonicPrefix=false',
    'diff',
  ];

  if (mode === 'staged') {
    const stagedRes = await safeExec(
      'git',
      [...wtDiffBase, '--cached', '--unified=3', '--no-color', '--no-ext-diff'],
      diffExecOpts,
    );
    diffText = stripExcludedDiffSections(stagedRes.ok ? stagedRes.stdout : '');
  } else if (mode === 'unstaged') {
    const [unstagedRes, untrackedDiff] = await Promise.all([
      safeExec(
        'git',
        [...wtDiffBase, '--unified=3', '--no-color', '--no-ext-diff'],
        diffExecOpts,
      ),
      synthesizeUntrackedDiffs(repoPath),
    ]);
    diffText = stripExcludedDiffSections(
      joinDiffChunks([unstagedRes.ok ? unstagedRes.stdout : '', untrackedDiff]),
    );
  } else {
    const [headDiffRes, untrackedDiff] = await Promise.all([
      safeExec(
        'git',
        [...wtDiffBase, 'HEAD', '--unified=3', '--no-color', '--no-ext-diff'],
        diffExecOpts,
      ),
      synthesizeUntrackedDiffs(repoPath),
    ]);

    if (headDiffRes.ok) {
      diffText = stripExcludedDiffSections(joinDiffChunks([headDiffRes.stdout, untrackedDiff]));
    } else {
      // Unborn HEAD (no commits yet): diff directly against git's empty tree so AM files
      // (staged + further edited) are emitted ONCE instead of duplicated across cached+unstaged.
      const emptyTreeRes = await safeExec(
        'git',
        [...wtDiffBase, EMPTY_TREE_SHA, '--unified=3', '--no-color', '--no-ext-diff', '--'],
        diffExecOpts,
      );
      if (emptyTreeRes.ok) {
        diffText = stripExcludedDiffSections(joinDiffChunks([emptyTreeRes.stdout, untrackedDiff]));
      } else {
        const [cachedRes, unstagedRes] = await Promise.all([
          safeExec(
            'git',
            [...wtDiffBase, '--cached', '--unified=3', '--no-color', '--no-ext-diff', '--'],
            diffExecOpts,
          ),
          safeExec(
            'git',
            [...wtDiffBase, '--unified=3', '--no-color', '--no-ext-diff', '--'],
            diffExecOpts,
          ),
        ]);
        // Deduplicate by header path if both cached and unstaged touch the same AM file
        const combined = joinDiffChunks([
          cachedRes.ok ? cachedRes.stdout : '',
          unstagedRes.ok ? unstagedRes.stdout : '',
          untrackedDiff,
        ]);
        const dedupedSections: string[] = [];
        const seenHeaders = new Set<string>();
        let curSection: string[] | null = null;
        const flushSection = () => {
          if (!curSection || curSection.length === 0) return;
          const header = curSection[0];
          if (!seenHeaders.has(header)) {
            seenHeaders.add(header);
            dedupedSections.push(curSection.join('\n'));
          }
        };
        for (const line of combined.split('\n')) {
          if (line.startsWith('diff --git ')) {
            flushSection();
            curSection = [line];
          } else if (curSection) {
            curSection.push(line);
          }
        }
        flushSection();
        diffText = stripExcludedDiffSections(joinDiffChunks(dedupedSections));
      }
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
  const remoteRes = await safeExec('git', ['config', '--get', 'remote.origin.url'], {
    cwd: repoPath,
  });
  const originUrl = remoteRes.ok ? remoteRes.stdout.trim() : '';
  const githubSlug = await findGitHubRemoteSlug(repoPath, originUrl);
  if (!githubSlug) {
    throw new Error(
      'Could not determine GitHub owner/repo: repository does not have a valid GitHub remote.',
    );
  }
  const ghView = await execGhForRepo(
    githubSlug,
    ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'],
    { cwd: repoPath, timeoutMs: 8000 },
  );
  if (ghView.ok && ghView.stdout.trim().includes('/')) {
    return ghView.stdout.trim();
  }
  return githubSlug;
}

export async function getReviewCompletionTarget(
  run: ReviewRun
): Promise<ReviewCompletionTarget & { ownerRepo?: string }> {
  if (run.pr.source !== 'github-pr' || !run.pr.number) return { status: 'local-only' };
  if (!run.headCommitSha || !/^[a-f0-9]{40}$/i.test(run.headCommitSha)) {
    return { status: 'stale', message: 'Hãy quét lại để xác định commit đã review.' };
  }

  try {
    const ownerRepo = await resolveOwnerRepo(run.repoPath);
    const prWrapped = await runWithGhRepoAuth({
      githubSlug: ownerRepo,
      runner: (authEnv) =>
        safeExec('gh', ['api', `repos/${ownerRepo}/pulls/${run.pr.number}`], {
          cwd: run.repoPath,
          env: authEnv,
        }),
    });
    const pr = prWrapped.result;
    if (!pr.ok) throw new Error('Could not load PR');
    const viewerEnv = prWrapped.token ? buildGhAuthEnv('github.com', prWrapped.token) : undefined;
    const viewer = await safeExec('gh', ['api', 'user', '--jq', '.login'], {
      cwd: run.repoPath,
      env: viewerEnv,
    });
    const data = JSON.parse(pr.stdout) as {
      head?: { sha?: string };
      html_url?: string;
      user?: { login?: string };
      state?: string;
      draft?: boolean;
    };
    const normalizeUrl = (url: string) => url.replace(/\/+$/, '').toLowerCase();
    if (!data.head?.sha || !data.html_url || !data.user?.login || !data.state ||
        (run.pr.url && normalizeUrl(run.pr.url) !== normalizeUrl(data.html_url))) {
      throw new Error('Could not verify the PR identity');
    }
    if (data.head.sha.toLowerCase() !== run.headCommitSha.toLowerCase()) {
      return { status: 'stale', message: 'PR có commit mới trên GitHub. Hãy xem lại phần thay đổi.' };
    }
    if (data.state !== 'open' || data.draft) {
      return { status: 'local-only', message: 'PR đã đóng hoặc đang ở dạng nháp.' };
    }
    if (!viewer.ok || !viewer.stdout.trim()) throw new Error('Could not verify GitHub account');
    if (viewer.stdout.trim().toLowerCase() === data.user.login.toLowerCase()) {
      return { status: 'local-only', message: 'Đây là PR của bạn. Kết quả được lưu trong PrismReview.' };
    }
    return { status: 'ready', ownerRepo };
  } catch {
    return { status: 'unavailable', message: 'Chưa xác minh được PR và tài khoản GitHub. Hãy thử lại.' };
  }
}

function spawnGhApiWithStdinOnce(
  repoPath: string,
  endpoint: string,
  payloadJson: string,
  timeoutMs: number,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const child = spawn('gh', ['api', endpoint, '--method', 'POST', '--input', '-'], {
      cwd: repoPath,
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';

    const finish = (result: ExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      resolve(result);
    };

    const timeoutHandle = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, 2_000);
      killTimer.unref?.();
      finish({
        stdout,
        stderr: stderr.trim() || `GitHub CLI (gh api) timed out after ${Math.round(timeoutMs / 1000)}s`,
        ok: false,
      });
    }, timeoutMs);
    timeoutHandle.unref?.();

    // Prevent uncaught EPIPE exception when `gh` is missing or exits early before reading stdin
    child.stdin.on('error', () => {
      // Handled via child 'error' / 'close' events
    });

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      finish({ stdout, stderr: err.message, ok: false });
    });
    child.on('close', (code) => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      finish({ stdout, stderr, ok: code === 0 });
    });

    try {
      child.stdin.write(payloadJson);
      child.stdin.end();
    } catch {
      // Ignore synchronous write failure; 'error'/'close' resolves the promise
    }
  });
}

async function runGhApiWithStdin(
  repoPath: string,
  endpoint: string,
  payloadJson: string,
  timeoutMs: number = GH_API_PUBLISH_TIMEOUT_MS,
  ownerRepo?: string,
): Promise<ExecResult> {
  const { result } = await runWithGhRepoAuth({
    githubSlug: ownerRepo,
    runner: (authEnv) => spawnGhApiWithStdinOnce(repoPath, endpoint, payloadJson, timeoutMs, authEnv),
  });
  return result;
}

export async function getHeadCommitSha(
  repoPath: string,
  ref?: string,
): Promise<string | undefined> {
  const rawTarget = ref?.trim() || 'HEAD';
  let targetRef: string;
  try {
    targetRef = assertSafeGitRef(rawTarget, 'headRef');
  } catch {
    return undefined;
  }
  const res = await safeExec('git', ['rev-parse', '--verify', `${targetRef}^{commit}`], {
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
  let safeFrom: string;
  let safeTo: string;
  try {
    safeFrom = assertSafeGitRef(fromSha, 'fromSha');
    safeTo = assertSafeGitRef(toSha, 'toSha');
  } catch {
    return [];
  }
  const res = await safeExec(
    'git',
    [
      '-c',
      'core.quotepath=false',
      '-c',
      'diff.mnemonicPrefix=false',
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--name-only',
      `${safeFrom}..${safeTo}`,
      '--',
    ],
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
          pageInfo?: {
            hasNextPage?: boolean | null;
            endCursor?: string | null;
          } | null;
          nodes?: Array<GhGraphqlReviewThreadNode | null> | null;
        } | null;
      } | null;
    } | null;
  } | null;
  errors?: Array<{ message?: string }> | null;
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
query($owner: String!, $name: String!, $pr: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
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

export async function fetchGitHubPrCommentsWithStatus(
  repoPath: string,
  prNumber: number,
): Promise<{ comments: GitHubReviewComment[]; synced: boolean; error?: string }> {
  if (!Number.isFinite(prNumber) || prNumber <= 0) {
    return { comments: [], synced: false, error: 'Invalid PR number' };
  }

  let ownerRepo: string;
  try {
    ownerRepo = await resolveOwnerRepo(repoPath);
  } catch (err: unknown) {
    return {
      comments: [],
      synced: false,
      error: err instanceof Error ? err.message : 'Could not resolve GitHub owner/repo',
    };
  }

  const slashIdx = ownerRepo.indexOf('/');
  if (slashIdx <= 0) {
    return { comments: [], synced: false, error: `Invalid owner/repo: ${ownerRepo}` };
  }
  const owner = ownerRepo.slice(0, slashIdx);
  const name = ownerRepo.slice(slashIdx + 1);

  // Primary: GraphQL reviewThreads with cursor pagination (preserves isResolved, isOutdated, threadId & nested replies)
  const MAX_GQL_PAGES = 5;
  let gqlError: string | undefined;
  let cursor: string | null = null;
  const gqlMapped: GitHubReviewComment[] = [];
  let gqlSucceeded = false;

  for (let page = 0; page < MAX_GQL_PAGES; page++) {
    const args = [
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
    ];
    if (cursor) {
      args.push('-f', `cursor=${cursor}`);
    }

    const gqlRes = await execGhForRepo(ownerRepo, args, { cwd: repoPath, timeoutMs: 12_000 });
    if (!gqlRes.ok || !gqlRes.stdout.trim()) {
      gqlError = extractGhApiErrorDetails(
        gqlRes.stdout,
        gqlRes.stderr,
        'gh api graphql failed',
      ).summary;
      gqlSucceeded = false;
      break;
    }

    try {
      const parsed = JSON.parse(gqlRes.stdout) as GhGraphqlThreadsResponse;
      const reviewThreads = parsed?.data?.repository?.pullRequest?.reviewThreads;
      const threadNodes = reviewThreads?.nodes;
      if (!Array.isArray(threadNodes)) {
        gqlError =
          parsed?.errors?.map((e) => e.message).filter(Boolean).join('; ') ||
          'GraphQL reviewThreads missing in response';
        gqlSucceeded = false;
        break;
      }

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

        gqlMapped.push({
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

      gqlSucceeded = true;
      const pageInfo = reviewThreads?.pageInfo;
      if (pageInfo?.hasNextPage && pageInfo?.endCursor) {
        cursor = pageInfo.endCursor;
      } else {
        break;
      }
    } catch (err: unknown) {
      gqlError = err instanceof Error ? err.message : 'Failed to parse GraphQL PR comments';
      gqlSucceeded = false;
      break;
    }
  }

  if (gqlSucceeded) {
    return { comments: gqlMapped, synced: true };
  }

  // Fallback: REST pulls/{prNumber}/comments
  const restRes = await execGhForRepo(
    ownerRepo,
    ['api', `repos/${ownerRepo}/pulls/${prNumber}/comments?per_page=100`],
    { cwd: repoPath, timeoutMs: 12_000 },
  );

  if (!restRes.ok || !restRes.stdout.trim()) {
    const restErr = extractGhApiErrorDetails(
      restRes.stdout,
      restRes.stderr,
      'gh api REST comments failed',
    ).summary;
    return {
      comments: [],
      synced: false,
      error: gqlError ? `${gqlError}; REST fallback: ${restErr}` : restErr,
    };
  }

  try {
    const rawComments = JSON.parse(restRes.stdout) as GhRestPrComment[];
    if (!Array.isArray(rawComments)) {
      return {
        comments: [],
        synced: false,
        error: 'Unexpected non-array response from GitHub REST comments API',
      };
    }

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

    return { comments: Array.from(roots.values()), synced: true };
  } catch (err: unknown) {
    return {
      comments: [],
      synced: false,
      error: err instanceof Error ? err.message : 'Failed to parse GitHub REST comments response',
    };
  }
}

export async function fetchGitHubPrComments(
  repoPath: string,
  prNumber: number,
): Promise<GitHubReviewComment[]> {
  const res = await fetchGitHubPrCommentsWithStatus(repoPath, prNumber);
  return res.comments;
}

function normalizeHeadlineWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3);
}

const GENERIC_RULE_IDS_FOR_DEDUP = new Set([
  'human-review',
  'ai-logic',
  'security',
  'ai-review',
  'general',
  'custom',
]);

function normalizeTextForComparison(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

export function isDuplicateGitHubComment(
  finding: Finding,
  existingComments: GitHubReviewComment[],
): boolean {
  if (!existingComments || existingComments.length === 0) return false;
  const normFile = normalizePosixRelPath(finding.filePath);
  const ruleIdLower = (finding.ruleId || '').trim().toLowerCase();
  const isGenericRule = !ruleIdLower || GENERIC_RULE_IDS_FOR_DEDUP.has(ruleIdLower);
  const findingBodyText = finding.editedMessage?.trim() || finding.message || finding.title || '';
  const findingBodyNorm = normalizeTextForComparison(findingBodyText);
  const comparisonSource =
    finding.source === 'human' || isGenericRule ? findingBodyText : finding.title || findingBodyText;
  const headlineWords = normalizeHeadlineWords(comparisonSource);

  for (const comment of existingComments) {
    if (comment.isResolved) continue;
    const commentPath = normalizePosixRelPath(comment.filePath);
    if (commentPath !== normFile) continue;
    if (Math.abs(comment.line - finding.line) > 2) continue;

    const bodyLower = (comment.body || '').toLowerCase();
    const commentBodyNorm = normalizeTextForComparison(comment.body || '');

    // For specific ruleIds (never generic `human-review` / `security` / `ai-logic`),
    // require the exact PrismReview marker `(\`ruleId\`)` so ordinary English words like "security" don't false-match
    if (!isGenericRule && bodyLower.includes(`(\`${ruleIdLower}\`)`)) {
      return true;
    }

    // For human-review or generic rules, require strong normalized body match
    if (finding.source === 'human' || isGenericRule) {
      if (findingBodyNorm.length >= 12 && commentBodyNorm.includes(findingBodyNorm)) {
        return true;
      }
      if (headlineWords.length >= 2) {
        const commentWordSet = new Set(normalizeHeadlineWords(comment.body || ''));
        let overlap = 0;
        for (const word of headlineWords) {
          if (commentWordSet.has(word)) overlap++;
        }
        if (overlap / headlineWords.length >= 0.7) {
          return true;
        }
      }
      continue;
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

function formatGitHubSuggestionFence(replacement: string): string {
  const normalized = replacement.replace(/\r\n/g, '\n').replace(/\n$/, '');
  // Use a backtick fence longer than any backtick run inside replacement
  let maxBackticks = 2;
  const matches = normalized.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxBackticks) maxBackticks = m.length;
    }
  }
  const fence = '`'.repeat(maxBackticks + 1);
  // Empty replacement deletes the line on GitHub when rendered as ```suggestion\n``` (no extra blank line)
  if (normalized === '') {
    return `\n\n${fence}suggestion\n${fence}`;
  }
  return `\n\n${fence}suggestion\n${normalized}\n${fence}`;
}

export function formatFindingForGitHubComment(
  finding: Finding,
  options?: { inline?: boolean },
): GitHubReviewCommentPayload {
  const isInline = options?.inline !== false;
  const text = finding.editedMessage?.trim() || finding.message;
  const suggestionBlock = finding.suggestion ? `\n\n**Suggestion:**\n${finding.suggestion}` : '';
  // GitHub PR Review API rejects ```suggestion blocks on deleted lines (side === 'LEFT') with HTTP 422
  // and does NOT render ```suggestion blocks in top-level review summary bodies (`inline: false`).
  const canAttachSuggestion = Boolean(finding.githubSuggestion) && finding.side === 'RIGHT';
  const ghSuggestionBlock = canAttachSuggestion
    ? isInline
      ? formatGitHubSuggestionFence(finding.githubSuggestion!.replacement)
      : `\n\n${convertSuggestionFencesToCodeBlocks(
          formatGitHubSuggestionFence(finding.githubSuggestion!.replacement).trimStart(),
          finding.filePath,
        )}`
    : '';

  let startLine: number | undefined;
  let line: number;

  if (canAttachSuggestion && finding.githubSuggestion) {
    line = finding.githubSuggestion.endLine ?? finding.line;
    if (
      finding.githubSuggestion.startLine &&
      Number.isInteger(finding.githubSuggestion.startLine) &&
      finding.githubSuggestion.startLine >= 1 &&
      finding.githubSuggestion.startLine < line
    ) {
      startLine = finding.githubSuggestion.startLine;
    }
  } else if (
    finding.endLine &&
    Number.isInteger(finding.endLine) &&
    finding.endLine > finding.line &&
    finding.line >= 1
  ) {
    // Preserve multi-line range (start_line..line) even when there is no githubSuggestion
    startLine = finding.line;
    line = finding.endLine;
  } else {
    line = finding.line;
  }

  const normalizedPath = normalizePosixRelPath(finding.filePath);

  let body: string;
  if (finding.source === 'human') {
    const trimmedTitle = (finding.title || '').trim();
    const isDuplicateTitle =
      !trimmedTitle ||
      trimmedTitle === text.trim() ||
      text.trim().startsWith(trimmedTitle);
    body = isDuplicateTitle
      ? `**[${finding.severity.toUpperCase()}] Reviewer Note**\n\n${text}${suggestionBlock}${ghSuggestionBlock}`
      : `**[${finding.severity.toUpperCase()}] ${trimmedTitle}**\n\n${text}${suggestionBlock}${ghSuggestionBlock}`;
  } else {
    body = `**[${finding.severity.toUpperCase()}] ${finding.title}** (\`${finding.ruleId}\`)\n\n${text}${suggestionBlock}${ghSuggestionBlock}`;
  }

  const finalBody = isInline ? body : convertSuggestionFencesToCodeBlocks(body, normalizedPath);

  const payload: GitHubReviewCommentPayload = {
    path: normalizedPath,
    line,
    side: finding.side,
    body: finalBody,
  };

  if (startLine !== undefined && startLine < line) {
    payload.start_line = startLine;
    payload.start_side = finding.side;
  }

  return payload;
}

interface FileHunkLineSets {
  rightLines: Set<number>;
  leftLines: Set<number>;
}

function buildDiffHunkLineIndex(files: ParsedFileDiff[]): Map<string, FileHunkLineSets[]> {
  const index = new Map<string, FileHunkLineSets[]>();
  for (const file of files) {
    const normPath = normalizePosixRelPath(file.path);
    const hunkSets: FileHunkLineSets[] = [];
    for (const hunk of file.hunks) {
      const rightLines = new Set<number>();
      const leftLines = new Set<number>();
      for (const dl of hunk.lines) {
        if ((dl.type === 'add' || dl.type === 'context') && dl.newLineNumber !== null) {
          rightLines.add(dl.newLineNumber);
        }
        if ((dl.type === 'del' || dl.type === 'context') && dl.oldLineNumber !== null) {
          leftLines.add(dl.oldLineNumber);
        }
      }
      hunkSets.push({ rightLines, leftLines });
    }
    index.set(normPath, hunkSets);
  }
  return index;
}

function validateCommentAgainstHunks(
  comment: GitHubReviewCommentPayload,
  hunkIndex: Map<string, FileHunkLineSets[]> | null,
): { valid: boolean; normalized: GitHubReviewCommentPayload } {
  const normalized: GitHubReviewCommentPayload = {
    ...comment,
    path: normalizePosixRelPath(comment.path),
  };

  if (!normalized.path || !Number.isInteger(normalized.line) || normalized.line < 1) {
    return { valid: false, normalized };
  }

  // GitHub rejects start_line >= line or start_line < 1 with HTTP 422
  if (normalized.start_line !== undefined) {
    if (
      !Number.isInteger(normalized.start_line) ||
      normalized.start_line < 1 ||
      normalized.start_line >= normalized.line
    ) {
      delete normalized.start_line;
      delete normalized.start_side;
    }
  }

  if (!hunkIndex) {
    return { valid: true, normalized };
  }

  const fileHunks = hunkIndex.get(normalized.path);
  if (!fileHunks || fileHunks.length === 0) {
    return { valid: false, normalized };
  }

  const sideKey: keyof FileHunkLineSets = normalized.side === 'LEFT' ? 'leftLines' : 'rightLines';
  const targetHunk = fileHunks.find((h) => h[sideKey].has(normalized.line));
  if (!targetHunk) {
    return { valid: false, normalized };
  }

  if (normalized.start_line !== undefined) {
    const startSideKey: keyof FileHunkLineSets =
      (normalized.start_side ?? normalized.side) === 'LEFT' ? 'leftLines' : 'rightLines';
    if (!targetHunk[startSideKey].has(normalized.start_line)) {
      // Multi-line suggestion crosses hunk boundary -> fall back to summary body rather than posting corrupted single-line suggestion
      return { valid: false, normalized };
    }
  }

  return { valid: true, normalized };
}

function inferCodeFenceLangFromPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return 'tsx';
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) return 'ts';
  if (lower.endsWith('.jsx')) return 'jsx';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'js';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html';
  if (lower.endsWith('.scss')) return 'scss';
  if (lower.endsWith('.css')) return 'css';
  if (lower.endsWith('.json') || lower.endsWith('.jsonc')) return 'json';
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.yml') || lower.endsWith('.yaml')) return 'yaml';
  if (lower.endsWith('.go')) return 'go';
  if (lower.endsWith('.rs')) return 'rust';
  if (lower.endsWith('.java')) return 'java';
  if (lower.endsWith('.kt') || lower.endsWith('.kts')) return 'kotlin';
  if (lower.endsWith('.rb')) return 'ruby';
  if (lower.endsWith('.php')) return 'php';
  if (lower.endsWith('.sh') || lower.endsWith('.bash') || lower.endsWith('.zsh')) return 'bash';
  if (lower.endsWith('.sql')) return 'sql';
  if (lower.endsWith('.vue')) return 'vue';
  if (lower.endsWith('.svelte')) return 'svelte';
  if (lower.endsWith('.xml') || lower.endsWith('.svg')) return 'xml';
  if (lower.endsWith('.cs')) return 'csharp';
  if (lower.endsWith('.swift')) return 'swift';
  return '';
}

export function convertSuggestionFencesToCodeBlocks(body: string, filePath = ''): string {
  const lang = inferCodeFenceLangFromPath(filePath);
  // Empty suggestion block (line deletion) -> explicit readable note instead of raw ```suggestion
  let out = body.replace(
    /^([ \t]*)(`{3,}|~{3,})suggestion(?:[^\r\n]*)\r?\n\1\2[ \t]*$/gim,
    '$1**Suggested fix:** *(remove this line)*',
  );
  // Non-empty suggestion blocks -> explicit heading + regular language-tagged fenced code block
  out = out.replace(
    /^([ \t]*)(`{3,}|~{3,})suggestion(?:[^\r\n]*)$/gim,
    `$1**Suggested fix:**\n$1$2${lang}`,
  );
  return out;
}

export interface GhApiErrorDetails {
  summary: string;
  details: string[];
  rawCombined: string;
}

/**
 * `gh api` writes the generic HTTP status to stderr (e.g. `gh: Unprocessable Entity (HTTP 422)`)
 * while writing GitHub's structured JSON error body (`{ message, errors }`) to stdout.
 * Reading only `stderr || stdout` discards the real reason in `stdout`.
 */
export function extractGhApiErrorDetails(
  stdout: string,
  stderr: string,
  fallback = 'GitHub API request failed',
): GhApiErrorDetails {
  const stdoutTrim = (stdout || '').trim();
  // Strip noisy CLI hints (e.g. `hint: ...`) if gh appends them to stderr
  const stderrLines = (stderr || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('hint:'));
  const stderrClean = stderrLines.join(' ').trim();

  const details: string[] = [];
  let topMessage = '';

  if (stdoutTrim) {
    try {
      const parsed = JSON.parse(stdoutTrim) as {
        message?: unknown;
        errors?: unknown;
      };
      if (typeof parsed?.message === 'string' && parsed.message.trim()) {
        topMessage = parsed.message.trim();
      }
      if (Array.isArray(parsed?.errors)) {
        for (const item of parsed.errors) {
          if (typeof item === 'string' && item.trim()) {
            details.push(item.trim());
          } else if (item && typeof item === 'object') {
            const obj = item as {
              message?: unknown;
              field?: unknown;
              resource?: unknown;
              code?: unknown;
            };
            const msg = typeof obj.message === 'string' ? obj.message.trim() : '';
            const field = typeof obj.field === 'string' ? obj.field.trim() : '';
            const code = typeof obj.code === 'string' ? obj.code.trim() : '';
            const resource = typeof obj.resource === 'string' ? obj.resource.trim() : '';
            if (msg) {
              if (field && !msg.toLowerCase().includes(field.toLowerCase())) {
                details.push(`${field}: ${msg}`);
              } else {
                details.push(msg);
              }
            } else if (field || code || resource) {
              details.push(
                [resource, field, code ? `(${code})` : ''].filter(Boolean).join(' ').trim(),
              );
            }
          }
        }
      }
    } catch {
      // Non-JSON stdout (e.g. plain text error from proxy/CLI)
      if (!stderrClean || !stderrClean.includes(stdoutTrim)) {
        details.push(stdoutTrim);
      }
    }
  }

  const rawCombined = [stderrClean, topMessage, ...details, stdoutTrim]
    .filter(Boolean)
    .join('\n');

  let summary: string;
  if (details.length > 0) {
    const joinedDetails = details.join('; ');
    if (stderrClean && !stderrClean.toLowerCase().includes(joinedDetails.toLowerCase())) {
      summary = `${stderrClean} — ${joinedDetails}`;
    } else {
      summary = joinedDetails;
    }
  } else if (topMessage) {
    if (stderrClean && !stderrClean.toLowerCase().includes(topMessage.toLowerCase())) {
      summary = `${stderrClean} — ${topMessage}`;
    } else {
      summary = stderrClean || topMessage;
    }
  } else {
    summary = stderrClean || stdoutTrim || fallback;
  }

  return { summary, details, rawCombined };
}

export function formatGitHubReviewPublishError(
  res: { stdout: string; stderr: string },
  prNumber: number,
): string {
  const { summary, details, rawCombined } = extractGhApiErrorDetails(
    res.stdout,
    res.stderr,
    'GitHub API review submission failed',
  );

  if (/only have one pending review/i.test(rawCombined)) {
    return `PR #${prNumber} đã có sẵn một Pending Draft Review trên GitHub. Hãy mở PR trên GitHub để hoàn tất hoặc xóa bản nháp đó, hoặc chuyển sang chế độ Comment Review / Request Changes.`;
  }

  if (/can\s*not request changes on your own pull request/i.test(rawCombined)) {
    return `GitHub không cho phép dùng chế độ Request Changes trên PR do chính bạn tạo. Hãy chuyển sang chế độ Comment Review hoặc Pending Draft Review.`;
  }

  if (/can\s*not approve your own pull request/i.test(rawCombined)) {
    return `GitHub không cho phép Approve PR do chính bạn tạo. Hãy chuyển sang chế độ Comment Review hoặc nhờ thành viên khác phê duyệt.`;
  }

  if (/commit_id.*not part of the pull request/i.test(rawCombined)) {
    return `Commit của phiên review này đã cũ hoặc không còn thuộc PR #${prNumber} trên GitHub. Hãy cập nhật/quét lại PR rồi thử đẩy lại.`;
  }

  if (
    /must be part of the diff|line could not be resolved|path is invalid/i.test(rawCombined)
  ) {
    const detailText = details.length > 0 ? ` (${details.join('; ')})` : '';
    return `Một số dòng comment không còn khớp với diff mới nhất của PR #${prNumber} trên GitHub${detailText}. Hãy cập nhật/quét lại PR rồi thử đẩy lại.`;
  }

  return summary;
}

async function findExistingPendingReview(
  repoPath: string,
  ownerRepo: string,
  prNumber: number,
  options?: { includeCommentCount?: boolean },
): Promise<{
  id?: number;
  htmlUrl?: string;
  filesUrl: string;
  commitId?: string;
  commentCount?: number;
}> {
  const filesUrl = `https://github.com/${ownerRepo}/pull/${prNumber}/files`;
  try {
    const res = await execGhForRepo(
      ownerRepo,
      ['api', `repos/${ownerRepo}/pulls/${prNumber}/reviews?per_page=100`],
      { cwd: repoPath, timeoutMs: 6_000 },
    );
    if (!res.ok || !res.stdout.trim()) {
      return { filesUrl };
    }
    const parsed = JSON.parse(res.stdout) as Array<{
      id?: number;
      state?: string;
      html_url?: string;
      commit_id?: string;
    }>;
    if (!Array.isArray(parsed)) {
      return { filesUrl };
    }
    // GitHub REST API only exposes PENDING reviews belonging to the authenticated user.
    const pending = parsed.find((r) => r && r.state === 'PENDING');
    if (!pending) {
      return { filesUrl };
    }
    const htmlUrl =
      typeof pending.html_url === 'string' && pending.html_url.trim()
        ? pending.html_url.trim()
        : typeof pending.id === 'number'
          ? `https://github.com/${ownerRepo}/pull/${prNumber}#pullrequestreview-${pending.id}`
          : undefined;

    let commentCount: number | undefined;
    if (options?.includeCommentCount && typeof pending.id === 'number') {
      const commentsRes = await execGhForRepo(
        ownerRepo,
        ['api', `repos/${ownerRepo}/pulls/${prNumber}/reviews/${pending.id}/comments?per_page=100`],
        { cwd: repoPath, timeoutMs: 5_000 },
      );
      if (commentsRes.ok && commentsRes.stdout.trim()) {
        try {
          const parsedComments = JSON.parse(commentsRes.stdout) as unknown;
          if (Array.isArray(parsedComments)) {
            commentCount = parsedComments.length;
          }
        } catch {
          // ignore non-critical comment count parse error
        }
      }
    }

    return {
      ...(typeof pending.id === 'number' ? { id: pending.id } : {}),
      ...(htmlUrl ? { htmlUrl } : {}),
      ...(typeof pending.commit_id === 'string' && pending.commit_id.trim()
        ? { commitId: pending.commit_id.trim() }
        : {}),
      ...(commentCount !== undefined ? { commentCount } : {}),
      filesUrl,
    };
  } catch {
    return { filesUrl };
  }
}

export async function getExistingPendingGitHubReview(
  repoPath: string,
  prNumber: number,
): Promise<GitHubPendingReviewStatus> {
  try {
    const ownerRepo = await resolveOwnerRepo(repoPath);
    const info = await findExistingPendingReview(repoPath, ownerRepo, prNumber, {
      includeCommentCount: true,
    });
    if (typeof info.id === 'number' && info.htmlUrl) {
      return {
        hasPending: true,
        review: {
          id: info.id,
          htmlUrl: info.htmlUrl,
          filesUrl: info.filesUrl,
          ...(info.commitId ? { commitId: info.commitId } : {}),
          ...(info.commentCount !== undefined ? { commentCount: info.commentCount } : {}),
        },
      };
    }
    return { hasPending: false };
  } catch (err: unknown) {
    return {
      hasPending: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function deletePendingGitHubReview(
  repoPath: string,
  prNumber: number,
  reviewId: number,
): Promise<GitHubDeletePendingReviewResult> {
  if (!Number.isInteger(reviewId) || reviewId <= 0) {
    return { deleted: false, error: 'Invalid GitHub review ID' };
  }
  try {
    const ownerRepo = await resolveOwnerRepo(repoPath);
    const res = await execGhForRepo(
      ownerRepo,
      [
        'api',
        `repos/${ownerRepo}/pulls/${prNumber}/reviews/${reviewId}`,
        '--method',
        'DELETE',
      ],
      { cwd: repoPath, timeoutMs: 12_000 },
    );
    if (!res.ok) {
      const details = extractGhApiErrorDetails(
        res.stdout,
        res.stderr,
        'Không thể xóa Pending Review trên GitHub',
      );
      return {
        deleted: false,
        reviewId,
        error: details.summary,
      };
    }
    return { deleted: true, reviewId };
  } catch (err: unknown) {
    return {
      deleted: false,
      reviewId,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const MAX_PR_COMMENT_IMAGE_BYTES = 5 * 1024 * 1024;

function decodePrCommentImage(encoded: unknown): { bytes: Buffer; extension: string } | null {
  if (typeof encoded !== 'string' || !encoded ||
      encoded.length > Math.ceil(MAX_PR_COMMENT_IMAGE_BYTES / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > MAX_PR_COMMENT_IMAGE_BYTES || bytes.toString('base64') !== encoded) return null;

  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return { bytes, extension: 'png' };
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return { bytes, extension: 'jpg' };
  const signature = bytes.toString('ascii', 0, 6);
  if (signature === 'GIF87a' || signature === 'GIF89a') return { bytes, extension: 'gif' };
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return { bytes, extension: 'webp' };
  }
  return null;
}

/** The supported gh attachment flow posts a conversation comment on the PR. */
export async function publishGitHubImageComment(
  run: ReviewRun,
  summaryBody: string,
  encodedImage: unknown
): Promise<GitHubPublishResult> {
  const fail = (error: string): GitHubPublishResult => ({
    success: false, postedComments: 0, skippedComments: 0, error,
  });
  if (run.pr.source !== 'github-pr' || !Number.isSafeInteger(run.pr.number) || !run.pr.number || run.pr.number < 1) {
    return fail('Lượt review này chưa liên kết với một PR GitHub.');
  }

  const prUrl = run.pr.url?.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?$/i);
  const slug = prUrl && extractStrictOwnerRepo('/' + prUrl[1]);
  if (!slug || Number(prUrl?.[2]) !== run.pr.number) {
    return fail('Chưa xác định được URL GitHub của PR. Hãy mở lại PR trước khi gửi ảnh.');
  }

  const image = decodePrCommentImage(encodedImage);
  if (!image) return fail('Chọn ảnh PNG, JPG, GIF hoặc WebP tối đa 5 MB.');
  const help = await safeExec('gh', ['pr', 'comment', '--help'], { cwd: run.repoPath });
  if (!help.ok || !help.stdout.includes('--attach')) {
    return fail('GitHub CLI chưa hỗ trợ đính kèm ảnh. Hãy cập nhật gh, hoặc bỏ ảnh để gửi comment.');
  }

  let dir: string | undefined;
  try {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-comment-'));
    const bodyPath = path.join(dir, 'comment.md');
    const imagePath = path.join(dir, `prism-evidence.${image.extension}`);
    await Promise.all([
      fs.writeFile(bodyPath, convertSuggestionFencesToCodeBlocks(summaryBody, ''), { mode: 0o600 }),
      fs.writeFile(imagePath, image.bytes, { mode: 0o600 }),
    ]);
    const auth = await resolveGhRepoAuth(slug);
    const result = await safeExec('gh', [
      'pr', 'comment', `https://github.com/${slug}/pull/${run.pr.number}`,
      '--body-file', bodyPath, '--attach', imagePath,
    ], { cwd: run.repoPath, timeoutMs: 75_000, env: auth.env });
    if (!result.ok) {
      return fail(result.killed
        ? 'GitHub chưa trả kết quả. Hãy kiểm tra PR trước khi gửi lại để tránh trùng comment.'
        : 'Không gửi được ảnh. Kiểm tra quyền push của tài khoản GitHub hoặc bỏ ảnh để gửi comment.');
    }
    const url = result.stdout.trim().match(/^https:\/\/github\.com\/[^\s]+#issuecomment-\d+$/m)?.[0];
    return { success: true, postedComments: 0, skippedComments: 0, reviewUrl: url ?? run.pr.url };
  } catch {
    return fail('Không thể chuẩn bị ảnh để gửi lên GitHub.');
  } finally {
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function publishGitHubReview(
  repoPath: string,
  prNumber: number,
  req: {
    mode: GitHubPublishMode;
    summaryBody: string;
    comments?: GitHubReviewCommentPayload[];
  },
  findings?: Finding[],
  existingComments?: GitHubReviewComment[],
  options?: {
    files?: ParsedFileDiff[];
    commitId?: string;
    ownerRepo?: string;
    allowSummaryOnly?: boolean;
  },
): Promise<GitHubPublishResult> {
  const rawComments: GitHubReviewCommentPayload[] = [];
  let skippedDuplicates = 0;

  if (Array.isArray(findings)) {
    const existing = existingComments ?? [];
    for (const finding of findings) {
      if (finding.shadow === true) continue;
      if (isDuplicateGitHubComment(finding, existing)) {
        skippedDuplicates++;
        continue;
      }
      rawComments.push(formatFindingForGitHubComment(finding));
    }
  } else if (Array.isArray(req.comments)) {
    for (const c of req.comments) {
      rawComments.push({
        path: normalizePosixRelPath(c.path),
        line: c.line,
        side: c.side,
        body: c.body,
        ...(c.start_line !== undefined ? { start_line: c.start_line } : {}),
        ...(c.start_side !== undefined ? { start_side: c.start_side } : {}),
      });
    }
  }

  // Validate every inline comment against actual PR diff hunks to prevent HTTP 422 batch rejection.
  // Comments outside valid diff hunks are safely moved into the review summary body.
  const hunkIndex =
    options?.files && options.files.length > 0 ? buildDiffHunkLineIndex(options.files) : null;
  const commentsToPost: GitHubReviewCommentPayload[] = [];
  const outOfDiffNotes: string[] = [];

  for (const comment of rawComments) {
    const check = validateCommentAgainstHunks(comment, hunkIndex);
    if (check.valid) {
      commentsToPost.push(check.normalized);
    } else {
      const loc = check.normalized.start_line
        ? `${check.normalized.path}:${check.normalized.start_line}-${check.normalized.line}`
        : `${check.normalized.path}:${check.normalized.line}`;
      const sanitizedBody = convertSuggestionFencesToCodeBlocks(
        check.normalized.body,
        check.normalized.path,
      );
      const condensedBody = sanitizedBody.replace(/\n{3,}/g, '\n\n').trim();
      outOfDiffNotes.push(`- **\`${loc}\`** (${check.normalized.side})\n\n  ${condensedBody.replace(/\n/g, '\n  ')}`);
    }
  }

  // Avoid submitting an empty review when the caller explicitly chose findings and 100% were duplicates
  if (
    Array.isArray(findings) &&
    findings.length > 0 &&
    commentsToPost.length === 0 &&
    outOfDiffNotes.length === 0 &&
    skippedDuplicates > 0 &&
    !options?.allowSummaryOnly
  ) {
    return {
      success: false,
      postedComments: 0,
      skippedComments: skippedDuplicates,
      skippedDuplicates,
      skippedOutOfDiff: 0,
      error: `Tất cả ${skippedDuplicates} nhận xét đã chọn đều đã tồn tại trên GitHub PR (bỏ qua trùng lặp). Không gửi review trống.`,
    };
  }

  const sanitizedSummaryBody = convertSuggestionFencesToCodeBlocks(req.summaryBody, '');
  const finalSummaryBody =
    outOfDiffNotes.length > 0
      ? [
          sanitizedSummaryBody.trim(),
          '',
          `### Additional Findings Outside Inline Diff Hunks (${outOfDiffNotes.length})`,
          '',
          ...outOfDiffNotes,
        ].join('\n')
      : sanitizedSummaryBody;

  try {
    const ownerRepo = options?.ownerRepo ?? await resolveOwnerRepo(repoPath);
    const endpoint = `repos/${ownerRepo}/pulls/${prNumber}/reviews`;

    const payload: Record<string, unknown> = {
      body: finalSummaryBody,
      comments: commentsToPost,
    };

    if (options?.commitId && /^[0-9a-f]{40}$/i.test(options.commitId.trim())) {
      payload.commit_id = options.commitId.trim();
    }

    // GitHub creates a PENDING draft review when `event` is omitted!
    if (req.mode === 'comment') {
      payload.event = 'COMMENT';
    } else if (req.mode === 'request-changes') {
      payload.event = 'REQUEST_CHANGES';
    } else if (req.mode === 'approve') {
      payload.event = 'APPROVE';
    }

    const res = await runGhApiWithStdin(repoPath, endpoint, JSON.stringify(payload), GH_API_PUBLISH_TIMEOUT_MS, ownerRepo);
    if (!res.ok) {
      const errorDetails = extractGhApiErrorDetails(
        res.stdout,
        res.stderr,
        'GitHub API review submission failed',
      );
      const friendlyErr = formatGitHubReviewPublishError(res, prNumber);
      const pendingInfo = /only have one pending review/i.test(errorDetails.rawCombined)
        ? await findExistingPendingReview(repoPath, ownerRepo, prNumber)
        : undefined;
      return {
        success: false,
        postedComments: 0,
        skippedComments: skippedDuplicates + outOfDiffNotes.length + commentsToPost.length,
        skippedDuplicates,
        skippedOutOfDiff: outOfDiffNotes.length,
        ...(pendingInfo?.htmlUrl ? { existingPendingReviewUrl: pendingInfo.htmlUrl } : {}),
        ...(pendingInfo?.filesUrl ? { existingPendingReviewFilesUrl: pendingInfo.filesUrl } : {}),
        ...(pendingInfo?.id !== undefined ? { existingPendingReviewId: pendingInfo.id } : {}),
        error: friendlyErr,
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
      skippedComments: skippedDuplicates + outOfDiffNotes.length,
      skippedDuplicates,
      skippedOutOfDiff: outOfDiffNotes.length,
    };
  } catch (err: unknown) {
    return {
      success: false,
      postedComments: 0,
      skippedComments: skippedDuplicates + outOfDiffNotes.length + commentsToPost.length,
      skippedDuplicates,
      skippedOutOfDiff: outOfDiffNotes.length,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
