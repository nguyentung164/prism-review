import { execFile as execFileCb, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  CleanupWorkspacesResponse,
  DeleteIsolatedWorkspaceResponse,
  IsolatedPrWorkspace,
  ListIsolatedWorkspacesResponse,
  PrepareIsolatedWorkspaceRequest,
  PrepareIsolatedWorkspaceResponse,
  PrSummary,
  RemoteRepoInspectResponse,
  WorkspaceMirrorSummary,
} from '@prism/shared';
import { parseGitHubSlugFromRemote } from './github.js';
import {
  buildGhAuthEnv,
  forgetGhAccountForRepo,
  getCachedGhAccountForRepo,
  getGhTokenForAccount,
  isGhAuthOrNotFoundError,
  listGhAccounts,
  normalizeGhHost,
  rememberGhAccountForRepo,
  resolveGhRepoAuth,
  runWithGhRepoAuth,
} from './gh-auth.js';
import {
  detectWorkspaceCommandPresets,
  type WorkspaceRunnerManager,
} from './workspace-runner.js';

const execFile = promisify(execFileCb);

const GIT_DEFAULT_TIMEOUT_MS = 25_000;
const GIT_CLONE_TIMEOUT_MS = 300_000;
const GH_TIMEOUT_MS = 15_000;
const DIR_SIZE_MAX_ENTRIES = 60_000;

interface StoredWorkspaceRecord {
  id: string;
  kind: 'remote-pr' | 'local-pr';
  repoName: string;
  remoteUrl?: string;
  githubSlug?: string;
  sourceRepoPath?: string;
  mirrorId?: string;
  mirrorPath?: string;
  workspacePath: string;
  prNumber?: number;
  prTitle?: string;
  baseRef: string;
  headRef: string;
  headCommitSha?: string;
  createdAt: string;
  lastUsedAt: string;
  runIds: string[];
}

interface StoredMirrorRecord {
  id: string;
  repoName: string;
  remoteUrl: string;
  githubSlug?: string;
  mirrorPath: string;
  createdAt: string;
  updatedAt: string;
}

interface WorkspaceRegistryFile {
  version: 1;
  workspaces: StoredWorkspaceRecord[];
  mirrors: StoredMirrorRecord[];
}

export interface ParsedRemoteRepoInput {
  remoteUrl: string;
  repoName: string;
  host: string;
  githubSlug?: string;
  requestedPrNumber?: number;
  requestedBranch?: string;
  isGitLab?: boolean;
  isFileRemote?: boolean;
}

interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

const inFlightMirrorLocks = new Map<string, Promise<unknown>>();
const inFlightWorkspaceLocks = new Map<string, Promise<unknown>>();

async function withKeyLock<T>(
  map: Map<string, Promise<unknown>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = map.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const chained = prev.then(() => gate);
  map.set(key, chained);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (map.get(key) === chained) {
      map.delete(key);
    }
  }
}

export function getWorkspacesRootDir(): string {
  const override = process.env.PRISM_WORKSPACES_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.prism-review', 'workspaces');
}

function getMirrorsDir(): string {
  return path.join(getWorkspacesRootDir(), '_mirrors');
}

function getPrFoldersDir(): string {
  return path.join(getWorkspacesRootDir(), 'prs');
}

function getShortPrFoldersFallbackDir(): string {
  const override = process.env.PRISM_WORKSPACES_DIR?.trim();
  if (override) {
    return path.join(path.resolve(override), 'p');
  }
  // Compact PrismReview-owned fallback root (~21 chars shorter than ~/.prism-review/workspaces/prs)
  // used automatically if a repo hits OS path-length limits during worktree checkout.
  return path.join(os.homedir(), '.prism-prs');
}

function isAllowedPrWorkspacePath(candidatePath: string): boolean {
  return (
    isStrictlyInside(candidatePath, getPrFoldersDir()) ||
    isStrictlyInside(candidatePath, getShortPrFoldersFallbackDir())
  );
}

function getRegistryPath(): string {
  return path.join(getWorkspacesRootDir(), 'registry.json');
}

function stripWindowsVerbatimPrefix(p: string): string {
  return process.platform === 'win32' ? p.replace(/^\\\\\?\\([A-Za-z]:\\)/, '$1') : p;
}

function realpathNativeSync(target: string): string {
  const fn =
    typeof fsSync.realpathSync.native === 'function'
      ? fsSync.realpathSync.native
      : fsSync.realpathSync;
  return stripWindowsVerbatimPrefix(fn(target));
}

function canonicalizePathBestEffort(rawPath: string): string {
  const abs = stripWindowsVerbatimPrefix(path.resolve(rawPath));
  try {
    return realpathNativeSync(abs);
  } catch {
    const tail: string[] = [];
    let cursor = abs;
    while (cursor !== path.dirname(cursor)) {
      tail.unshift(path.basename(cursor));
      cursor = path.dirname(cursor);
      try {
        const ancestorReal = realpathNativeSync(cursor);
        return path.join(ancestorReal, ...tail);
      } catch {
        // continue walking up
      }
    }
    return abs;
  }
}

