import { execFile as execFileCb } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { InboxPrItem, InboxResponse } from '@prism/shared';
import { parseGitHubSlugFromRemote } from './github.js';

export { parseGitHubSlugFromRemote };

const execFile = promisify(execFileCb);

const GH_AUTH_TIMEOUT_MS = 6_000;
const INBOX_FETCH_TIMEOUT_MS = 10_000;
const MAX_LOCAL_REPOS = 8;

interface ExecResult {
  stdout: string;
  stderr: string;
  ok: boolean;
}

async function safeExec(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number } = {},
): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFile(cmd, args, {
      cwd: opts.cwd,
      timeout: opts.timeoutMs ?? INBOX_FETCH_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
      env: process.env,
      windowsHide: true,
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

function parseGitHubSlugFromPrUrl(url?: string): string | undefined {
  if (!url) return undefined;
  const match = url.match(/https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/\d+/i);
  return match?.[1];
}

interface GhSearchPrRaw {
  number?: number;
  title?: string;
  author?: { login?: string; name?: string } | null;
  repository?: { name?: string; nameWithOwner?: string } | null;
  url?: string;
  updatedAt?: string;
  isDraft?: boolean;
}

interface GhStatusCheckRaw {
  status?: string | null;
  conclusion?: string | null;
  state?: string | null;
}

interface GhLocalPrRaw {
  number?: number;
  title?: string;
  author?: { login?: string; name?: string } | null;
  headRefName?: string;
  baseRefName?: string;
  url?: string;
  updatedAt?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  isDraft?: boolean;
  reviewDecision?: string | null;
  statusCheckRollup?: GhStatusCheckRaw[] | null;
}

const FAILING_CONCLUSIONS = new Set([
  'FAILURE',
  'ERROR',
  'TIMED_OUT',
  'STARTUP_FAILURE',
  'ACTION_REQUIRED',
]);
const PENDING_STATES = new Set(['PENDING', 'IN_PROGRESS', 'QUEUED', 'WAITING', 'REQUESTED', 'EXPECTED']);
const PASSING_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

function computeCiStatus(
  rollup: GhStatusCheckRaw[] | null | undefined,
): InboxPrItem['ciStatus'] {
  if (!Array.isArray(rollup) || rollup.length === 0) return 'unknown';

  let hasFailing = false;
  let hasPending = false;
  let allPassing = true;

  for (const check of rollup) {
    if (!check) continue;
    const conclusion = (check.conclusion ?? '').toUpperCase();
    const status = (check.status ?? '').toUpperCase();
    const state = (check.state ?? '').toUpperCase();

    if (FAILING_CONCLUSIONS.has(conclusion) || state === 'FAILURE' || state === 'ERROR') {
      hasFailing = true;
      allPassing = false;
      continue;
    }

    if (
      PENDING_STATES.has(status) ||
      PENDING_STATES.has(state) ||
      PENDING_STATES.has(conclusion)
    ) {
      hasPending = true;
      allPassing = false;
      continue;
    }

    const isPassing = PASSING_CONCLUSIONS.has(conclusion) || state === 'SUCCESS';
    if (!isPassing) {
      allPassing = false;
    }
  }

  if (hasFailing) return 'failing';
  if (hasPending) return 'pending';
  if (allPassing) return 'passing';
  return 'unknown';
}

function parseJsonArray<T>(
  stdout: string,
  label: string,
): { ok: true; items: T[] } | { ok: false; error: string } {
  const trimmed = stdout.trim();
  if (!trimmed) return { ok: true, items: [] };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      return { ok: true, items: parsed as T[] };
    }
    return { ok: false, error: `${label}: unexpected non-array JSON response` };
  } catch {
    return { ok: false, error: `${label}: failed to parse JSON response` };
  }
}

interface MatchedLocalRepo {
  slug: string;
  slugLower: string;
  localRepoPath: string;
}

async function resolveLocalGitHubRepos(localRepoPaths: string[]): Promise<MatchedLocalRepo[]> {
  const uniquePaths = Array.from(
    new Set(
      localRepoPaths
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => path.resolve(p)),
    ),
  );
  if (uniquePaths.length === 0) return [];

  const settled = await Promise.allSettled(
    uniquePaths.map(async (repoPath) => {
      // Strictly validate GitHub remotes only — skip local bare paths, GitLab, Bitbucket, Azure DevOps, etc.
      const res = await safeExec('git', ['config', '--get', 'remote.origin.url'], {
        cwd: repoPath,
        timeoutMs: 4_000,
      });
      let slug = res.ok ? parseGitHubSlugFromRemote(res.stdout) : undefined;
      if (!slug) {
        const remotesRes = await safeExec('git', ['remote', '-v'], {
          cwd: repoPath,
          timeoutMs: 4_000,
        });
        if (remotesRes.ok && remotesRes.stdout.trim()) {
          for (const line of remotesRes.stdout.split(/\r?\n/)) {
            const match = line.match(/^\S+\s+(\S+)(?:\s+\((fetch|push)\))?$/);
            if (!match?.[1]) continue;
            const candidate = parseGitHubSlugFromRemote(match[1]);
            if (candidate) {
              slug = candidate;
              break;
            }
          }
        }
      }
      if (!slug) return null;
      return {
        slug,
        slugLower: slug.toLowerCase(),
        localRepoPath: repoPath,
      } satisfies MatchedLocalRepo;
    }),
  );

  const bySlug = new Map<string, MatchedLocalRepo>();
  for (const result of settled) {
    if (result.status === 'fulfilled' && result.value && !bySlug.has(result.value.slugLower)) {
      bySlug.set(result.value.slugLower, result.value);
    }
  }
  return Array.from(bySlug.values());
}

