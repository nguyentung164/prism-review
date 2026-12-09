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
  ParsedFileDiff,
  PrSummary,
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
}

async function safeExec(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; maxBuffer?: number; shell?: boolean } = {},
): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFile(cmd, args, {
      cwd: opts.cwd,
      timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBuffer: opts.maxBuffer ?? 10 * 1024 * 1024,
      env: process.env,
      windowsHide: true,
      ...(opts.shell ? { shell: true } : {}),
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
  headRefOid?: string;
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
): Promise<{ pr: PrSummary; rawDiff: string; headCommitSha?: string }> {
  if (typeof opts.prNumber === 'number') {
    const [viewRes, diffRes] = await Promise.all([
      safeExec(
        'gh',
        [
          'pr',
          'view',
          String(opts.prNumber),
          '--json',
          'number,title,author,baseRefName,headRefName,headRefOid,url,state,additions,deletions,changedFiles,updatedAt,labels',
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
        const localFallbackDiff = resolvedBase
          ? await safeExec(
              'git',
              [
                '-c',
                'core.quotepath=false',
                '-c',
                'diff.mnemonicPrefix=false',
                'diff',
                '--no-color',
                '--no-ext-diff',
                `${resolvedBase}...${prRef}`,
                '--',
              ],
              { cwd: repoPath, timeoutMs: 30_000, maxBuffer: DIFF_MAX_BUFFER },
            )
          : { ok: false, stdout: '', stderr: '' };

        if (localFallbackDiff.ok) {
          const cleanRawDiff = stripExcludedDiffSections(localFallbackDiff.stdout);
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

  // Try three-dot merge-base diff first for branches, fall back to two-dot diff (always with `--no-color`,
  // `--no-ext-diff`, `-c diff.mnemonicPrefix=false`, `-c core.quotepath=false`, and `--`)
  const commonDiffPrefix = [
    '-c',
    'core.quotepath=false',
    '-c',
    'diff.mnemonicPrefix=false',
    'diff',
    '--no-color',
    '--no-ext-diff',
  ];
  let diffRes = useCommitRange
    ? await safeExec('git', [...commonDiffPrefix, `${resolvedBaseRef}..${resolvedHeadRef}`, '--'], {
        cwd: repoPath,
        timeoutMs: 30_000,
        maxBuffer: DIFF_MAX_BUFFER,
      })
    : await safeExec('git', [...commonDiffPrefix, `${resolvedBaseRef}...${resolvedHeadRef}`, '--'], {
        cwd: repoPath,
        timeoutMs: 30_000,
        maxBuffer: DIFF_MAX_BUFFER,
      });

  if (!diffRes.ok) {
    diffRes = await safeExec('git', [...commonDiffPrefix, resolvedBaseRef, resolvedHeadRef, '--'], {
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

  const rawDiff = stripExcludedDiffSections(diffRes.stdout);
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
    labels: [isLocalBranch ? 'local-branch' : 'commit-range'],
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
  const ghView = await safeExec(
    'gh',
    ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'],
    { cwd: repoPath, timeoutMs: 8000 },
  );
  if (ghView.ok && ghView.stdout.trim().includes('/')) {
    return ghView.stdout.trim();
  }
  return githubSlug;
}

function runGhApiWithStdin(
  repoPath: string,
  endpoint: string,
  payloadJson: string,
  timeoutMs: number = GH_API_PUBLISH_TIMEOUT_MS,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const child = spawn('gh', ['api', endpoint, '--method', 'POST', '--input', '-'], {
      cwd: repoPath,
      env: process.env,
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

    const gqlRes = await safeExec('gh', args, { cwd: repoPath, timeoutMs: 12_000 });
    if (!gqlRes.ok || !gqlRes.stdout.trim()) {
      gqlError = gqlRes.stderr.trim() || gqlRes.stdout.trim() || 'gh api graphql failed';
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
  const restRes = await safeExec(
    'gh',
    ['api', `repos/${ownerRepo}/pulls/${prNumber}/comments?per_page=100`],
    { cwd: repoPath, timeoutMs: 12_000 },
  );

  if (!restRes.ok || !restRes.stdout.trim()) {
    const restErr = restRes.stderr.trim() || restRes.stdout.trim() || 'gh api REST comments failed';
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
  options?: {
    files?: ParsedFileDiff[];
    commitId?: string;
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
    skippedDuplicates > 0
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
    const ownerRepo = await resolveOwnerRepo(repoPath);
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
    }

    const res = await runGhApiWithStdin(repoPath, endpoint, JSON.stringify(payload));
    if (!res.ok) {
      const rawErr = res.stderr.trim() || res.stdout.trim() || 'GitHub API review submission failed';
      const friendlyErr = /only have one pending review/i.test(rawErr)
        ? `PR #${prNumber} đã có sẵn một Pending Draft Review trên GitHub. Hãy mở PR trên GitHub để hoàn tất/xóa bản nháp đó, hoặc chuyển sang chế độ Comment / Request Changes.`
        : rawErr;
      return {
        success: false,
        postedComments: 0,
        skippedComments: skippedDuplicates + outOfDiffNotes.length + commentsToPost.length,
        skippedDuplicates,
        skippedOutOfDiff: outOfDiffNotes.length,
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