function isStrictlyInside(candidatePath: string, parentDir: string): boolean {
  let normParent = canonicalizePathBestEffort(parentDir);
  let normCandidate = canonicalizePathBestEffort(candidatePath);
  if (process.platform === 'win32') {
    normParent = normParent.toLowerCase();
    normCandidate = normCandidate.toLowerCase();
  }
  const rel = path.relative(normParent, normCandidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function sanitizeSlug(input: string, maxLen = 64): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  const trimmed = cleaned.slice(0, maxLen).replace(/-+$/, '');
  return trimmed || 'workspace';
}

function assertSafeRef(rawRef: string, label: string): string {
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

async function execCmd(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<ExecResult> {
  // Always enable Git longpaths support so Windows/deep enterprise repos (>260 char paths)
  // never fail with "Filename too long" during worktree checkout, status, diff, or removal.
  const effectiveArgs =
    cmd === 'git' && args[0] !== '--version' && !args.includes('core.longpaths=true')
      ? ['-c', 'core.longpaths=true', ...args]
      : args;
  const timeoutMs = opts.timeoutMs ?? GIT_DEFAULT_TIMEOUT_MS;
  const maxBuffer = opts.maxBuffer ?? 20 * 1024 * 1024;
  const effectiveEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(opts.env ?? {}),
    GIT_TERMINAL_PROMPT: '0',
  };
  // Use process-group-isolated spawn for long git/gh network commands so a timeout kills
  // git-remote-https / index-pack grandchildren cleanly instead of leaving orphans.
  if (timeoutMs >= 60_000) {
    return new Promise<ExecResult>((resolve) => {
      const child = spawn(cmd, effectiveArgs, {
        cwd: opts.cwd,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: effectiveEnv,
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let totalBytes = 0;
      let timedOut = false;
      let settled = false;

      const finish = (ok: boolean, extraErr?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const stdout = Buffer.concat(outChunks).toString('utf8');
        const stderr = Buffer.concat(errChunks).toString('utf8') + (extraErr ? `\n${extraErr}` : '');
        resolve({ ok, stdout, stderr });
      };

      const killTree = () => {
        if (!child.pid) return;
        if (process.platform === 'win32') {
          void execFile('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
            windowsHide: true,
            timeout: 4000,
          }).catch(() => {});
        } else {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
        finish(false, `Command timed out after ${Math.round(timeoutMs / 1000)}s`);
      }, timeoutMs);

      child.stdout?.on('data', (chunk: Buffer) => {
        if (totalBytes < maxBuffer) {
          outChunks.push(chunk);
          totalBytes += chunk.length;
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (totalBytes < maxBuffer) {
          errChunks.push(chunk);
          totalBytes += chunk.length;
        }
      });
      child.on('error', (err) => finish(false, err.message));
      child.on('close', (code) => {
        if (!timedOut) {
          finish(code === 0);
        }
      });
    });
  }

  try {
    const { stdout, stderr } = await execFile(cmd, effectiveArgs, {
      cwd: opts.cwd,
      timeout: timeoutMs,
      maxBuffer,
      windowsHide: true,
      env: effectiveEnv,
    });
    return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: typeof e?.stdout === 'string' ? e.stdout : '',
      stderr: typeof e?.stderr === 'string' ? e.stderr : (e?.message ?? ''),
    };
  }
}

function buildGhGitCredArgs(rawHost?: string): string[] {
  const host = normalizeGhHost(rawHost);
  return [
    '-c',
    'credential.helper=',
    '-c',
    `credential.https://${host}.helper=`,
    '-c',
    `credential.https://${host}.username=`,
    '-c',
    'credential.helper=!gh auth git-credential',
  ];
}

function isGitAuthOrNotFoundError(stderr: string): boolean {
  return /authentication|could not read username|could not read password|repository not found|403|401|terminal prompts disabled/i.test(
    stderr,
  );
}

async function execGitRemote(
  args: string[],
  opts: {
    cwd?: string;
    timeoutMs?: number;
    useGhCredFallback?: boolean;
    githubSlug?: string;
    host?: string;
    ghEnv?: NodeJS.ProcessEnv;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ExecResult> {
  // Run repo-less remote commands (ls-remote, clone) from a neutral directory outside the
  // engine's own git repo so unrelated `.git/config` or `includeIf` credential rules never leak.
  const effectiveCwd = opts.cwd ?? (args[0] === '-C' ? undefined : os.tmpdir());
  const host = normalizeGhHost(opts.host);
  const ghCredArgs = buildGhGitCredArgs(host);
  const baseArgs = ['-c', 'protocol.ext.allow=never', ...args];
  const triedLogins = new Set<string>();

  if (opts.ghEnv) {
    const explicitRes = await execCmd(
      'git',
      ['-c', 'protocol.ext.allow=never', ...ghCredArgs, ...args],
      {
        cwd: effectiveCwd,
        timeoutMs: opts.timeoutMs,
        env: { ...(opts.env ?? {}), ...opts.ghEnv },
      },
    );
    if (explicitRes.ok || !isGitAuthOrNotFoundError(explicitRes.stderr)) {
      return explicitRes;
    }
  }

  if (opts.useGhCredFallback && opts.githubSlug && !opts.ghEnv) {
    const cachedLogin = getCachedGhAccountForRepo(opts.githubSlug, host);
    if (cachedLogin) {
      const cachedToken = await getGhTokenForAccount(host, cachedLogin);
      if (cachedToken) {
        triedLogins.add(cachedLogin.toLowerCase());
        const cachedEnv = buildGhAuthEnv(host, cachedToken);
        const cachedRes = await execCmd(
          'git',
          ['-c', 'protocol.ext.allow=never', ...ghCredArgs, ...args],
          {
            cwd: effectiveCwd,
            timeoutMs: opts.timeoutMs,
            env: { ...(opts.env ?? {}), ...(cachedEnv ?? {}) },
          },
        );
        if (cachedRes.ok) {
          return cachedRes;
        }
        if (!isGitAuthOrNotFoundError(cachedRes.stderr)) {
          return cachedRes;
        }
        forgetGhAccountForRepo(opts.githubSlug, host);
      }
    }
  }

  const res = await execCmd('git', baseArgs, {
    cwd: effectiveCwd,
    timeoutMs: opts.timeoutMs,
    env: opts.env,
  });
  if (res.ok || !opts.useGhCredFallback) {
    return res;
  }
  if (!isGitAuthOrNotFoundError(res.stderr)) return res;

  // Retry once with active GitHub CLI git-credential helper (clearing system keychain + host-specific helpers/usernames)
  const ghRetry = await execCmd(
    'git',
    ['-c', 'protocol.ext.allow=never', ...ghCredArgs, ...args],
    {
      cwd: effectiveCwd,
      timeoutMs: opts.timeoutMs,
      env: opts.env,
    },
  );
  if (ghRetry.ok) {
    return ghRetry;
  }

  // Multi-account fallback: try other logged-in `gh` accounts for this GitHub host
  if (opts.githubSlug) {
    const accounts = await listGhAccounts(host);
    const hasExplicitEnvToken = Boolean(
      process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_ENTERPRISE_TOKEN,
    );
    if (!hasExplicitEnvToken) {
      const activeAcc = accounts.find((a) => a.active);
      if (activeAcc) {
        triedLogins.add(activeAcc.login.toLowerCase());
      }
    }
    for (const acc of accounts) {
      const lower = acc.login.toLowerCase();
      if (triedLogins.has(lower)) continue;
      triedLogins.add(lower);

      const token = await getGhTokenForAccount(host, acc.login);
      if (!token) continue;
      const accEnv = buildGhAuthEnv(host, token);
      const accRetry = await execCmd(
        'git',
        ['-c', 'protocol.ext.allow=never', ...ghCredArgs, ...args],
        {
          cwd: effectiveCwd,
          timeoutMs: opts.timeoutMs,
          env: { ...(opts.env ?? {}), ...(accEnv ?? {}) },
        },
      );
      if (accRetry.ok) {
        rememberGhAccountForRepo(opts.githubSlug, host, acc.login);
        return accRetry;
      }
    }
  }

  return res;
}

/**
 * Determine whether a user-entered string looks like a remote Git/GitHub URL or `owner/repo` shorthand
 * (as opposed to a local filesystem path).
 */
export function looksLikeRemoteRepoInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^(?:https?|ssh):\/\//i.test(trimmed)) return true;
  if (/^git@[^:\s]+:[^\s]+$/i.test(trimmed)) return true;
  if (/^file:\/\//i.test(trimmed) && process.env.PRISM_ALLOW_FILE_REMOTE === '1') return true;
  // Reject obvious local paths
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('~') ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return false;
  }
  // GitHub `owner/repo` shorthand (strictly 2 segments, no spaces)
  if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:#\d+)?$/.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * Parse and strictly validate a remote Git repository URL, GitHub PR URL, SSH URL, or `owner/repo` shorthand.
 */
export function parseRemoteRepoInput(raw: string): ParsedRemoteRepoInput {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Vui lòng nhập đường dẫn Git repository hoặc link PR.');
  }
  if (trimmed.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('URL repository không hợp lệ (chứa khoảng trắng hoặc ký tự điều khiển).');
  }
  if (/^(?:ext|fd|http::|https::|javascript|data):/i.test(trimmed)) {
    throw new Error('Giao thức URL không được hỗ trợ vì lý do bảo mật.');
  }

  // Optional test-only file:// support (gated strictly behind PRISM_ALLOW_FILE_REMOTE=1)
  if (/^file:\/\//i.test(trimmed)) {
    if (process.env.PRISM_ALLOW_FILE_REMOTE !== '1') {
      throw new Error('Không hỗ trợ giao thức file:// cho Remote URL — hãy chọn thư mục local trực tiếp.');
    }
    const parsed = new URL(trimmed);
    const repoBase = path.basename(decodeURIComponent(parsed.pathname)).replace(/\.git$/i, '') || 'local-remote';
    return {
      remoteUrl: trimmed,
      repoName: repoBase,
      host: 'file-local',
      isFileRemote: true,
    };
  }

  // 1. GitHub shorthand `owner/repo` or `owner/repo#123`
  const shorthandMatch = trimmed.match(/^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:#(\d+))?$/);
  if (shorthandMatch) {
    const [, owner, repo, prStr] = shorthandMatch;
    if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
      throw new Error('Tên owner/repo không hợp lệ.');
    }
    const slug = `${owner}/${repo}`;
    return {
      remoteUrl: `https://github.com/${slug}.git`,
      repoName: slug,
      host: 'github.com',
      githubSlug: slug,
      ...(prStr ? { requestedPrNumber: Number(prStr) } : {}),
    };
  }

  // 2. SCP-style SSH URL: git@github.com:owner/repo.git
  const scpMatch = trimmed.match(/^([A-Za-z0-9._-]+)@([A-Za-z0-9._-]+):(.+)$/);
  if (scpMatch) {
    const [, , hostRaw, pathRaw] = scpMatch;
    const host = hostRaw.toLowerCase();
    const cleanedPath = pathRaw.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
    if (!cleanedPath || cleanedPath.includes('..')) {
      throw new Error('Đường dẫn SSH repository không hợp lệ.');
    }
    const githubSlug = parseGitHubSlugFromRemote(trimmed);
    const parts = cleanedPath.split('/').filter(Boolean);
    const repoName = githubSlug ?? (parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : parts[0] ?? 'repo');
    return {
      remoteUrl: trimmed.endsWith('.git') ? trimmed : `${trimmed}.git`,
      repoName,
      host,
      ...(githubSlug ? { githubSlug } : {}),
      isGitLab: host.includes('gitlab'),
    };
  }

  // 3. Standard URL: https://..., http://..., ssh://...
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('URL repository không hợp lệ. Ví dụ: https://github.com/owner/repo hoặc https://github.com/owner/repo/pull/123');
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'https:' && protocol !== 'http:' && protocol !== 'ssh:') {
    throw new Error(`Giao thức "${parsed.protocol}" không được hỗ trợ. Chỉ chấp nhận https://, http:// hoặc ssh://.`);
  }
  if (!parsed.hostname) {
    throw new Error('URL thiếu tên máy chủ (hostname).');
  }

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname
    .split('/')
    .map((s) => decodeURIComponent(s))
    .filter(Boolean);

  if (segments.length < 2) {
    throw new Error('URL repository cần có dạng https://<host>/<owner>/<repo>.');
  }
  if (segments.some((s) => s === '.' || s === '..')) {
    throw new Error('URL chứa đường dẫn không hợp lệ.');
  }

  let requestedPrNumber: number | undefined;
  let requestedBranch: string | undefined;
  let repoSegments = segments;
  const isGitLab = host.includes('gitlab');

  // GitHub PR / tree / blob / compare URLs: /owner/repo/pull/123(/files)
  const ghLike =
    host === 'github.com' ||
    host === 'www.github.com' ||
    host.endsWith('.ghe.com') ||
    Boolean(process.env.GH_HOST && host === process.env.GH_HOST.trim().toLowerCase());

  if (ghLike) {
    const owner = segments[0];
    const repo = segments[1].replace(/\.git$/i, '');
    repoSegments = [owner, repo];

    if (segments[2] === 'pull' && segments[3] && /^\d+$/.test(segments[3])) {
      requestedPrNumber = Number(segments[3]);
    } else if (segments[2] === 'tree' && segments.length >= 4) {
      requestedBranch = segments.slice(3).join('/');
    }

    const slug = `${owner}/${repo}`;
    const portSuffix = parsed.port ? `:${parsed.port}` : '';
    const canonicalHost = host === 'www.github.com' ? 'github.com' : host;
    const remoteUrl =
      protocol === 'ssh:'
        ? `${protocol}//${parsed.username ? `${parsed.username}@` : ''}${canonicalHost}${portSuffix}/${slug}.git`
        : `${protocol}//${canonicalHost}${portSuffix}/${slug}.git`;

    return {
      remoteUrl,
      repoName: slug,
      host: canonicalHost,
      githubSlug: slug,
      ...(requestedPrNumber ? { requestedPrNumber } : {}),
      ...(requestedBranch ? { requestedBranch } : {}),
    };
  }

  // GitLab MR URL: /group(/subgroup)/repo/-/merge_requests/123
  const dashIdx = segments.indexOf('-');
  if (dashIdx >= 2) {
    repoSegments = segments.slice(0, dashIdx);
    if (
      segments[dashIdx + 1] === 'merge_requests' &&
      segments[dashIdx + 2] &&
      /^\d+$/.test(segments[dashIdx + 2])
    ) {
      requestedPrNumber = Number(segments[dashIdx + 2]);
    } else if (segments[dashIdx + 1] === 'tree' && segments.length > dashIdx + 2) {
      requestedBranch = segments.slice(dashIdx + 2).join('/');
    }
  } else {
    repoSegments = segments.map((s, idx) => (idx === segments.length - 1 ? s.replace(/\.git$/i, '') : s));
  }

  const repoPathJoined = repoSegments.join('/');
  const portSuffix = parsed.port ? `:${parsed.port}` : '';
  const authPart = protocol === 'ssh:' && parsed.username ? `${parsed.username}@` : '';
  const remoteUrl = `${protocol}//${authPart}${host}${portSuffix}/${repoPathJoined}.git`;
  const repoName =
    repoSegments.length >= 2
      ? `${repoSegments[repoSegments.length - 2]}/${repoSegments[repoSegments.length - 1]}`
      : repoSegments[0] ?? 'repo';

  return {
    remoteUrl,
    repoName,
    host,
    ...(requestedPrNumber ? { requestedPrNumber } : {}),
    ...(requestedBranch ? { requestedBranch } : {}),
    isGitLab,
  };
}

async function readRegistry(): Promise<WorkspaceRegistryFile> {
  const regPath = getRegistryPath();
  try {
    const raw = await fs.readFile(regPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<WorkspaceRegistryFile>;
    return {
      version: 1,
      workspaces: Array.isArray(parsed.workspaces) ? parsed.workspaces : [],
      mirrors: Array.isArray(parsed.mirrors) ? parsed.mirrors : [],
    };
  } catch {
    return { version: 1, workspaces: [], mirrors: [] };
  }
}

async function writeRegistry(reg: WorkspaceRegistryFile): Promise<void> {
  const rootDir = getWorkspacesRootDir();
  await fs.mkdir(rootDir, { recursive: true });
  const regPath = getRegistryPath();
  const tmpPath = `${regPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(reg, null, 2), 'utf8');
  await fs.rename(tmpPath, regPath);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function computeDirectorySizeBytes(dirPath: string): Promise<number> {
  let total = 0;
  let seen = 0;
  const queue: string[] = [dirPath];

  while (queue.length > 0 && seen < DIR_SIZE_MAX_ENTRIES) {
    const current = queue.pop()!;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (seen >= DIR_SIZE_MAX_ENTRIES) break;
      seen++;
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        queue.push(full);
      } else if (entry.isFile()) {
        try {
          const st = await fs.stat(full);
          total += st.size;
        } catch {
          // ignore transient files
        }
      }
    }
  }
  return total;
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

function mapGhPr(raw: GhPrRaw): PrSummary {
  return {
    id: `pr-${raw.number}`,
    source: 'github-pr',
    number: raw.number,
    title: raw.title || `PR #${raw.number}`,
    author: raw.author?.login ?? raw.author?.name ?? 'unknown',
    baseRef: raw.baseRefName || 'main',
    headRef: raw.headRefName || `pr-${raw.number}`,
    url: raw.url,
    state: raw.state ?? 'OPEN',
    additions: raw.additions ?? 0,
    deletions: raw.deletions ?? 0,
    changedFiles: raw.changedFiles ?? 0,
    updatedAt: raw.updatedAt ?? new Date().toISOString(),
    labels: (raw.labels ?? []).map((l) => l.name).filter(Boolean),
  };
}

function makeMirrorId(parsed: ParsedRemoteRepoInput): string {
  const key = parsed.githubSlug
    ? `${parsed.host}--${parsed.githubSlug}`
    : `${parsed.host}--${parsed.repoName}--${crypto.createHash('sha1').update(parsed.remoteUrl).digest('hex').slice(0, 8)}`;
  return sanitizeSlug(key, 80);
}

export function makeWorkspaceId(opts: {
  repoName: string;
  prNumber?: number;
  headRef?: string;
  scopeKey: string;
}): string {
  // Keep folder names compact so deeply nested enterprise repos (e.g. Java/Doma2/Maven)
  // retain maximum path-length headroom on Windows (MAX_PATH=260) and macOS/Linux alike.
  const shortRepo = opts.repoName.split('/').filter(Boolean).pop() ?? opts.repoName;
  const repoSlug = sanitizeSlug(shortRepo, 20);
  const targetSlug =
    typeof opts.prNumber === 'number'
      ? `pr-${opts.prNumber}`
      : `br-${sanitizeSlug(opts.headRef || 'head', 14)}`;
  const stableTargetKey =
    typeof opts.prNumber === 'number' ? `pr-${opts.prNumber}` : `branch-${opts.headRef || 'head'}`;
  const hash = crypto
    .createHash('sha1')
    .update(`${opts.scopeKey}::${stableTargetKey}`)
    .digest('hex')
    .slice(0, 6);
  return `${repoSlug}--${targetSlug}-${hash}`;
}

export function isFilenameTooLongError(stderr: string): boolean {
  return /filename too long|file name too long|enametoolong|path too long/i.test(stderr);
}

export function formatGitWorktreeError(rawStderr: string): string {
  const normalized = rawStderr
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !/^(?:Updating|Checking out|Filtering|Resolving|Receiving|Counting|Compressing)\s+(?:files|content|deltas|objects):/i.test(
          line,
        ) &&
        !/^Preparing worktree\b/i.test(line),
    );

  if (isFilenameTooLongError(rawStderr)) {
    const pathMatches = Array.from(
      rawStderr.matchAll(/(?:unable to create file|cannot create directory at)\s+'?([^':\r\n]+)'?/gi),
    ).map((m) => m[1]?.trim()).filter(Boolean) as string[];
    const countLabel =
      pathMatches.length > 1 ? `${pathMatches.length} file/thư mục` : 'một số file';
    const samplePart = pathMatches[0] ? ` (vd: ${pathMatches[0]})` : '';
    return `Đường dẫn file trong repo quá dài (${countLabel} vượt giới hạn hệ điều hành — Filename too long${samplePart}). Hãy bật Git longpaths ("git config --global core.longpaths true") hoặc cấu hình thư mục PR ngắn hơn qua biến môi trường PRISM_WORKSPACES_DIR.`;
  }

  const important = normalized.filter((line) => /^(?:fatal|error):/i.test(line));
  const picked = (important.length > 0 ? important : normalized).slice(0, 4).join(' · ');
  const summary = picked || rawStderr.trim() || 'git worktree add failed';
  return summary.length > 520 ? `${summary.slice(0, 517)}...` : summary;
}

async function cleanupFailedWorktree(gitOwnerDir: string, candidatePath: string): Promise<void> {
  await execCmd('git', ['-C', gitOwnerDir, 'worktree', 'remove', '--force', candidatePath], {
    timeoutMs: 20_000,
  }).catch(() => {});
  if (await pathExists(candidatePath)) {
    await fs.rm(candidatePath, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 }).catch(() => {});
  }
  await execCmd('git', ['-C', gitOwnerDir, 'worktree', 'prune'], { timeoutMs: 15_000 }).catch(() => {});
}

