import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

const GH_AUTH_TIMEOUT_MS = 6_000;
const ACCOUNTS_CACHE_TTL_MS = 30_000;
const REPO_ACCOUNT_CACHE_TTL_MS = 10 * 60_000;

export interface GhAccountInfo {
  host: string;
  login: string;
  active: boolean;
}

export interface GhExecLikeResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

interface CachedAccountsEntry {
  accounts: GhAccountInfo[];
  fetchedAt: number;
}

interface CachedRepoAccountEntry {
  login: string;
  resolvedAt: number;
}

const accountsCache = new Map<string, CachedAccountsEntry>();
const repoAccountCache = new Map<string, CachedRepoAccountEntry>();

export function normalizeGhHost(rawHost?: string): string {
  const trimmed = (rawHost ?? '').trim().toLowerCase();
  if (!trimmed || trimmed === 'www.github.com') {
    return 'github.com';
  }
  return trimmed;
}

function isSafeGhIdentifier(value: string): boolean {
  return Boolean(value) && !value.startsWith('-') && /^[A-Za-z0-9._-]+$/.test(value);
}

function repoCacheKey(githubSlug: string, host: string): string {
  return `${normalizeGhHost(host)}/${githubSlug.trim().toLowerCase()}`;
}

export function clearGhAuthCaches(): void {
  accountsCache.clear();
  repoAccountCache.clear();
}

export function getCachedGhAccountForRepo(githubSlug: string, host = 'github.com'): string | null {
  const key = repoCacheKey(githubSlug, host);
  const entry = repoAccountCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.resolvedAt > REPO_ACCOUNT_CACHE_TTL_MS) {
    repoAccountCache.delete(key);
    return null;
  }
  return entry.login;
}

export function rememberGhAccountForRepo(githubSlug: string, host: string, login: string): void {
  const cleanedLogin = login.trim();
  if (!githubSlug.trim() || !isSafeGhIdentifier(cleanedLogin)) return;
  repoAccountCache.set(repoCacheKey(githubSlug, host), {
    login: cleanedLogin,
    resolvedAt: Date.now(),
  });
}

export function forgetGhAccountForRepo(githubSlug: string, host = 'github.com'): void {
  repoAccountCache.delete(repoCacheKey(githubSlug, host));
}

export function buildGhAuthEnv(host: string, token?: string): NodeJS.ProcessEnv | undefined {
  const cleaned = token?.trim();
  if (!cleaned) return undefined;
  const normalizedHost = normalizeGhHost(host);
  if (normalizedHost === 'github.com') {
    return { GH_TOKEN: cleaned };
  }
  return {
    GH_HOST: normalizedHost,
    GH_ENTERPRISE_TOKEN: cleaned,
  };
}

export function isGhAuthOrNotFoundError(stderr: string, stdout = ''): boolean {
  const combined = `${stderr}\n${stdout}`;
  if (/could not resolve to a pullrequest/i.test(combined)) {
    return false;
  }
  return /could not resolve to a repository|repository not found|http 404|http 403|http 401|\b404\b.*not found|not found|forbidden|bad credentials|authentication|not logged into|could not read username|could not read password|terminal prompts disabled|resource not accessible/i.test(
    combined,
  );
}

export function parseGhAuthStatusJson(stdout: string, rawHost = 'github.com'): GhAccountInfo[] {
  const targetHost = normalizeGhHost(rawHost);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const hostsObj = (parsed as { hosts?: Record<string, unknown> }).hosts;
  if (!hostsObj || typeof hostsObj !== 'object') return [];

  const matchedList = Object.entries(hostsObj).find(
    ([hostKey]) => normalizeGhHost(hostKey) === targetHost,
  )?.[1];
  if (!Array.isArray(matchedList)) return [];

  const seen = new Set<string>();
  const accounts: GhAccountInfo[] = [];
  for (const item of matchedList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { login?: unknown; active?: unknown; state?: unknown };
    const login = typeof rec.login === 'string' ? rec.login.trim() : '';
    const state = typeof rec.state === 'string' ? rec.state.trim().toLowerCase() : 'success';
    if (!isSafeGhIdentifier(login) || (state && state !== 'success')) continue;
    const dedupeKey = login.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    accounts.push({
      host: targetHost,
      login,
      active: Boolean(rec.active),
    });
  }

  accounts.sort((a, b) => Number(b.active) - Number(a.active));
  return accounts;
}

export function parseGhAuthStatusText(output: string, rawHost = 'github.com'): GhAccountInfo[] {
  const targetHost = normalizeGhHost(rawHost);
  const accounts: GhAccountInfo[] = [];
  const seen = new Set<string>();
  let currentHost = '';
  let lastAccount: GhAccountInfo | null = null;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // Host header line (e.g. "github.com")
    if (/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(line)) {
      currentHost = normalizeGhHost(line);
      lastAccount = null;
      continue;
    }

    // Account line:
    //   "✓ Logged in to github.com account <login> (keyring)"
    //   "✓ Logged in to github.com as <login> (...)"
    const loginMatch = line.match(
      /Logged in to\s+([^\s]+)\s+(?:account|as)\s+([A-Za-z0-9._-]+)/i,
    );
    if (loginMatch) {
      const host = normalizeGhHost(loginMatch[1]);
      const login = loginMatch[2].trim();
      currentHost = host;
      if (host === targetHost && isSafeGhIdentifier(login)) {
        const dedupeKey = login.toLowerCase();
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          lastAccount = { host, login, active: false };
          accounts.push(lastAccount);
        } else {
          lastAccount = accounts.find((a) => a.login.toLowerCase() === dedupeKey) ?? null;
        }
      } else {
        lastAccount = null;
      }
      continue;
    }

    const activeMatch = line.match(/Active account:\s*(true|false)/i);
    if (activeMatch && lastAccount && currentHost === targetHost) {
      lastAccount.active = activeMatch[1].toLowerCase() === 'true';
    }
  }

  // Older single-account gh CLI omits "Active account:" line
  if (accounts.length === 1 && !accounts[0].active) {
    accounts[0].active = true;
  }
  accounts.sort((a, b) => Number(b.active) - Number(a.active));
  return accounts;
}

function buildKeyringProbeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  delete env.GH_ENTERPRISE_TOKEN;
  return env;
}

async function execGhProbe(args: string[]): Promise<GhExecLikeResult> {
  try {
    const { stdout, stderr } = await execFile('gh', args, {
      timeout: GH_AUTH_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      env: buildKeyringProbeEnv(),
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

export async function listGhAccounts(rawHost = 'github.com'): Promise<GhAccountInfo[]> {
  const host = normalizeGhHost(rawHost);
  const cached = accountsCache.get(host);
  if (cached && Date.now() - cached.fetchedAt < ACCOUNTS_CACHE_TTL_MS) {
    return cached.accounts;
  }

  let accounts: GhAccountInfo[] = [];
  const jsonRes = await execGhProbe(['auth', 'status', '--json', 'hosts']);
  if (jsonRes.ok && jsonRes.stdout.trim()) {
    accounts = parseGhAuthStatusJson(jsonRes.stdout, host);
  }
  if (accounts.length === 0) {
    const textRes = await execGhProbe(['auth', 'status']);
    const combined = `${textRes.stdout}\n${textRes.stderr}`;
    if (combined.trim()) {
      accounts = parseGhAuthStatusText(combined, host);
    }
  }

  accountsCache.set(host, { accounts, fetchedAt: Date.now() });
  return accounts;
}

export async function getGhTokenForAccount(rawHost: string, login: string): Promise<string | null> {
  const host = normalizeGhHost(rawHost);
  const cleanedLogin = login.trim();
  if (!isSafeGhIdentifier(host) || !isSafeGhIdentifier(cleanedLogin)) {
    return null;
  }
  const res = await execGhProbe(['auth', 'token', '--hostname', host, '--user', cleanedLogin]);
  if (!res.ok) return null;
  const token = res.stdout.trim();
  return token || null;
}

export async function runWithGhRepoAuth<T extends GhExecLikeResult>(opts: {
  githubSlug?: string;
  host?: string;
  runner: (env?: NodeJS.ProcessEnv) => Promise<T>;
}): Promise<{ result: T; account?: string; token?: string }> {
  const githubSlug = opts.githubSlug?.trim();
  const host = normalizeGhHost(opts.host);

  if (!githubSlug) {
    const result = await opts.runner(undefined);
    return { result };
  }

  const triedLogins = new Set<string>();
  const cachedLogin = getCachedGhAccountForRepo(githubSlug, host);

  if (cachedLogin) {
    const cachedToken = await getGhTokenForAccount(host, cachedLogin);
    if (cachedToken) {
      triedLogins.add(cachedLogin.toLowerCase());
      const cachedRes = await opts.runner(buildGhAuthEnv(host, cachedToken));
      if (cachedRes.ok) {
        return { result: cachedRes, account: cachedLogin, token: cachedToken };
      }
      if (!isGhAuthOrNotFoundError(cachedRes.stderr, cachedRes.stdout)) {
        return { result: cachedRes, account: cachedLogin, token: cachedToken };
      }
      forgetGhAccountForRepo(githubSlug, host);
    }
  }

  // Try default active gh session first (fast path — zero extra CLI calls when active account already works)
  const defaultRes = await opts.runner(undefined);
  if (defaultRes.ok || !isGhAuthOrNotFoundError(defaultRes.stderr, defaultRes.stdout)) {
    return { result: defaultRes };
  }

  const accounts = await listGhAccounts(host);
  if (accounts.length === 0) {
    return { result: defaultRes };
  }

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

    const retryRes = await opts.runner(buildGhAuthEnv(host, token));
    if (retryRes.ok) {
      rememberGhAccountForRepo(githubSlug, host, acc.login);
      return { result: retryRes, account: acc.login, token };
    }
  }

  return { result: defaultRes };
}

export async function resolveGhRepoAuth(
  githubSlug: string,
  rawHost = 'github.com',
): Promise<{ account?: string; token?: string; env?: NodeJS.ProcessEnv }> {
  const host = normalizeGhHost(rawHost);
  const cachedLogin = getCachedGhAccountForRepo(githubSlug, host);
  if (cachedLogin) {
    const token = await getGhTokenForAccount(host, cachedLogin);
    if (token) {
      return {
        account: cachedLogin,
        token,
        env: buildGhAuthEnv(host, token),
      };
    }
  }

  const probe = await runWithGhRepoAuth({
    githubSlug,
    host,
    runner: async (env) => {
      try {
        const { stdout, stderr } = await execFile(
          'gh',
          ['api', `repos/${githubSlug}`, '--jq', '.default_branch'],
          {
            timeout: GH_AUTH_TIMEOUT_MS,
            maxBuffer: 1024 * 1024,
            windowsHide: true,
            env: env ? { ...process.env, ...env } : process.env,
          },
        );
        return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '' };
      } catch (err: unknown) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        return {
          ok: false,
          stdout: typeof e?.stdout === 'string' ? e.stdout : '',
          stderr: typeof e?.stderr === 'string' ? e.stderr : (e?.message ?? ''),
        };
      }
    },
  });

  if (probe.result.ok && probe.token) {
    return {
      account: probe.account,
      token: probe.token,
      env: buildGhAuthEnv(host, probe.token),
    };
  }
  return {};
}