const ROLE_ORDER: Record<InboxPrItem['role'], number> = {
  'review-requested': 0,
  'local-repo': 1,
  authored: 2,
};

function mapSearchPrToItem(
  raw: GhSearchPrRaw,
  role: 'review-requested' | 'authored',
  slugToLocalPath: Map<string, string>,
): InboxPrItem | null {
  if (typeof raw.number !== 'number' || !Number.isFinite(raw.number)) return null;
  const repoFullName =
    raw.repository?.nameWithOwner?.trim() || parseGitHubSlugFromPrUrl(raw.url) || '';
  if (!repoFullName) return null;

  const key = `${repoFullName.toLowerCase()}#${raw.number}`;
  const localRepoPath = slugToLocalPath.get(repoFullName.toLowerCase());

  return {
    id: key,
    number: raw.number,
    title: raw.title || `PR #${raw.number}`,
    author: raw.author?.login ?? raw.author?.name ?? 'unknown',
    repoFullName,
    ...(localRepoPath ? { localRepoPath } : {}),
    headRef: '',
    baseRef: '',
    url: raw.url ?? `https://github.com/${repoFullName}/pull/${raw.number}`,
    updatedAt: raw.updatedAt ?? new Date().toISOString(),
    additions: 0,
    deletions: 0,
    changedFiles: 0,
    isDraft: Boolean(raw.isDraft),
    ciStatus: 'unknown',
    role,
  };
}

function mapLocalPrToItem(raw: GhLocalPrRaw, repo: MatchedLocalRepo): InboxPrItem | null {
  if (typeof raw.number !== 'number' || !Number.isFinite(raw.number)) return null;
  const key = `${repo.slugLower}#${raw.number}`;

  return {
    id: key,
    number: raw.number,
    title: raw.title || `PR #${raw.number}`,
    author: raw.author?.login ?? raw.author?.name ?? 'unknown',
    repoFullName: repo.slug,
    localRepoPath: repo.localRepoPath,
    headRef: raw.headRefName ?? '',
    baseRef: raw.baseRefName ?? '',
    url: raw.url ?? `https://github.com/${repo.slug}/pull/${raw.number}`,
    updatedAt: raw.updatedAt ?? new Date().toISOString(),
    additions: raw.additions ?? 0,
    deletions: raw.deletions ?? 0,
    changedFiles: raw.changedFiles ?? 0,
    isDraft: Boolean(raw.isDraft),
    ciStatus: computeCiStatus(raw.statusCheckRollup),
    ...(raw.reviewDecision ? { reviewDecision: raw.reviewDecision } : {}),
    role: 'local-repo',
  };
}