async function hydrateWorkspace(
  rec: StoredWorkspaceRecord,
  runner?: WorkspaceRunnerManager,
  opts: { includeSize?: boolean; includePresets?: boolean } = {},
): Promise<IsolatedPrWorkspace> {
  const existsOnDisk = await pathExists(rec.workspacePath);
  const [sizeBytes, commandPresets] = await Promise.all([
    existsOnDisk && opts.includeSize ? computeDirectorySizeBytes(rec.workspacePath) : Promise.resolve(undefined),
    existsOnDisk && opts.includePresets ? detectWorkspaceCommandPresets(rec.workspacePath) : Promise.resolve(undefined),
  ]);
  const processes = runner ? runner.listProcesses(rec.id) : undefined;
  return {
    id: rec.id,
    kind: rec.kind,
    repoName: rec.repoName,
    ...(rec.remoteUrl ? { remoteUrl: rec.remoteUrl } : {}),
    ...(rec.githubSlug ? { githubSlug: rec.githubSlug } : {}),
    ...(rec.sourceRepoPath ? { sourceRepoPath: rec.sourceRepoPath } : {}),
    ...(rec.mirrorPath ? { mirrorPath: rec.mirrorPath } : {}),
    workspacePath: rec.workspacePath,
    ...(typeof rec.prNumber === 'number' ? { prNumber: rec.prNumber } : {}),
    ...(rec.prTitle ? { prTitle: rec.prTitle } : {}),
    baseRef: rec.baseRef,
    headRef: rec.headRef,
    ...(rec.headCommitSha ? { headCommitSha: rec.headCommitSha } : {}),
    createdAt: rec.createdAt,
    lastUsedAt: rec.lastUsedAt,
    runIds: [...rec.runIds],
    existsOnDisk,
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    ...(commandPresets !== undefined ? { commandPresets } : {}),
    ...(processes !== undefined ? { processes } : {}),
  };
}

/**
 * Quickly inspect a remote Git/GitHub repository URL without waiting for a full clone:
 * lists open GitHub PRs (via `gh`), remote branches (via `git ls-remote`), default branch,
 * and any existing isolated PR folders for that repository.
 */
export async function inspectRemoteRepo(
  rawUrl: string,
  runner?: WorkspaceRunnerManager,
): Promise<RemoteRepoInspectResponse> {
  const parsed = parseRemoteRepoInput(rawUrl);
  const mirrorId = makeMirrorId(parsed);
  const expectedMirrorPath = path.join(getMirrorsDir(), `${mirrorId}.git`);

  const [ghListWrapped, ghSingleWrapped, initialLsRemoteRes, mirrorCached, registry] = await Promise.all([
    parsed.githubSlug
      ? runWithGhRepoAuth({
          githubSlug: parsed.githubSlug,
          host: parsed.host,
          runner: (env) =>
            execCmd(
              'gh',
              [
                'pr',
                'list',
                '--repo',
                parsed.githubSlug!,
                '--state',
                'open',
                '--limit',
                '30',
                '--json',
                'number,title,author,baseRefName,headRefName,headRefOid,url,state,additions,deletions,changedFiles,updatedAt,labels',
              ],
              { cwd: os.tmpdir(), timeoutMs: GH_TIMEOUT_MS, env },
            ),
        })
      : Promise.resolve({ result: { ok: false, stdout: '', stderr: '' } as ExecResult, account: undefined, token: undefined }),
    parsed.githubSlug && typeof parsed.requestedPrNumber === 'number'
      ? runWithGhRepoAuth({
          githubSlug: parsed.githubSlug,
          host: parsed.host,
          runner: (env) =>
            execCmd(
              'gh',
              [
                'pr',
                'view',
                String(parsed.requestedPrNumber),
                '--repo',
                parsed.githubSlug!,
                '--json',
                'number,title,author,baseRefName,headRefName,headRefOid,url,state,additions,deletions,changedFiles,updatedAt,labels',
              ],
              { cwd: os.tmpdir(), timeoutMs: GH_TIMEOUT_MS, env },
            ),
        })
      : Promise.resolve({ result: { ok: false, stdout: '', stderr: '' } as ExecResult, account: undefined, token: undefined }),
    execGitRemote(['ls-remote', '--symref', '--heads', parsed.remoteUrl], {
      timeoutMs: GIT_DEFAULT_TIMEOUT_MS,
      useGhCredFallback: Boolean(parsed.githubSlug),
      githubSlug: parsed.githubSlug,
      host: parsed.host,
    }),
    pathExists(expectedMirrorPath),
    readRegistry(),
  ]);

  const ghListRes = ghListWrapped.result;
  const ghSingleRes = ghSingleWrapped.result;
  let lsRemoteRes = initialLsRemoteRes;
  const resolvedGhToken = ghListWrapped.token ?? ghSingleWrapped.token;
  const resolvedGhEnv = resolvedGhToken ? buildGhAuthEnv(parsed.host, resolvedGhToken) : undefined;
  let effectiveRemoteUrl = parsed.remoteUrl;

  // If HTTPS ls-remote failed for a GitHub repo (even after multi-account gh fallback),
  // try non-interactive SSH fallback (useful for SSH-only org setups).
  if (!lsRemoteRes.ok && parsed.githubSlug && parsed.remoteUrl.startsWith('https://')) {
    const sshUrl = `git@${parsed.host}:${parsed.githubSlug}.git`;
    const sshLs = await execGitRemote(['ls-remote', '--symref', '--heads', sshUrl], {
      timeoutMs: GIT_DEFAULT_TIMEOUT_MS,
      env: { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' },
    });
    if (sshLs.ok) {
      lsRemoteRes = sshLs;
      effectiveRemoteUrl = sshUrl;
    }
  }

  let defaultBranch = 'main';
  const branches: string[] = [];

  if (lsRemoteRes.ok) {
    for (const line of lsRemoteRes.stdout.split(/\r?\n/)) {
      const symMatch = line.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/);
      if (symMatch?.[1]) {
        defaultBranch = symMatch[1];
        continue;
      }
      const headMatch = line.match(/^[0-9a-f]{40}\s+refs\/heads\/(.+)$/i);
      if (headMatch?.[1]) {
        branches.push(headMatch[1].trim());
      }
    }
    if (branches.length > 0 && !branches.includes(defaultBranch)) {
      defaultBranch =
        branches.find((b) => b === 'main' || b === 'master' || b === 'dev' || b === 'develop') ??
        branches[0];
    }
  } else if (parsed.githubSlug) {
    // Fallback for private GitHub repos where git ls-remote auth differs from gh CLI session
    const [repoMetaWrapped, branchesApiWrapped] = await Promise.all([
      runWithGhRepoAuth({
        githubSlug: parsed.githubSlug,
        host: parsed.host,
        runner: (env) =>
          execCmd('gh', ['api', `repos/${parsed.githubSlug!}`, '--jq', '.default_branch'], {
            cwd: os.tmpdir(),
            timeoutMs: GH_TIMEOUT_MS,
            env: env ?? resolvedGhEnv,
          }),
      }),
      runWithGhRepoAuth({
        githubSlug: parsed.githubSlug,
        host: parsed.host,
        runner: (env) =>
          execCmd(
            'gh',
            ['api', `repos/${parsed.githubSlug!}/branches?per_page=100`, '--jq', '.[].name'],
            { cwd: os.tmpdir(), timeoutMs: GH_TIMEOUT_MS, env: env ?? resolvedGhEnv },
          ),
      }),
    ]);
    const repoMetaRes = repoMetaWrapped.result;
    const branchesApiRes = branchesApiWrapped.result;
    if (repoMetaRes.ok && repoMetaRes.stdout.trim()) {
      defaultBranch = repoMetaRes.stdout.trim();
    }
    if (branchesApiRes.ok && branchesApiRes.stdout.trim()) {
      for (const b of branchesApiRes.stdout.split(/\r?\n/)) {
        const trimmed = b.trim();
        if (trimmed && !branches.includes(trimmed)) {
          branches.push(trimmed);
        }
      }
    }
  }

  const prs: PrSummary[] = [];
  const seenPrNums = new Set<number>();

  if (ghSingleRes.ok && ghSingleRes.stdout.trim()) {
    try {
      const single = JSON.parse(ghSingleRes.stdout) as GhPrRaw;
      if (typeof single.number === 'number') {
        prs.push(mapGhPr(single));
        seenPrNums.add(single.number);
      }
    } catch {
      // ignore
    }
  }

  if (ghListRes.ok && ghListRes.stdout.trim()) {
    try {
      const list = JSON.parse(ghListRes.stdout) as GhPrRaw[];
      if (Array.isArray(list)) {
        for (const item of list) {
          if (typeof item.number !== 'number' || seenPrNums.has(item.number)) continue;
          prs.push(mapGhPr(item));
          seenPrNums.add(item.number);
        }
      }
    } catch {
      // ignore
    }
  }

  // If BOTH gh and git ls-remote failed, surface a clear error
  if (!lsRemoteRes.ok && prs.length === 0 && branches.length === 0) {
    const detail = (lsRemoteRes.stderr || ghListRes.stderr || 'Không thể kết nối tới repository.').trim();
    let authHint = '';
    if (parsed.githubSlug && isGhAuthOrNotFoundError(detail, ghListRes.stderr)) {
      const accounts = await listGhAccounts(parsed.host);
      if (accounts.length > 0) {
        authHint = ` (Đã thử tài khoản GitHub CLI: ${accounts.map((a) => a.login).join(', ')}. Hãy kiểm tra quyền truy cập repo hoặc chạy \`gh auth login\` với tài khoản có quyền.)`;
      } else {
        authHint = ' (Repo private cần đăng nhập `gh auth login` hoặc cấu hình SSH key có quyền truy cập.)';
      }
    }
    throw new Error(`Không thể đọc repository "${parsed.remoteUrl}": ${detail}${authHint}`);
  }

  let warning: string | undefined;
  if (parsed.githubSlug && !ghListRes.ok) {
    warning =
      'Chưa đăng nhập GitHub CLI (`gh auth login`) nên chưa liệt kê được danh sách PR — vẫn có thể chọn nhánh remote để tạo thư mục cô lập.';
  } else if (parsed.requestedBranch && !branches.includes(parsed.requestedBranch)) {
    branches.unshift(parsed.requestedBranch);
  }

  // Also append non-default remote branches as selectable items if no GitHub PRs exist
  if (prs.length === 0 && branches.length > 0) {
    for (const branch of branches.filter((b) => b !== defaultBranch).slice(0, 20)) {
      prs.push({
        id: `remote-branch-${branch}`,
        source: 'local-branch',
        title: branch,
        author: 'remote',
        baseRef: defaultBranch,
        headRef: branch,
        state: 'LOCAL',
        additions: 0,
        deletions: 0,
        changedFiles: 0,
        updatedAt: new Date().toISOString(),
        labels: ['remote-branch'],
      });
    }
  }

  const matchingRecords = registry.workspaces.filter(
    (w) =>
      (parsed.githubSlug && w.githubSlug?.toLowerCase() === parsed.githubSlug.toLowerCase()) ||
      w.remoteUrl?.toLowerCase() === parsed.remoteUrl.toLowerCase(),
  );
  const existingWorkspaces = await Promise.all(
    matchingRecords.map((rec) => hydrateWorkspace(rec, runner, { includeSize: false, includePresets: false })),
  );

  return {
    repoName: parsed.repoName,
    remoteUrl: effectiveRemoteUrl,
    ...(parsed.githubSlug ? { githubSlug: parsed.githubSlug } : {}),
    host: parsed.host,
    defaultBranch,
    ...(typeof parsed.requestedPrNumber === 'number' ? { requestedPrNumber: parsed.requestedPrNumber } : {}),
    prs,
    branches,
    mirrorCached,
    ...(mirrorCached ? { mirrorPath: expectedMirrorPath } : {}),
    existingWorkspaces: existingWorkspaces.filter((w) => w.existsOnDisk),
    ...(warning ? { warning } : {}),
  };
}