export async function fetchMultiPrInbox(localRepoPaths: string[] = []): Promise<InboxResponse> {
  const fetchedAt = new Date().toISOString();

  const authRes = await safeExec('gh', ['auth', 'status'], { timeoutMs: GH_AUTH_TIMEOUT_MS });
  if (!authRes.ok) {
    const authErr = authRes.stderr.trim() || authRes.stdout.trim();
    return {
      items: [],
      fetchedAt,
      ghAuthenticated: false,
      ...(authErr ? { error: authErr } : {}),
    };
  }

  const matchedRepos = await resolveLocalGitHubRepos(localRepoPaths);
  const slugToLocalPath = new Map<string, string>();
  for (const repo of matchedRepos) {
    slugToLocalPath.set(repo.slugLower, repo.localRepoPath);
  }
  const reposToQuery = matchedRepos.slice(0, MAX_LOCAL_REPOS);

  const [reviewReqSettled, authoredSettled, ...localRepoSettled] = await Promise.allSettled([
    safeExec(
      'gh',
      [
        'search',
        'prs',
        '--review-requested=@me',
        '--state=open',
        '--limit=25',
        '--json',
        'number,title,author,repository,url,updatedAt,isDraft',
      ],
      { timeoutMs: INBOX_FETCH_TIMEOUT_MS },
    ),
    safeExec(
      'gh',
      [
        'search',
        'prs',
        '--author=@me',
        '--state=open',
        '--limit=15',
        '--json',
        'number,title,author,repository,url,updatedAt,isDraft',
      ],
      { timeoutMs: INBOX_FETCH_TIMEOUT_MS },
    ),
    ...reposToQuery.map(async (repo) => {
      const res = await safeExec(
        'gh',
        [
          'pr',
          'list',
          '--state=open',
          '--limit=15',
          '--json',
          'number,title,author,headRefName,baseRefName,url,updatedAt,additions,deletions,changedFiles,isDraft,reviewDecision,statusCheckRollup',
        ],
        { cwd: repo.localRepoPath, timeoutMs: INBOX_FETCH_TIMEOUT_MS },
      );
      return { repo, res };
    }),
  ]);

  const itemMap = new Map<string, InboxPrItem>();
  const queryErrors: string[] = [];

  // 1. Insert review-requested items first (highest role priority)
  if (reviewReqSettled.status === 'fulfilled' && reviewReqSettled.value.ok) {
    const parsed = parseJsonArray<GhSearchPrRaw>(
      reviewReqSettled.value.stdout,
      'gh search review-requested',
    );
    if (!parsed.ok) {
      queryErrors.push(parsed.error);
    } else {
      for (const raw of parsed.items) {
        const item = mapSearchPrToItem(raw, 'review-requested', slugToLocalPath);
        if (item) {
          itemMap.set(item.id, item);
        }
      }
    }
  } else {
    const errText =
      reviewReqSettled.status === 'fulfilled'
        ? reviewReqSettled.value.stderr.trim() || reviewReqSettled.value.stdout.trim() || 'gh search review-requested failed'
        : String(reviewReqSettled.reason ?? 'gh search review-requested rejected');
    queryErrors.push(errText);
  }

  // 2. Insert authored items (never downgrading review-requested)
  if (authoredSettled.status === 'fulfilled' && authoredSettled.value.ok) {
    const parsed = parseJsonArray<GhSearchPrRaw>(
      authoredSettled.value.stdout,
      'gh search authored',
    );
    if (!parsed.ok) {
      queryErrors.push(parsed.error);
    } else {
      for (const raw of parsed.items) {
        const item = mapSearchPrToItem(raw, 'authored', slugToLocalPath);
        if (item && !itemMap.has(item.id)) {
          itemMap.set(item.id, item);
        }
      }
    }
  } else {
    const errText =
      authoredSettled.status === 'fulfilled'
        ? authoredSettled.value.stderr.trim() || authoredSettled.value.stdout.trim() || 'gh search authored failed'
        : String(authoredSettled.reason ?? 'gh search authored rejected');
    queryErrors.push(errText);
  }

  // 3. Merge richer metadata from local repo `gh pr list` into existing search items,
  //    or add new items with role 'local-repo'
  for (const settled of localRepoSettled) {
    if (settled.status !== 'fulfilled') {
      queryErrors.push(String(settled.reason ?? 'gh pr list rejected'));
      continue;
    }
    if (!settled.value.res.ok) {
      const errText =
        settled.value.res.stderr.trim() ||
        settled.value.res.stdout.trim() ||
        `gh pr list failed for ${settled.value.repo.slug}`;
      queryErrors.push(errText);
      continue;
    }
    const { repo, res } = settled.value;
    const parsed = parseJsonArray<GhLocalPrRaw>(res.stdout, `gh pr list (${repo.slug})`);
    if (!parsed.ok) {
      queryErrors.push(parsed.error);
      continue;
    }
    for (const raw of parsed.items) {
      const localItem = mapLocalPrToItem(raw, repo);
      if (!localItem) continue;

      const existing = itemMap.get(localItem.id);
      if (existing) {
        itemMap.set(localItem.id, {
          ...existing,
          title: localItem.title || existing.title,
          author: localItem.author !== 'unknown' ? localItem.author : existing.author,
          localRepoPath: localItem.localRepoPath ?? existing.localRepoPath,
          headRef: localItem.headRef || existing.headRef,
          baseRef: localItem.baseRef || existing.baseRef,
          url: localItem.url || existing.url,
          updatedAt: localItem.updatedAt || existing.updatedAt,
          additions: localItem.additions,
          deletions: localItem.deletions,
          changedFiles: localItem.changedFiles,
          isDraft: localItem.isDraft,
          ciStatus: localItem.ciStatus,
          ...(localItem.reviewDecision
            ? { reviewDecision: localItem.reviewDecision }
            : existing.reviewDecision
              ? { reviewDecision: existing.reviewDecision }
              : {}),
          // Prioritize 'review-requested' over other roles; preserve existing search role ('review-requested' or 'authored')
          role: existing.role === 'review-requested' ? 'review-requested' : existing.role,
        });
      } else {
        itemMap.set(localItem.id, localItem);
      }
    }
  }

  const items = Array.from(itemMap.values()).sort((a, b) => {
    const roleDiff = ROLE_ORDER[a.role] - ROLE_ORDER[b.role];
    if (roleDiff !== 0) return roleDiff;
    const timeA = Date.parse(a.updatedAt) || 0;
    const timeB = Date.parse(b.updatedAt) || 0;
    return timeB - timeA;
  });

  const uniqueErrors = Array.from(new Set(queryErrors.filter(Boolean)));
  const surfaceError =
    uniqueErrors.length > 0 ? uniqueErrors.slice(0, 3).join(' | ') : undefined;

  return {
    items,
    fetchedAt: new Date().toISOString(),
    ghAuthenticated: true,
    ...(surfaceError ? { error: surfaceError } : {}),
  };
}