async function ensureBareMirror(
  parsed: ParsedRemoteRepoInput,
  ghEnv?: NodeJS.ProcessEnv,
): Promise<StoredMirrorRecord> {
  const mirrorId = makeMirrorId(parsed);
  const mirrorsDir = getMirrorsDir();
  const mirrorPath = path.join(mirrorsDir, `${mirrorId}.git`);
  const normalizedHost = normalizeGhHost(parsed.host);

  return withKeyLock(inFlightMirrorLocks, mirrorId, async () => {
    await fs.mkdir(mirrorsDir, { recursive: true });
    const exists = await pathExists(path.join(mirrorPath, 'HEAD'));
    let effectiveOriginUrl = parsed.remoteUrl;

    if (!exists) {
      // Remove any broken partial directory before cloning
      await fs.rm(mirrorPath, { recursive: true, force: true }).catch(() => {});

      // Use blobless partial clone (`--filter=blob:none`) for remote HTTP/SSH repos so large
      // enterprise monorepos mirror in seconds instead of downloading decades of historical blobs.
      const partialFlags = parsed.isFileRemote ? [] : ['--filter=blob:none'];
      let cloned = false;
      let lastErr = '';

      // Prefer `gh repo clone` for HTTPS GitHub URLs so `gh auth login` works seamlessly for private repos
      if (parsed.githubSlug && parsed.remoteUrl.startsWith('https://')) {
        const ghCloneWrapped = await runWithGhRepoAuth({
          githubSlug: parsed.githubSlug,
          host: parsed.host,
          runner: (env) =>
            execCmd(
              'gh',
              ['repo', 'clone', parsed.githubSlug!, mirrorPath, '--', '--bare', '--no-tags', ...partialFlags],
              { cwd: os.tmpdir(), timeoutMs: GIT_CLONE_TIMEOUT_MS, env: env ?? ghEnv },
            ),
        });
        const ghClone = ghCloneWrapped.result;
        if (ghClone.ok && (await pathExists(path.join(mirrorPath, 'HEAD')))) {
          cloned = true;
        } else {
          lastErr = ghClone.stderr.trim();
          await fs.rm(mirrorPath, { recursive: true, force: true }).catch(() => {});
        }
      }

      if (!cloned) {
        let gitClone = await execGitRemote(
          ['clone', '--bare', '--no-tags', ...partialFlags, parsed.remoteUrl, mirrorPath],
          {
            timeoutMs: GIT_CLONE_TIMEOUT_MS,
            useGhCredFallback: Boolean(parsed.githubSlug),
            githubSlug: parsed.githubSlug,
            host: parsed.host,
            ghEnv,
          },
        );
        // Fall back to standard bare clone if remote server doesn't advertise partial clone filter
        if (!gitClone.ok && partialFlags.length > 0 && /filter|partial clone|unsupported/i.test(gitClone.stderr)) {
          await fs.rm(mirrorPath, { recursive: true, force: true }).catch(() => {});
          gitClone = await execGitRemote(
            ['clone', '--bare', '--no-tags', parsed.remoteUrl, mirrorPath],
            {
              timeoutMs: GIT_CLONE_TIMEOUT_MS,
              useGhCredFallback: Boolean(parsed.githubSlug),
              githubSlug: parsed.githubSlug,
              host: parsed.host,
              ghEnv,
            },
          );
        }
        // Fallback to non-interactive SSH clone for GitHub private repos on SSH-only setups
        if (!gitClone.ok && parsed.githubSlug && parsed.remoteUrl.startsWith('https://') && isGitAuthOrNotFoundError(gitClone.stderr)) {
          await fs.rm(mirrorPath, { recursive: true, force: true }).catch(() => {});
          const sshUrl = `git@${parsed.host}:${parsed.githubSlug}.git`;
          const sshClone = await execGitRemote(
            ['clone', '--bare', '--no-tags', ...partialFlags, sshUrl, mirrorPath],
            {
              timeoutMs: GIT_CLONE_TIMEOUT_MS,
              env: { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' },
            },
          );
          if (sshClone.ok && (await pathExists(path.join(mirrorPath, 'HEAD')))) {
            gitClone = sshClone;
            effectiveOriginUrl = sshUrl;
          }
        }
        if (!gitClone.ok) {
          await fs.rm(mirrorPath, { recursive: true, force: true }).catch(() => {});
          throw new Error(
            `Không thể clone repository "${parsed.remoteUrl}": ${gitClone.stderr.trim() || lastErr || 'git clone failed'}`,
          );
        }
      }

      // Ensure origin remote URL, fetch refspec, longpaths, and scoped gh credential helper (for promisor blob fetches on private GitHub repos)
      await execCmd('git', ['-C', mirrorPath, 'config', 'core.longpaths', 'true']);
      await execCmd('git', ['-C', mirrorPath, 'config', 'remote.origin.url', effectiveOriginUrl]);
      await execCmd('git', [
        '-C',
        mirrorPath,
        'config',
        'remote.origin.fetch',
        '+refs/heads/*:refs/remotes/origin/*',
      ]);
      if (parsed.githubSlug && effectiveOriginUrl.startsWith('https://')) {
        await execCmd('git', ['-C', mirrorPath, 'config', '--unset-all', 'credential.helper']);
        await execCmd('git', ['-C', mirrorPath, 'config', '--add', 'credential.helper', '']);
        await execCmd('git', ['-C', mirrorPath, 'config', '--unset-all', `credential.https://${normalizedHost}.helper`]);
        await execCmd('git', ['-C', mirrorPath, 'config', '--add', `credential.https://${normalizedHost}.helper`, '']);
        await execCmd('git', ['-C', mirrorPath, 'config', '--unset-all', `credential.https://${normalizedHost}.username`]);
        await execCmd('git', ['-C', mirrorPath, 'config', '--add', `credential.https://${normalizedHost}.username`, '']);
        await execCmd('git', [
          '-C',
          mirrorPath,
          'config',
          '--add',
          'credential.helper',
          '!gh auth git-credential',
        ]);
      }
    } else {
      // Keep origin URL up-to-date (preserve SSH fallback origin if already configured)
      const currentOrigin = await execCmd('git', ['-C', mirrorPath, 'config', '--get', 'remote.origin.url']);
      const existingUrl = currentOrigin.ok ? currentOrigin.stdout.trim() : '';
      if (existingUrl.startsWith('git@') && parsed.remoteUrl.startsWith('https://')) {
        effectiveOriginUrl = existingUrl;
      } else {
        await execCmd('git', ['-C', mirrorPath, 'config', 'remote.origin.url', effectiveOriginUrl]);
      }
      if (parsed.githubSlug && effectiveOriginUrl.startsWith('https://')) {
        await execCmd('git', ['-C', mirrorPath, 'config', '--unset-all', `credential.https://${normalizedHost}.helper`]);
        await execCmd('git', ['-C', mirrorPath, 'config', '--add', `credential.https://${normalizedHost}.helper`, '']);
        await execCmd('git', ['-C', mirrorPath, 'config', '--unset-all', `credential.https://${normalizedHost}.username`]);
        await execCmd('git', ['-C', mirrorPath, 'config', '--add', `credential.https://${normalizedHost}.username`, '']);
      }
    }

    const now = new Date().toISOString();
    const reg = await readRegistry();
    const existingIdx = reg.mirrors.findIndex((m) => m.id === mirrorId);
    const mirrorRecord: StoredMirrorRecord = {
      id: mirrorId,
      repoName: parsed.repoName,
      remoteUrl: effectiveOriginUrl,
      ...(parsed.githubSlug ? { githubSlug: parsed.githubSlug } : {}),
      mirrorPath,
      createdAt: existingIdx >= 0 ? reg.mirrors[existingIdx].createdAt : now,
      updatedAt: now,
    };
    if (existingIdx >= 0) {
      reg.mirrors[existingIdx] = mirrorRecord;
    } else {
      reg.mirrors.push(mirrorRecord);
    }
    await writeRegistry(reg);
    return mirrorRecord;
  });
}

async function resolveCommitInGitDir(gitDir: string, candidates: string[]): Promise<string | null> {
  for (const cand of candidates) {
    if (!cand || cand.startsWith('-')) continue;
    const res = await execCmd('git', ['-C', gitDir, 'rev-parse', '--verify', `${cand}^{commit}`], {
      timeoutMs: 8_000,
    });
    const sha = res.stdout.trim();
    if (res.ok && /^[0-9a-f]{7,40}$/i.test(sha)) {
      return sha;
    }
  }
  return null;
}

/**
 * Create (or refresh/reuse) an isolated folder for a specific PR or branch under
 * `~/.prism-review/workspaces/prs/<slug>`.
 * Works both for remote repository URLs (via bare mirror cache) and existing local git repos
 * (via isolated git worktree so the user's local checkout stays 100% untouched).
 */
export async function prepareIsolatedPrWorkspace(
  req: PrepareIsolatedWorkspaceRequest,
  runner?: WorkspaceRunnerManager,
): Promise<PrepareIsolatedWorkspaceResponse> {
  const rawRemoteUrl = req.remoteUrl?.trim();
  const rawSourceLocal = req.sourceRepoPath?.trim();

  if (!rawRemoteUrl && !rawSourceLocal) {
    throw new Error('Cần cung cấp remoteUrl hoặc sourceRepoPath để tạo thư mục PR cô lập.');
  }

  let kind: 'remote-pr' | 'local-pr';
  let repoName: string;
  let remoteUrl: string | undefined;
  let githubSlug: string | undefined;
  let sourceRepoPath: string | undefined;
  let mirrorRecord: StoredMirrorRecord | undefined;
  let gitOwnerDir: string;
  let prNumber = typeof req.prNumber === 'number' && Number.isFinite(req.prNumber) ? req.prNumber : undefined;
  let prTitle = req.prTitle?.trim() || undefined;
  let baseRef = req.baseRef?.trim() ? assertSafeRef(req.baseRef, 'baseRef') : undefined;
  let headRef = req.headRef?.trim() ? assertSafeRef(req.headRef, 'headRef') : undefined;
  let isGitLab = false;
  let remoteHost = 'github.com';
  let resolvedGhEnv: NodeJS.ProcessEnv | undefined;

  if (rawRemoteUrl) {
    kind = 'remote-pr';
    const parsed = parseRemoteRepoInput(rawRemoteUrl);
    if (prNumber === undefined && parsed.requestedPrNumber !== undefined) {
      prNumber = parsed.requestedPrNumber;
    }
    if (!headRef && parsed.requestedBranch) {
      headRef = assertSafeRef(parsed.requestedBranch, 'headRef');
    }
    repoName = parsed.repoName;
    remoteUrl = parsed.remoteUrl;
    githubSlug = parsed.githubSlug;
    isGitLab = Boolean(parsed.isGitLab);
    remoteHost = parsed.host;

    if (githubSlug) {
      const resolvedAuth = await resolveGhRepoAuth(githubSlug, remoteHost);
      resolvedGhEnv = resolvedAuth.env;
    }

    // Fetch PR metadata via gh if reviewing a GitHub PR and refs/title are missing
    if (githubSlug && typeof prNumber === 'number' && (!baseRef || !headRef || !prTitle)) {
      const ghMetaWrapped = await runWithGhRepoAuth({
        githubSlug,
        host: remoteHost,
        runner: (env) =>
          execCmd(
            'gh',
            [
              'pr',
              'view',
              String(prNumber),
              '--repo',
              githubSlug!,
              '--json',
              'number,title,baseRefName,headRefName',
            ],
            { cwd: os.tmpdir(), timeoutMs: GH_TIMEOUT_MS, env: env ?? resolvedGhEnv },
          ),
      });
      if (!resolvedGhEnv && ghMetaWrapped.token) {
        resolvedGhEnv = buildGhAuthEnv(remoteHost, ghMetaWrapped.token);
      }
      const ghMeta = ghMetaWrapped.result;
      if (ghMeta.ok && ghMeta.stdout.trim()) {
        try {
          const m = JSON.parse(ghMeta.stdout) as {
            title?: string;
            baseRefName?: string;
            headRefName?: string;
          };
          if (!prTitle && m.title) prTitle = m.title;
          if (!baseRef && m.baseRefName) baseRef = assertSafeRef(m.baseRefName, 'baseRef');
          if (!headRef && m.headRefName) headRef = assertSafeRef(m.headRefName, 'headRef');
        } catch {
          // ignore
        }
      }
    }

    mirrorRecord = await ensureBareMirror(parsed, resolvedGhEnv);
    gitOwnerDir = mirrorRecord.mirrorPath;
  } else {
    kind = 'local-pr';
    const resolvedLocal = stripWindowsVerbatimPrefix(await fs.realpath(rawSourceLocal!));
    const checkGit = await execCmd('git', ['-C', resolvedLocal, 'rev-parse', '--is-inside-work-tree']);
    if (!checkGit.ok || checkGit.stdout.trim() !== 'true') {
      throw new Error(`Thư mục "${rawSourceLocal}" không phải là một Git repository hợp lệ.`);
    }
    sourceRepoPath = resolvedLocal;
    gitOwnerDir = resolvedLocal;

    const originRes = await execCmd('git', ['-C', resolvedLocal, 'config', '--get', 'remote.origin.url']);
    remoteUrl = originRes.ok ? originRes.stdout.trim() || undefined : undefined;
    githubSlug = remoteUrl ? parseGitHubSlugFromRemote(remoteUrl) : undefined;
    repoName = githubSlug ?? path.basename(resolvedLocal);
    isGitLab = Boolean(remoteUrl && remoteUrl.toLowerCase().includes('gitlab'));
  }

  // Detect default baseRef if omitted
  if (!baseRef) {
    const symHead = await execCmd('git', ['-C', gitOwnerDir, 'symbolic-ref', '--short', 'HEAD']);
    const symBranch = symHead.ok ? symHead.stdout.trim() : '';
    baseRef = symBranch && symBranch !== 'HEAD' ? symBranch : 'main';
  }
  if (!headRef) {
    headRef = typeof prNumber === 'number' ? `pr-${prNumber}` : baseRef;
  }

  // Fetch required refs into mirror (or local repo's remote-tracking refs without touching local checkout)
  let headSha: string | null = null;
  const useGhCredFallback = Boolean(githubSlug);
  const remoteGitAuthOpts = {
    useGhCredFallback,
    githubSlug,
    host: remoteHost,
    ghEnv: resolvedGhEnv,
  };

  if (typeof prNumber === 'number') {
    const prRefName = `refs/prism/pr-${prNumber}`;
    const remotePrRef = isGitLab ? `refs/merge-requests/${prNumber}/head` : `refs/pull/${prNumber}/head`;

    // Fetch PR head ref (works even for cross-fork PRs!)
    const fetchPrRes = await execGitRemote(
      ['-C', gitOwnerDir, 'fetch', '--no-tags', 'origin', `+${remotePrRef}:${prRefName}`],
      { timeoutMs: GIT_CLONE_TIMEOUT_MS, ...remoteGitAuthOpts },
    );

    // Also fetch baseRef into remote-tracking namespace (and mirror local branch if bare)
    await execGitRemote(
      ['-C', gitOwnerDir, 'fetch', '--no-tags', 'origin', `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`],
      { timeoutMs: GIT_DEFAULT_TIMEOUT_MS, ...remoteGitAuthOpts },
    );
    if (kind === 'remote-pr') {
      await execGitRemote(
        ['-C', gitOwnerDir, 'fetch', '--no-tags', 'origin', `+refs/heads/${baseRef}:refs/heads/${baseRef}`],
        { timeoutMs: GIT_DEFAULT_TIMEOUT_MS, ...remoteGitAuthOpts },
      ).catch(() => {});
    }

    // If PR ref fetch failed (e.g. non-standard forge or offline local repo), try headRef
    if (!fetchPrRes.ok && headRef && headRef !== `pr-${prNumber}`) {
      await execGitRemote(
        ['-C', gitOwnerDir, 'fetch', '--no-tags', 'origin', `+refs/heads/${headRef}:refs/remotes/origin/${headRef}`],
        { timeoutMs: GIT_DEFAULT_TIMEOUT_MS, ...remoteGitAuthOpts },
      );
    }

    headSha = await resolveCommitInGitDir(gitOwnerDir, [
      prRefName,
      `refs/remotes/origin/${headRef}`,
      `refs/heads/${headRef}`,
      headRef,
    ]);

    if (!headSha) {
      throw new Error(
        `Không thể fetch commit cho PR #${prNumber}: ${fetchPrRes.stderr.trim() || 'Ref không tồn tại trên remote.'}`,
      );
    }
  } else {
    // Branch-based isolated workspace
    if (kind === 'remote-pr') {
      const fetchHead = await execGitRemote(
        ['-C', gitOwnerDir, 'fetch', '--no-tags', 'origin', `+refs/heads/${headRef}:refs/remotes/origin/${headRef}`],
        { timeoutMs: GIT_CLONE_TIMEOUT_MS, ...remoteGitAuthOpts },
      );
      await execGitRemote(
        ['-C', gitOwnerDir, 'fetch', '--no-tags', 'origin', `+refs/heads/${headRef}:refs/heads/${headRef}`],
        { timeoutMs: GIT_DEFAULT_TIMEOUT_MS, ...remoteGitAuthOpts },
      ).catch(() => {});
      await execGitRemote(
        ['-C', gitOwnerDir, 'fetch', '--no-tags', 'origin', `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`],
        { timeoutMs: GIT_DEFAULT_TIMEOUT_MS, ...remoteGitAuthOpts },
      );
      await execGitRemote(
        ['-C', gitOwnerDir, 'fetch', '--no-tags', 'origin', `+refs/heads/${baseRef}:refs/heads/${baseRef}`],
        { timeoutMs: GIT_DEFAULT_TIMEOUT_MS, ...remoteGitAuthOpts },
      ).catch(() => {});

      headSha = await resolveCommitInGitDir(gitOwnerDir, [
        `refs/remotes/origin/${headRef}`,
        `refs/heads/${headRef}`,
        headRef,
      ]);
      if (!headSha) {
        throw new Error(
          `Không tìm thấy nhánh "${headRef}" trên remote: ${fetchHead.stderr.trim() || 'branch not found'}`,
        );
      }
    } else {
      headSha = await resolveCommitInGitDir(gitOwnerDir, [
        headRef,
        `refs/heads/${headRef}`,
        `refs/remotes/origin/${headRef}`,
        'HEAD',
      ]);
      if (!headSha) {
        throw new Error(`Không tìm thấy nhánh/commit "${headRef}" trong repo local.`);
      }
    }
  }

  const workspaceId = makeWorkspaceId({
    repoName,
    prNumber,
    headRef,
    scopeKey: remoteUrl ?? sourceRepoPath ?? repoName,
  });

  return withKeyLock(inFlightWorkspaceLocks, workspaceId, async () => {
    const prsDir = getPrFoldersDir();
    await fs.mkdir(prsDir, { recursive: true });
    const regBefore = await readRegistry();
    const prevRec = regBefore.workspaces.find((w) => w.id === workspaceId) ?? null;

    let workspacePath =
      prevRec?.workspacePath && isAllowedPrWorkspacePath(prevRec.workspacePath)
        ? prevRec.workspacePath
        : path.join(prsDir, workspaceId);

    if (!isAllowedPrWorkspacePath(workspacePath)) {
      throw new Error('Workspace path validation failed.');
    }

    let reused = false;
    const alreadyExists = await pathExists(workspacePath);

    if (alreadyExists) {
      const validWt = await execCmd('git', ['-C', workspacePath, 'rev-parse', '--is-inside-work-tree']);
      if (validWt.ok && validWt.stdout.trim() === 'true') {
        const currentShaRes = await execCmd('git', ['-C', workspacePath, 'rev-parse', 'HEAD']);
        const currentSha = currentShaRes.stdout.trim();
        if (currentSha === headSha && !req.forceRefresh) {
          reused = true;
        } else {
          // Update detached worktree to latest PR commit while preserving untracked deps like node_modules
          const checkoutRes = await execCmd(
            'git',
            ['-C', workspacePath, 'checkout', '--detach', '--force', headSha],
            { timeoutMs: GIT_CLONE_TIMEOUT_MS, env: resolvedGhEnv },
          );
          if (checkoutRes.ok) {
            reused = true;
          } else {
            await cleanupFailedWorktree(gitOwnerDir, workspacePath);
          }
        }
      } else {
        await fs.rm(workspacePath, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
      }
    }

    if (!reused) {
      await execCmd('git', ['-C', gitOwnerDir, 'worktree', 'prune']);
      let addRes = await execCmd(
        'git',
        ['-C', gitOwnerDir, 'worktree', 'add', '--force', '--detach', workspacePath, headSha],
        { timeoutMs: GIT_CLONE_TIMEOUT_MS, env: resolvedGhEnv },
      );

      if (!addRes.ok) {
        await cleanupFailedWorktree(gitOwnerDir, workspacePath);

        // Automatic ultra-short path fallback when repo contains deeply nested files that still hit OS path limits
        if (isFilenameTooLongError(addRes.stderr)) {
          const shortDir = getShortPrFoldersFallbackDir();
          await fs.mkdir(shortDir, { recursive: true });
          const shortId = crypto.createHash('sha1').update(workspaceId).digest('hex').slice(0, 8);
          const fallbackPath = path.join(shortDir, shortId);
          if (isAllowedPrWorkspacePath(fallbackPath)) {
            if (await pathExists(fallbackPath)) {
              await cleanupFailedWorktree(gitOwnerDir, fallbackPath);
            }
            const retryRes = await execCmd(
              'git',
              ['-C', gitOwnerDir, 'worktree', 'add', '--force', '--detach', fallbackPath, headSha],
              { timeoutMs: GIT_CLONE_TIMEOUT_MS, env: resolvedGhEnv },
            );
            if (retryRes.ok) {
              workspacePath = fallbackPath;
              addRes = retryRes;
            } else {
              await cleanupFailedWorktree(gitOwnerDir, fallbackPath);
              addRes = retryRes;
            }
          }
        }

        if (!addRes.ok) {
          throw new Error(
            `Không thể tạo thư mục cô lập cho PR: ${formatGitWorktreeError(addRes.stderr)}`,
          );
        }
      }
    }

    // Best-effort enable worktree-local longpaths config so subsequent IDE / manual git commands inside
    // the isolated folder also handle deep enterprise paths smoothly without mutating user's source repo.
    await execCmd('git', ['-C', workspacePath, 'config', '--worktree', 'core.longpaths', 'true']).catch(() => {});

    const realWorkspacePath = stripWindowsVerbatimPrefix(await fs.realpath(workspacePath));
    const now = new Date().toISOString();
    const reg = await readRegistry();
    const existingIdx = reg.workspaces.findIndex((w) => w.id === workspaceId);
    const prev = existingIdx >= 0 ? reg.workspaces[existingIdx] : null;

    const record: StoredWorkspaceRecord = {
      id: workspaceId,
      kind,
      repoName,
      ...(remoteUrl ? { remoteUrl } : {}),
      ...(githubSlug ? { githubSlug } : {}),
      ...(sourceRepoPath ? { sourceRepoPath } : {}),
      ...(mirrorRecord ? { mirrorId: mirrorRecord.id, mirrorPath: mirrorRecord.mirrorPath } : {}),
      workspacePath: realWorkspacePath,
      ...(typeof prNumber === 'number' ? { prNumber } : {}),
      ...(prTitle ? { prTitle } : prev?.prTitle ? { prTitle: prev.prTitle } : {}),
      baseRef,
      headRef,
      headCommitSha: headSha,
      createdAt: prev?.createdAt ?? now,
      lastUsedAt: now,
      runIds: prev?.runIds ?? [],
    };

    if (existingIdx >= 0) {
      reg.workspaces[existingIdx] = record;
    } else {
      reg.workspaces.unshift(record);
    }
    await writeRegistry(reg);

    const hydrated = await hydrateWorkspace(record, runner, {
      includeSize: true,
      includePresets: true,
    });
    return { workspace: hydrated, reused };
  });
}

export async function linkRunToIsolatedWorkspace(
  workspaceId: string,
  runId: string,
): Promise<void> {
  const reg = await readRegistry();
  const ws = reg.workspaces.find((w) => w.id === workspaceId);
  if (!ws) return;
  if (!ws.runIds.includes(runId)) {
    ws.runIds.unshift(runId);
  }
  ws.lastUsedAt = new Date().toISOString();
  await writeRegistry(reg);
}

export async function getIsolatedWorkspaceById(
  workspaceId: string,
  runner?: WorkspaceRunnerManager,
  opts: { includeSize?: boolean; includePresets?: boolean } = { includeSize: true, includePresets: true },
): Promise<IsolatedPrWorkspace | null> {
  const reg = await readRegistry();
  const rec = reg.workspaces.find((w) => w.id === workspaceId);
  if (!rec) return null;
  return hydrateWorkspace(rec, runner, opts);
}

export async function findIsolatedWorkspaceByPath(
  repoPath: string,
  runner?: WorkspaceRunnerManager,
): Promise<IsolatedPrWorkspace | null> {
  const reg = await readRegistry();
  let resolved: string;
  try {
    resolved = stripWindowsVerbatimPrefix(await fs.realpath(repoPath));
  } catch {
    resolved = path.resolve(repoPath);
  }
  const normalizedTarget = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const rec = reg.workspaces.find((w) => {
    const wp = process.platform === 'win32' ? w.workspacePath.toLowerCase() : w.workspacePath;
    return wp === normalizedTarget;
  });
  if (!rec) return null;
  return hydrateWorkspace(rec, runner, { includeSize: true, includePresets: true });
}

export async function listIsolatedWorkspaces(
  runner?: WorkspaceRunnerManager,
  opts: { includeSize?: boolean } = { includeSize: true },
): Promise<ListIsolatedWorkspacesResponse> {
  const rootDir = getWorkspacesRootDir();
  const reg = await readRegistry();

  // Filter out stale registry records whose directories were externally deleted AND have no active processes
  const hydratedAll = await Promise.all(
    reg.workspaces.map((rec) =>
      hydrateWorkspace(rec, runner, {
        includeSize: opts.includeSize !== false,
        includePresets: false,
      }),
    ),
  );

  // Count active workspaces per mirror
  const mirrorUsage = new Map<string, number>();
  for (const ws of hydratedAll) {
    if (ws.existsOnDisk && ws.mirrorPath) {
      mirrorUsage.set(ws.mirrorPath, (mirrorUsage.get(ws.mirrorPath) ?? 0) + 1);
    }
  }

  const mirrors: WorkspaceMirrorSummary[] = [];
  for (const m of reg.mirrors) {
    if (!(await pathExists(m.mirrorPath))) continue;
    const sizeBytes = opts.includeSize !== false ? await computeDirectorySizeBytes(m.mirrorPath) : 0;
    mirrors.push({
      id: m.id,
      repoName: m.repoName,
      remoteUrl: m.remoteUrl,
      ...(m.githubSlug ? { githubSlug: m.githubSlug } : {}),
      mirrorPath: m.mirrorPath,
      sizeBytes,
      activeWorkspaceCount: mirrorUsage.get(m.mirrorPath) ?? 0,
      updatedAt: m.updatedAt,
    });
  }

  const sortedWorkspaces = hydratedAll.sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  const totalWorkspaceBytes = sortedWorkspaces.reduce((acc, w) => acc + (w.sizeBytes ?? 0), 0);
  const totalMirrorBytes = mirrors.reduce((acc, m) => acc + m.sizeBytes, 0);

  return {
    rootDir,
    workspaces: sortedWorkspaces,
    mirrors,
    totalWorkspaceBytes,
    totalMirrorBytes,
  };
}

export async function deleteIsolatedWorkspace(
  workspaceId: string,
  runner?: WorkspaceRunnerManager,
  opts?: { onDeleteRun?: (runId: string) => void; deleteRuns?: boolean },
): Promise<DeleteIsolatedWorkspaceResponse> {
  const reg = await readRegistry();
  const idx = reg.workspaces.findIndex((w) => w.id === workspaceId);
  if (idx === -1) {
    throw new Error(`Isolated workspace "${workspaceId}" not found.`);
  }
  const rec = reg.workspaces[idx];

  if (!isAllowedPrWorkspacePath(rec.workspacePath)) {
    throw new Error('Refused to delete path outside PrismReview isolated workspaces directory.');
  }

  // 1. Stop any running dev servers or test commands inside this PR folder
  const stoppedProcesses = runner ? await runner.stopAllForWorkspace(workspaceId) : 0;
  runner?.clearWorkspaceHistory(workspaceId);

  // Brief pause on Windows so stopped child processes release directory handles
  if (stoppedProcesses > 0 && process.platform === 'win32') {
    await new Promise((r) => setTimeout(r, 350));
  }

  // 2. Measure disk space to report freed bytes
  const exists = await pathExists(rec.workspacePath);
  const freedBytes = exists ? await computeDirectorySizeBytes(rec.workspacePath) : 0;

  // 3. Remove via git worktree remove (keeps mirror / source repo git metadata clean!)
  const gitOwner = rec.mirrorPath || rec.sourceRepoPath;
  if (gitOwner && (await pathExists(gitOwner))) {
    await execCmd('git', ['-C', gitOwner, 'worktree', 'remove', '--force', rec.workspacePath], {
      timeoutMs: 30_000,
    });
    await execCmd('git', ['-C', gitOwner, 'worktree', 'prune'], { timeoutMs: 15_000 });
  }

  // 4. Ensure folder is completely gone from disk (handles Windows retries)
  if (await pathExists(rec.workspacePath)) {
    await fs.rm(rec.workspacePath, {
      recursive: true,
      force: true,
      maxRetries: 6,
      retryDelay: 250,
    });
  }

  // 5. Optional: delete linked ReviewRuns from DB if requested
  const deletedRunIds: string[] = [];
  if (opts?.deleteRuns && opts.onDeleteRun) {
    for (const runId of rec.runIds) {
      try {
        opts.onDeleteRun(runId);
        deletedRunIds.push(runId);
      } catch {
        // ignore already deleted run
      }
    }
  }

  // 6. Update registry
  reg.workspaces.splice(idx, 1);
  await writeRegistry(reg);

  return {
    ok: true,
    workspaceId,
    workspacePath: rec.workspacePath,
    stoppedProcesses,
    freedBytes,
    deletedRunIds,
  };
}

export async function deleteWorkspaceMirror(
  mirrorId: string,
  runner?: WorkspaceRunnerManager,
): Promise<CleanupWorkspacesResponse> {
  const reg = await readRegistry();
  const mirror = reg.mirrors.find((m) => m.id === mirrorId);
  if (!mirror) {
    throw new Error(`Mirror cache "${mirrorId}" not found.`);
  }
  const mirrorsDir = getMirrorsDir();
  if (!isStrictlyInside(mirror.mirrorPath, mirrorsDir)) {
    throw new Error('Refused to delete mirror path outside PrismReview mirrors directory.');
  }

  // Delete all workspaces attached to this mirror first
  const attached = reg.workspaces.filter((w) => w.mirrorId === mirrorId || w.mirrorPath === mirror.mirrorPath);
  const deletedWorkspaceIds: string[] = [];
  let stoppedProcesses = 0;
  let freedBytes = 0;

  for (const ws of attached) {
    const res = await deleteIsolatedWorkspace(ws.id, runner);
    deletedWorkspaceIds.push(res.workspaceId);
    stoppedProcesses += res.stoppedProcesses;
    freedBytes += res.freedBytes;
  }

  const mirrorExists = await pathExists(mirror.mirrorPath);
  if (mirrorExists) {
    freedBytes += await computeDirectorySizeBytes(mirror.mirrorPath);
    await fs.rm(mirror.mirrorPath, {
      recursive: true,
      force: true,
      maxRetries: 6,
      retryDelay: 250,
    });
  }

  const latestReg = await readRegistry();
  latestReg.mirrors = latestReg.mirrors.filter((m) => m.id !== mirrorId);
  await writeRegistry(latestReg);

  return {
    ok: true,
    deletedWorkspaceIds,
    deletedMirrorIds: [mirrorId],
    stoppedProcesses,
    freedBytes,
  };
}

export async function cleanupAllIsolatedWorkspaces(
  runner?: WorkspaceRunnerManager,
  opts: { includeMirrors?: boolean } = {},
): Promise<CleanupWorkspacesResponse> {
  const reg = await readRegistry();
  const deletedWorkspaceIds: string[] = [];
  const deletedMirrorIds: string[] = [];
  let stoppedProcesses = 0;
  let freedBytes = 0;

  for (const ws of [...reg.workspaces]) {
    try {
      const res = await deleteIsolatedWorkspace(ws.id, runner);
      deletedWorkspaceIds.push(res.workspaceId);
      stoppedProcesses += res.stoppedProcesses;
      freedBytes += res.freedBytes;
    } catch {
      // continue cleaning remaining workspaces
    }
  }

  // Also sweep any orphaned folders inside prsDir and the short-path fallback dir
  for (const managedDir of [getPrFoldersDir(), getShortPrFoldersFallbackDir()]) {
    if (await pathExists(managedDir)) {
      const entries = await fs.readdir(managedDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const full = path.join(managedDir, entry.name);
        if (!isStrictlyInside(full, managedDir)) continue;
        freedBytes += await computeDirectorySizeBytes(full);
        await fs.rm(full, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 }).catch(() => {});
      }
    }
  }

  if (opts.includeMirrors) {
    const freshReg = await readRegistry();
    for (const m of [...freshReg.mirrors]) {
      try {
        const res = await deleteWorkspaceMirror(m.id, runner);
        deletedMirrorIds.push(...res.deletedMirrorIds);
        freedBytes += res.freedBytes;
      } catch {
        // continue
      }
    }
  }

  return {
    ok: true,
    deletedWorkspaceIds,
    deletedMirrorIds,
    stoppedProcesses,
    freedBytes,
  };
}
