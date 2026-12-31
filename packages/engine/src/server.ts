import { execFile as execFileCb } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  DEFAULT_ENGINE_PORT,
  evaluateMergeReadiness,
  isValidAiModelId,
  isReviewableUnit,
  requiresManualReview,
  type AiBudgetSettings,
  type AiEstimateRequest,
  type ApplyLocalFixRequest,
  type ApplyLocalFixResponse,
  type ApplySelfHealingRequest,
  type ApplySelfHealingResponse,
  type AutopilotConfig,
  type AutopilotStatusResponse,
  type BackendApiVerificationReport,
  type BatchFindingUpdateRequest,
  type CompanionMobileSyncEvent,
  type CompanionPairedDevice,
  type CompanionPermissionMode,
  type CompileRuleRequest,
  type CompleteReviewRequest,
  type CompleteReviewResult,
  type CreateManualFindingRequest,
  type CreateManualFindingResponse,
  type CrossExamRequest,
  type DeleteLocalBranchRequest,
  type DeleteManualFindingResponse,
  type DryRunRuleRequest,
  type EnvironmentStatus,
  type FalsePositiveSuppression,
  type FileSliceLine,
  type FileSliceResponse,
  type Finding,
  type FindingDecision,
  type FindingSeverity,
  type FixPromptOptions,
  type GitHubPublishRequest,
  type ImportRepoRulesRequest,
  type LaunchTarget,
  type OpenInEditorRequest,
  type PrHealerRequest,
  type PrepareIsolatedWorkspaceRequest,
  type PrRuntimeVerificationRun,
  type RemoteRepoInspectRequest,
  type ReviewProvider,
  type ReviewRule,
  type ReviewRun,
  type RunPrVerificationRequest,
  type RunWorkspaceCommandRequest,
  type StartReviewRequest,
  type SuppressionScope,
  type TeamMemoryLearnRequest,
  type UnitAiReviewRequest,
  type VisualRegressionRequest
} from '@prism/shared';
import { estimateUnitsAiCost } from './ai/batch-reviewer.js';
import { generateFixPrompt } from './ai/fix-prompt.js';
import { createEmptyAiUsage, estimateQuickAiCost, mergeAiUsage, resolveReviewModels } from './ai/pricing.js';
import { compileNaturalLanguageRule } from './ai/rule-compiler.js';
import { ARCHITECTURE_GRAPH_SCHEMA_VERSION } from './analyzer/architecture-graph.js';
import { validateAstGrepPattern } from './analyzer/ast-grep-runner.js';
import { describeRuleScope } from './analyzer/project-profile.js';
import { createRepoReader } from './git/repo-reader.js';
import {
  buildArchifyBundle,
  buildArchitectureGraph,
  scanRepoDNA
} from './analyzer/index.js';
import { AutopilotDaemon, createPipelinePreScanner } from './autopilot/autopilot-daemon.js';
import {
  cleanupAllIsolatedWorkspaces,
  deleteIsolatedWorkspace,
  deleteLocalBranch,
  deleteWorkspaceMirror,
  detectEnvironment,
  detectInstalledEditors,
  fetchGitHubPrComments,
  fetchMultiPrInbox,
  deletePendingGitHubReview,
  findIsolatedWorkspaceByPath,
  getExistingPendingGitHubReview,
  getHeadCommitSha,
  getIsolatedWorkspaceById,
  getRepoInfo,
  inspectLocalBranchSafety,
  inspectRemoteRepo,
  linkRunToIsolatedWorkspace,
  listIsolatedWorkspaces,
  openFolderInOsExplorer,
  openInEditor,
  prepareIsolatedPrWorkspace,
  publishGitHubReview,
  startWorkingTreeWatch,
  WorkspaceRunnerManager,
  type WorkingTreeWatcherHandle
} from './git/index.js';
import { getReviewCompletionTarget, publishGitHubImageComment } from './git/github.js';
import { getMcpConfigSnippet } from './mcp/mcp-server.js';
import {
  captureAuthProfileInteractive,
  deleteAuthProfile,
  detectRunningDevServers,
  listAuthProfiles,
  loadAuthStorageState
} from './testing/auth-profiles.js';
import { exportPlaywrightSpecToRepo } from './testing/spec-exporter.js';
import {
  applyVerificationHealLoopPatches,
  runVerificationHealLoop,
  undoVerificationHealBackup
} from './testing/verify-heal-loop.js';
import { ReviewPipelineManager } from './pipeline.js';
import { checkRegexSafety, dryRunRule, sampleValidationError } from './rules/dry-run.js';
import {
  deleteRule,
  deleteSuppression,
  loadEffectiveRules,
  loadSuppressions,
  saveRule,
  saveSuppression,
  saveSuppressionsBatch,
  type SuppressionInput
} from './rules/loader.js';
import {
  applyFindingFixToLocalFile,
  listLocalPatchesForRun,
  undoLocalPatch
} from './rules/local-patch.js';
import {
  discoverRepoInstructions,
  importRepoRules,
  loadGuidelinesForChange
} from './rules/repo-guidelines.js';
import { getDb, type PrismDatabase } from './storage/db.js';
import { runPrRuntimeVerification } from './testing/playwright-runner.js';
import {
  applyHealerSessionToRepo,
  discardHealerSession,
  getHealerSession,
  listHealerSessionsForRun,
  runAutonomousPrHealer,
  undoHealerPatch
} from './testing/pr-healer.js';
import { generatePrTestPlan } from './testing/pr-test-planner.js';
import { analyzePrSelfHealing, applySelfHealingProposal } from './testing/self-healer.js';

const gzipAsync = promisify(zlib.gzip);
const execFileAsync = promisify(execFileCb);

interface DemoRepoModule {
  ensureDemoAngularRepo: (opts?: { force?: boolean }) => Promise<{
    repoPath: string;
    baseRef: string;
    headRef: string;
    fileCount: number;
  }>;
}

async function loadDemoFixturesModule(): Promise<DemoRepoModule> {
  const candidates = [
    new URL('../fixtures-pkg/dist/index.js', import.meta.url).href,
    '@prism/fixtures',
    new URL('../../fixtures/dist/index.js', import.meta.url).href,
    new URL('../../fixtures/src/index.ts', import.meta.url).href
  ];

  let lastError: unknown;
  for (const specifier of candidates) {
    try {
      const mod = (await import(specifier)) as Partial<DemoRepoModule>;
      if (typeof mod.ensureDemoAngularRepo === 'function') {
        return mod as DemoRepoModule;
      }
    } catch (err) {
      lastError = err;
    }
  }

  throw new Error(
    `Demo fixtures package (@prism/fixtures) is not available or not built yet. Build @prism/fixtures first. (${
      lastError instanceof Error ? lastError.message : String(lastError)
    })`
  );
}

class HttpError extends Error {
  public readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
  }
}

class BadRequestError extends HttpError {
  constructor(message: string) {
    super(400, message);
    this.name = 'BadRequestError';
  }
}

const STATIC_ALLOWED_ORIGINS = new Set([
  'http://127.0.0.1:1420',
  'http://localhost:1420',
  'http://127.0.0.1:5173',
  'http://localhost:5173',
  'http://127.0.0.1:5174',
  'http://localhost:5174',
  'http://127.0.0.1:47891',
  'http://localhost:47891',
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost'
]);

const ALLOWED_LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const ALLOWED_DEV_LOOPBACK_PORTS = new Set(['1420', '5173', '5174', '47891']);

function getExtraAllowedOriginsFromEnv(): Set<string> {
  const raw = process.env.PRISM_ALLOWED_ORIGINS ?? '';
  const extra = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed) extra.add(trimmed);
  }
  return extra;
}

function isAllowedOrigin(origin: string, serverPort?: number): boolean {
  const trimmed = origin.trim();
  if (!trimmed) return false;
  if (STATIC_ALLOWED_ORIGINS.has(trimmed)) return true;
  if (getExtraAllowedOriginsFromEnv().has(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:') return false;
    if (!ALLOWED_LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) return false;
    const effectivePort = parsed.port || '80';
    if (ALLOWED_DEV_LOOPBACK_PORTS.has(effectivePort)) return true;
    if (serverPort && serverPort > 0 && effectivePort === String(serverPort)) return true;
    return false;
  } catch {
    return false;
  }
}

function getAllowedRequestOrigin(req?: IncomingMessage, serverPort?: number): string | undefined {
  const rawOrigin = typeof req?.headers.origin === 'string' ? req.headers.origin.trim() : undefined;
  if (!rawOrigin) return undefined;
  return isAllowedOrigin(rawOrigin, serverPort) ? rawOrigin : undefined;
}

function setCorsHeaders(res: ServerResponse, req?: IncomingMessage, serverPort?: number): void {
  res.setHeader('Vary', 'Origin');
  const allowedOrigin = getAllowedRequestOrigin(req, serverPort);
  if (allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Requested-With, X-Prism-Token'
    );
  }
}

function extractHostHeaderHostname(rawHost: string | undefined): string | null {
  if (typeof rawHost !== 'string') return null;
  const trimmed = rawHost.trim();
  if (!trimmed) return null;
  if (/[\s/@\\]/.test(trimmed)) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isEngineSseQueryTokenRoute(method: string, normalizedPathname: string): boolean {
  if (method !== 'GET') return false;
  return (
    normalizedPathname === '/api/companion/stream' ||
    normalizedPathname === '/api/watch/working-tree' ||
    normalizedPathname.startsWith('/api/watch/') ||
    /^\/api\/runs\/[^/]+\/stream$/.test(normalizedPathname) ||
    /^\/api\/workspaces\/[^/]+\/stream$/.test(normalizedPathname)
  );
}

function verifyEngineAuthToken(
  req: IncomingMessage,
  url: URL,
  method: string,
  normalizedPathname: string,
  expectedToken: string | undefined
): boolean {
  if (!expectedToken) return true;
  const headerRaw = req.headers['x-prism-token'];
  const headerToken = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;
  // Never accept ?token= on mutating routes (POST/PUT/PATCH/DELETE); only allow on SSE GET streams
  const queryToken = isEngineSseQueryTokenRoute(method, normalizedPathname)
    ? url.searchParams.get('token') ?? undefined
    : undefined;
  const provided = (headerToken ?? queryToken ?? '').trim();
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractErrorStatusCode(err: unknown, fallback: number): number {
  const code = (err as { statusCode?: unknown })?.statusCode;
  if (typeof code === 'number' && Number.isInteger(code) && code >= 400 && code < 600) {
    return code;
  }
  const msg =
    err instanceof Error
      ? err.message
      : typeof (err as { error?: unknown })?.error === 'string'
        ? String((err as { error?: unknown }).error)
        : '';
  if (msg && /^409\b|\b409\s+conflict\b/i.test(msg.trim())) {
    return 409;
  }
  return fallback;
}

function isSafeGitRefForFileSlice(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.length > 256) return false;
  if (trimmed.startsWith('-') || trimmed.includes('..') || trimmed.includes('\0')) return false;
  return /^[A-Za-z0-9._/@^~-]+$/.test(trimmed);
}

const VALID_WORKING_TREE_MODES = new Set(['all', 'staged', 'unstaged']);

function safeDecodeParam(raw: string): string {
  try {
    const decoded = decodeURIComponent(raw);
    if (decoded.includes('\0')) {
      throw new BadRequestError('Invalid URL parameter');
    }
    return decoded;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new BadRequestError('Malformed URL-encoded path parameter');
  }
}

function expandHomeDir(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

async function canonicalizeRepoPathForLookup(rawPath: string): Promise<string> {
  const resolved = path.resolve(expandHomeDir(rawPath));
  try {
    return await fs.realpath(resolved);
  } catch {
    if (!path.isAbsolute(resolved)) {
      return resolved;
    }
    const tail: string[] = [];
    let cursor = resolved;
    while (cursor !== path.dirname(cursor)) {
      tail.unshift(path.basename(cursor));
      cursor = path.dirname(cursor);
      try {
        const ancestorReal = await fs.realpath(cursor);
        return path.join(ancestorReal, ...tail);
      } catch {
        // continue walking up to nearest existing ancestor
      }
    }
    return resolved;
  }
}

function isPathOutsideRoot(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function hasGitPathSegment(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/');
  return norm.split('/').some((seg) => seg.toLowerCase() === '.git');
}

function isBinaryBuffer(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, 4096);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function validateGitRepoPath(
  rawRepoPath: string
): Promise<{ ok: true; realRepoPath: string } | { ok: false; statusCode: number; error: string }> {
  if (typeof rawRepoPath !== 'string' || !rawRepoPath.trim() || rawRepoPath.includes('\0')) {
    return { ok: false, statusCode: 400, error: 'Đường dẫn repoPath không hợp lệ.' };
  }

  const expanded = expandHomeDir(rawRepoPath);
  const resolved = path.resolve(expanded);

  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: false, statusCode: 404, error: `Thư mục không tồn tại: ${rawRepoPath}` };
    }
    return { ok: false, statusCode: 400, error: `Không thể truy cập đường dẫn: ${rawRepoPath}` };
  }

  if (!stat.isDirectory()) {
    return { ok: false, statusCode: 400, error: `Đường dẫn không phải là thư mục: ${rawRepoPath}` };
  }

  let realRepoPath: string;
  try {
    realRepoPath = await fs.realpath(resolved);
  } catch {
    return { ok: false, statusCode: 400, error: `Không thể phân giải thư mục: ${rawRepoPath}` };
  }

  if (realRepoPath === path.parse(realRepoPath).root) {
    return {
      ok: false,
      statusCode: 400,
      error: 'Không cho phép chọn thư mục gốc hệ thống (/).'
    };
  }

  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: realRepoPath,
      timeout: 4_000,
      maxBuffer: 1024 * 1024
    });
    if (stdout.trim() !== 'true') {
      return {
        ok: false,
        statusCode: 400,
        error: `Thư mục không phải là Git repository hợp lệ (not a valid Git repository): ${rawRepoPath}`
      };
    }
  } catch {
    return {
      ok: false,
      statusCode: 400,
      error: `Thư mục không phải là Git repository hợp lệ (not a valid Git repository): ${rawRepoPath}`
    };
  }

  return { ok: true, realRepoPath };
}

async function validateWritableRepoDir(
  rawRepoPath: string
): Promise<{ ok: true; realRepoPath: string } | { ok: false; statusCode: number; error: string }> {
  if (typeof rawRepoPath !== 'string' || !rawRepoPath.trim() || rawRepoPath.includes('\0')) {
    return { ok: false, statusCode: 400, error: 'repoPath không hợp lệ.' };
  }
  const trimmed = rawRepoPath.trim();
  if (trimmed === '.' || trimmed === '..' || (!path.isAbsolute(trimmed) && !trimmed.startsWith('~/'))) {
    return {
      ok: false,
      statusCode: 400,
      error: 'repoPath phải là đường dẫn tuyệt đối tới thư mục repository.'
    };
  }
  const expanded = expandHomeDir(trimmed);
  try {
    const realRepoPath = await fs.realpath(path.resolve(expanded));
    const stat = await fs.stat(realRepoPath);
    if (!stat.isDirectory()) {
      return { ok: false, statusCode: 400, error: `repoPath không phải là thư mục: ${rawRepoPath}` };
    }
    if (realRepoPath === path.parse(realRepoPath).root) {
      return { ok: false, statusCode: 400, error: 'Không cho phép ghi cấu hình tại thư mục gốc (/).' };
    }
    return { ok: true, realRepoPath };
  } catch {
    return { ok: false, statusCode: 404, error: `Không tìm thấy thư mục repository: ${rawRepoPath}` };
  }
}

interface HydratedRunResult {
  run: ReviewRun;
  repoAvailable: boolean;
  hydratedCount: number;
  hydratableCount: number;
}

async function hydrateRunFileContentsWithStatus(run: ReviewRun): Promise<HydratedRunResult> {
  if (!run.repoPath || !run.units || run.units.length === 0) {
    return { run, repoAvailable: false, hydratedCount: 0, hydratableCount: 0 };
  }

  let repoReal: string;
  try {
    repoReal = await fs.realpath(expandHomeDir(run.repoPath));
  } catch {
    return { run, repoAvailable: false, hydratedCount: 0, hydratableCount: 0 };
  }

  const MAX_HYDRATE_FILE_BYTES = 2 * 1024 * 1024;
  const gitRef =
    run.pr?.source !== 'working-tree'
      ? (run.headCommitSha || run.pr?.headRef || '').trim() || undefined
      : undefined;
  const safeGitRef = gitRef && isSafeGitRefForFileSlice(gitRef) ? gitRef : undefined;

  let hydratedCount = 0;
  let hydratableCount = 0;

  const nextUnits = await Promise.all(
    run.units.map(async (unit) => {
      let unitChanged = false;
      const nextFiles = await Promise.all(
        unit.files.map(async (file) => {
          if (
            file.newContent !== undefined ||
            file.isBinary ||
            file.status === 'deleted' ||
            file.isNoise
          ) {
            return file;
          }
          hydratableCount++;
          const relPosix = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
          if (hasGitPathSegment(relPosix)) return file;

          // Prefer exact PR revision via `git show <ref>:./<relPath>` for non-working-tree runs
          if (safeGitRef) {
            try {
              const { stdout } = await execFileAsync(
                'git',
                ['show', `${safeGitRef}:./${relPosix}`],
                {
                  cwd: repoReal,
                  encoding: 'buffer',
                  timeout: 4_000,
                  maxBuffer: MAX_HYDRATE_FILE_BYTES + 1024,
                  windowsHide: true
                }
              );
              const gitBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
              if (gitBuf.byteLength <= MAX_HYDRATE_FILE_BYTES && !isBinaryBuffer(gitBuf)) {
                unitChanged = true;
                hydratedCount++;
                return { ...file, newContent: gitBuf.toString('utf8') };
              }
            } catch {
              // Fall back to local disk read
            }
          }

          try {
            const candidate = path.resolve(repoReal, file.path);
            if (isPathOutsideRoot(repoReal, candidate)) return file;
            const realTarget = await fs.realpath(candidate);
            if (isPathOutsideRoot(repoReal, realTarget)) return file;
            const stat = await fs.stat(realTarget);
            if (!stat.isFile() || stat.size > MAX_HYDRATE_FILE_BYTES) return file;
            const buf = await fs.readFile(realTarget);
            if (isBinaryBuffer(buf)) return file;
            unitChanged = true;
            hydratedCount++;
            return { ...file, newContent: buf.toString('utf8') };
          } catch {
            return file;
          }
        })
      );
      return unitChanged ? { ...unit, files: nextFiles } : unit;
    })
  );

  return {
    run: hydratedCount > 0 ? { ...run, units: nextUnits } : run,
    repoAvailable: true,
    hydratedCount,
    hydratableCount
  };
}

async function hydrateRunFileContentsFromDisk(run: ReviewRun): Promise<ReviewRun> {
  const hydrated = await hydrateRunFileContentsWithStatus(run);
  return hydrated.run;
}

const JWT_TOKEN_RE = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
const TOKEN_STORAGE_KEY_RE = /(?:^|[_.:-])(access_?token|auth_?token|id_?token|jwt|bearer|token)$/i;

function isLoopbackHostName(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function extractJwtFromStorageValue(rawValue: string, keyName: string): string | undefined {
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;
  const unprefixed = trimmed.replace(/^Bearer\s+/i, '').trim();
  if (JWT_TOKEN_RE.test(unprefixed)) {
    return unprefixed;
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      for (const candidateKey of ['access_token', 'accessToken', 'token', 'id_token', 'idToken', 'jwt']) {
        const val = parsed[candidateKey];
        if (typeof val === 'string' && val.trim().length > 0) {
          const cleanVal = val.trim().replace(/^Bearer\s+/i, '').trim();
          if (JWT_TOKEN_RE.test(cleanVal) || cleanVal.length >= 16) {
            return cleanVal;
          }
        }
      }
    } catch {
      // ignore non-JSON
    }
  }
  if (TOKEN_STORAGE_KEY_RE.test(keyName) && unprefixed.length >= 16 && !/\s/.test(unprefixed)) {
    return unprefixed;
  }
  return undefined;
}

function extractBearerTokenFromStorageState(
  origins: ReadonlyArray<{ origin?: string; localStorage?: ReadonlyArray<{ name: string; value: string }> }> | undefined,
  apiBaseUrl: string
): string | undefined {
  if (!Array.isArray(origins) || origins.length === 0) return undefined;
  let targetUrl: URL;
  try {
    targetUrl = new URL(apiBaseUrl);
  } catch {
    return undefined;
  }
  const targetOrigin = targetUrl.origin.toLowerCase();
  const targetHost = targetUrl.hostname.toLowerCase();
  const targetIsLoopback = isLoopbackHostName(targetHost);

  const rankedOrigins = origins
    .map((entry) => {
      if (!entry || !Array.isArray(entry.localStorage) || entry.localStorage.length === 0) {
        return null;
      }
      let rank = 99;
      if (typeof entry.origin === 'string' && entry.origin.trim()) {
        try {
          const originUrl = new URL(entry.origin);
          if (originUrl.origin.toLowerCase() === targetOrigin) {
            rank = 0;
          } else if (originUrl.hostname.toLowerCase() === targetHost) {
            rank = 1;
          } else if (targetIsLoopback && isLoopbackHostName(originUrl.hostname)) {
            rank = 2;
          }
        } catch {
          // ignore malformed origin
        }
      }
      return rank < 99 ? { entry, rank } : null;
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => a.rank - b.rank);

  for (const { entry } of rankedOrigins) {
    // First pass: look for explicit JWTs
    for (const kv of entry.localStorage ?? []) {
      if (!kv || typeof kv.name !== 'string' || typeof kv.value !== 'string') continue;
      const clean = kv.value.trim().replace(/^Bearer\s+/i, '').trim();
      if (JWT_TOKEN_RE.test(clean)) {
        return clean;
      }
    }
    // Second pass: JSON-wrapped or token-named localStorage entries
    for (const kv of entry.localStorage ?? []) {
      if (!kv || typeof kv.name !== 'string' || typeof kv.value !== 'string') continue;
      const extracted = extractJwtFromStorageValue(kv.value, kv.name);
      if (extracted) return extracted;
    }
  }
  return undefined;
}

interface ResolvedVerificationAuth {
  authProfileId?: string;
  bearerToken?: string;
  cookieHeader?: string;
  authHeaders?: Record<string, string>;
  storageStateCookies?: NonNullable<
    Awaited<ReturnType<typeof loadAuthStorageState>>
  >['storageState']['cookies'];
}

async function resolveVerificationAuth(params: {
  authProfileId?: unknown;
  bearerToken?: unknown;
  cookieHeader?: unknown;
  authHeaders?: unknown;
  targetUrl?: string;
}): Promise<ResolvedVerificationAuth> {
  if (
    params.authHeaders !== undefined &&
    (typeof params.authHeaders !== 'object' ||
      params.authHeaders === null ||
      Array.isArray(params.authHeaders))
  ) {
    const err = new Error(
      'authHeaders must be an object map of header names to string values'
    ) as Error & { statusCode?: number };
    err.statusCode = 400;
    throw err;
  }

  let effectiveBearerToken =
    typeof params.bearerToken === 'string' && params.bearerToken.trim().length > 0
      ? params.bearerToken.trim().replace(/^Bearer\s+/i, '').trim()
      : undefined;
  let effectiveCookieHeader =
    typeof params.cookieHeader === 'string' && params.cookieHeader.trim().length > 0
      ? params.cookieHeader.trim()
      : undefined;

  let sanitizedAuthHeaders: Record<string, string> | undefined;
  if (params.authHeaders) {
    const cleanHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(params.authHeaders as Record<string, unknown>)) {
      if (typeof v !== 'string') continue;
      const trimmedKey = k.trim();
      const trimmedVal = v.trim();
      if (!trimmedKey || !trimmedVal) continue;
      cleanHeaders[trimmedKey] = trimmedVal;
      const lowerKey = trimmedKey.toLowerCase();
      if (lowerKey === 'authorization' && !effectiveBearerToken) {
        const stripped = trimmedVal.replace(/^Bearer\s+/i, '').trim();
        if (stripped) effectiveBearerToken = stripped;
      } else if (lowerKey === 'cookie' && !effectiveCookieHeader) {
        effectiveCookieHeader = trimmedVal;
      }
    }
    if (Object.keys(cleanHeaders).length > 0) {
      sanitizedAuthHeaders = cleanHeaders;
    }
  }

  let normalizedProfileId: string | undefined;
  let storageStateCookies: ResolvedVerificationAuth['storageStateCookies'];
  if (params.authProfileId !== undefined && params.authProfileId !== '') {
    if (typeof params.authProfileId !== 'string' || !params.authProfileId.trim()) {
      const err = new Error('authProfileId must be a non-empty string') as Error & {
        statusCode?: number;
      };
      err.statusCode = 400;
      throw err;
    }
    normalizedProfileId = params.authProfileId.trim();
    let loaded: Awaited<ReturnType<typeof loadAuthStorageState>>;
    try {
      loaded = await loadAuthStorageState(normalizedProfileId);
    } catch (authErr) {
      const e = new Error(
        `Invalid authProfileId "${params.authProfileId}": ${
          authErr instanceof Error ? authErr.message : String(authErr)
        }`
      ) as Error & { statusCode?: number };
      e.statusCode = 400;
      throw e;
    }
    if (!loaded) {
      const e = new Error(
        `Auth profile "${params.authProfileId}" not found`
      ) as Error & { statusCode?: number };
      e.statusCode = 404;
      throw e;
    }
    storageStateCookies = loaded.storageState.cookies;
    const tokenLookupUrl = params.targetUrl?.trim() || loaded.profile.baseUrl || '';
    if (!effectiveBearerToken && tokenLookupUrl) {
      effectiveBearerToken = extractBearerTokenFromStorageState(
        loaded.storageState.origins,
        tokenLookupUrl
      );
    }
  }

  return {
    ...(normalizedProfileId ? { authProfileId: normalizedProfileId } : {}),
    ...(effectiveBearerToken ? { bearerToken: effectiveBearerToken } : {}),
    ...(effectiveCookieHeader ? { cookieHeader: effectiveCookieHeader } : {}),
    ...(sanitizedAuthHeaders ? { authHeaders: sanitizedAuthHeaders } : {}),
    ...(storageStateCookies ? { storageStateCookies } : {})
  };
}

const GZIP_MIN_BYTES = 8 * 1024;
const MAX_FILE_SLICE_BYTES = 10 * 1024 * 1024;
const LAUNCH_TARGET_TTL_MS = 2 * 60 * 1000;
const VALID_SEVERITIES = new Set<FindingSeverity>(['critical', 'high', 'medium', 'low', 'info']);
const VALID_DECISIONS = new Set<FindingDecision>([
  'pending',
  'accepted',
  'dismissed',
  'false-positive'
]);
const VALID_SUPPRESSION_SCOPES = new Set<SuppressionScope>(['line', 'file', 'folder', 'repo']);
const ALLOWED_SPEC_FILE_RE =
  /(?:\.(?:spec|e2e|e2e-spec|cy|test|pw|playwright)\.(?:ts|tsx|js|jsx|mts|cts))$/i;

function buildSuppressionInputForFinding(
  finding: Finding,
  suppressionScope?: SuppressionScope,
  reason?: string,
  explicitId?: string
): SuppressionInput {
  const scope: SuppressionScope = suppressionScope ?? 'line';
  const normFilePath = finding.filePath.replace(/\\/g, '/').replace(/^\.\//, '');

  let filePattern: string;
  let symbolOrSnippet: string | undefined;

  if (scope === 'repo') {
    filePattern = '*';
  } else if (scope === 'folder') {
    const dir = path.posix.dirname(normFilePath);
    filePattern = dir && dir !== '.' ? `${dir}/**` : '**';
  } else if (scope === 'file') {
    filePattern = normFilePath;
  } else {
    filePattern = normFilePath;
    // Never leave symbolOrSnippet undefined for `line` scope (otherwise loader treats it as file-wide!)
    symbolOrSnippet =
      finding.duplicateMatch?.newSymbol?.trim() ||
      finding.codeSnippet?.trim().slice(0, 80) ||
      finding.evidenceQuote?.trim().slice(0, 80) ||
      `${(finding.title || finding.ruleId).trim().slice(0, 60)}@L${finding.line}`;
  }

  return {
    ...(explicitId ? { id: explicitId } : {}),
    ruleId: finding.ruleId,
    filePattern,
    ...(symbolOrSnippet ? { symbolOrSnippet } : {}),
    scope,
    reason: reason?.trim() || 'Marked as false positive during review'
  };
}

function removeLegacyLineSuppressionOnly(repoPath: string, finding: Finding): void {
  const existing = loadSuppressions(repoPath);
  if (existing.length === 0) return;
  const normPath = finding.filePath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  const targetSnippet = (
    finding.duplicateMatch?.newSymbol ??
    finding.codeSnippet ??
    finding.evidenceQuote ??
    ''
  )
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();

  // Only remove a single exact `line`-scoped suppression for legacy rows (NEVER touch team repo/folder/file rules!)
  const match = existing.find((sup) => {
    if (sup.ruleId !== finding.ruleId) return false;
    if (sup.scope === 'repo' || sup.scope === 'folder' || sup.scope === 'file') return false;
    const pat = sup.filePattern.replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (pat !== normPath) return false;
    if (!sup.symbolOrSnippet) return false;
    if (!targetSnippet) return false;
    const supNorm = sup.symbolOrSnippet.trim().replace(/\s+/g, ' ').toLowerCase();
    return supNorm === targetSnippet || targetSnippet.includes(supNorm) || supNorm.includes(targetSnippet);
  });

  if (match) {
    deleteSuppression(repoPath, match.id);
  }
}

function acceptsGzip(req?: IncomingMessage): boolean {
  const header = req?.headers['accept-encoding'];
  if (typeof header === 'string') {
    return header.toLowerCase().includes('gzip');
  }
  return false;
}

async function sendJson(
  res: ServerResponse,
  statusCode: number,
  data: unknown,
  req?: IncomingMessage
): Promise<void> {
  if (!res.getHeader('Access-Control-Allow-Origin')) {
    setCorsHeaders(res, req);
  }
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const payload = Buffer.from(JSON.stringify(data), 'utf8');

  if (acceptsGzip(req) && payload.byteLength > GZIP_MIN_BYTES) {
    const compressed = await gzipAsync(payload, { level: 5 });
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Origin, Accept-Encoding');
    res.setHeader('Content-Length', compressed.byteLength);
    res.end(compressed);
    return;
  }

  res.setHeader('Content-Length', payload.byteLength);
  res.end(payload);
}

function sendError(
  res: ServerResponse,
  statusCode: number,
  message: string,
  req?: IncomingMessage
): Promise<void> {
  return sendJson(res, statusCode, { error: message }, req);
}

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const maxBytes = 10 * 1024 * 1024; // 10 MB safety cap

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new HttpError(413, 'Request body exceeds 10MB limit');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {} as T;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BadRequestError('Invalid JSON request body');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BadRequestError('Request body must be a JSON object');
  }
  return parsed as T;
}

export interface PrismServerHandle {
  server: http.Server;
  port: number;
  url: string;
  db: PrismDatabase;
  pipeline: ReviewPipelineManager;
  autopilot: AutopilotDaemon;
  close: () => Promise<void>;
}

export interface CreatePrismServerOptions {
  port?: number;
  autopilotConfigPath?: string;
  enableOsNotifications?: boolean;
  authToken?: string;
}

function isTempDbPath(dbPath: string): boolean {
  if (!dbPath || dbPath === ':memory:') return true;
  const resolvedDb = path.resolve(dbPath);
  const candidates = [os.tmpdir(), '/tmp', '/private/tmp'];
  try {
    candidates.push(fsSync.realpathSync(os.tmpdir()));
  } catch {
    // ignore realpath errors on tmpdir
  }
  return candidates.some((dir) => {
    const resolvedDir = path.resolve(dir);
    const rel = path.relative(resolvedDir, resolvedDb);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  });
}

const serverWatchCleanups = new WeakMap<http.Server, Set<() => void>>();

export function createPrismServer(
  db: PrismDatabase = getDb(),
  options: CreatePrismServerOptions = {}
): {
  server: http.Server;
  pipeline: ReviewPipelineManager;
  autopilot: AutopilotDaemon;
  workspaceRunner: WorkspaceRunnerManager;
} {
  const pipeline = new ReviewPipelineManager(db);
  const workspaceRunner = new WorkspaceRunnerManager();
  const isEphemeral = options.port === 0 || isTempDbPath(db.dbPath);
  const tempAutopilotConfigPath =
    !options.autopilotConfigPath && isEphemeral
      ? path.join(
          os.tmpdir(),
          `prism-autopilot-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`
        )
      : undefined;
  const autopilotConfigPath = options.autopilotConfigPath ?? tempAutopilotConfigPath;
  const enableOsNotifications =
    options.enableOsNotifications ??
    (process.platform === 'darwin' &&
      options.port !== undefined &&
      options.port !== 0 &&
      !isEphemeral);
  const autopilot = new AutopilotDaemon({
    ...(autopilotConfigPath ? { configPath: autopilotConfigPath } : {}),
    startPreScan: createPipelinePreScanner(pipeline, db),
    enableOsNotifications
  });
  const activeWatchCleanups = new Set<() => void>();
  const staleArchGraphRuns = new Set<string>();
  const staleSlopRadarRuns = new Set<string>();
  const completingReviews = new Set<string>();
  const latestVerificationByRun = new Map<
    string,
    {
      verification?: PrRuntimeVerificationRun;
      apiReport?: BackendApiVerificationReport;
      prdMarkdown?: string;
      baseUrl?: string;
    }
  >();
  const invalidateRunDerivedCaches = (runId: string): void => {
    staleArchGraphRuns.add(runId);
    staleSlopRadarRuns.add(runId);
  };
  const safePatchRunArtifact = (
    runId: string,
    mutate: (latestRun: ReviewRun) => void
  ): boolean => {
    if (pipeline.isRunDeleted(runId)) return false;
    const latest = db.getRun(runId);
    if (!latest) return false;
    mutate(latest);
    db.saveRun(latest);
    return true;
  };
  const setBoundedVerificationEntry = (
    runId: string,
    entry: {
      verification?: PrRuntimeVerificationRun;
      apiReport?: BackendApiVerificationReport;
      prdMarkdown?: string;
      baseUrl?: string;
    }
  ): void => {
    latestVerificationByRun.delete(runId);
    latestVerificationByRun.set(runId, entry);
    while (latestVerificationByRun.size > 20) {
      const oldestKey = latestVerificationByRun.keys().next().value;
      if (!oldestKey) break;
      latestVerificationByRun.delete(oldestKey);
    }
  };
  const expectedAuthToken =
    (options.authToken ?? process.env.PRISM_ENGINE_TOKEN ?? '').trim() || undefined;
  let cachedEnv: { status: EnvironmentStatus; at: number } | null = null;
  let pendingLaunchTarget: { target: LaunchTarget; storedAt: number } | null = null;

  const isKnownReviewedRepo = async (realRepo: string): Promise<boolean> => {
    const candidates = new Set<string>();
    for (const run of db.listRuns(undefined, 500)) {
      if (run.repoPath) candidates.add(run.repoPath);
    }
    for (const watched of autopilot.getStatus().config.repos) {
      if (watched.repoPath) candidates.add(watched.repoPath);
    }
    for (const raw of candidates) {
      const resolved = path.resolve(expandHomeDir(raw));
      if (resolved === realRepo) return true;
      try {
        if ((await fs.realpath(resolved)) === realRepo) return true;
      } catch {
        // ignore missing historical repo
      }
    }
    return false;
  };

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> => {
    const replyJson = (statusCode: number, data: unknown) => sendJson(res, statusCode, data, req);
    const replyError = (statusCode: number, message: string) =>
      sendError(res, statusCode, message, req);

    try {
      const isCompanion = false;
      const addrObj = server.address();
      const activeServerPort =
        typeof addrObj === 'object' && addrObj ? addrObj.port : options.port;
      if (!isCompanion) {
        // Strict Origin allowlist guard: reject any cross-origin request from untrusted origins with 403 (no CORS header).
        // Requests with NO Origin header (curl/CLI/tests/same-origin) remain allowed.
        const rawOrigin =
          typeof req.headers.origin === 'string' ? req.headers.origin.trim() : undefined;
        if (rawOrigin !== undefined && !isAllowedOrigin(rawOrigin, activeServerPort)) {
          res.statusCode = 403;
          res.setHeader('Vary', 'Origin');
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          const errBuf = Buffer.from(
            JSON.stringify({ error: 'Forbidden: Origin not allowed' }),
            'utf8'
          );
          res.setHeader('Content-Length', errBuf.byteLength);
          res.end(errBuf);
          return;
        }

        setCorsHeaders(res, req, activeServerPort);
      }

      const method = (req.method ?? 'GET').toUpperCase();

      // BUG-H10: Strictly validate req.headers.host BEFORE OPTIONS and BEFORE parsing req.url
      // so neither OPTIONS preflight nor HTTP/1.1 absolute-URI / protocol-relative URI can bypass DNS rebinding guard.
      if (!isCompanion && req.headers.host !== undefined) {
        const hostHeaderHostname = extractHostHeaderHostname(req.headers.host);
        if (!hostHeaderHostname || !ALLOWED_LOOPBACK_HOSTNAMES.has(hostHeaderHostname)) {
          await replyError(403, 'Forbidden: Host header must be loopback');
          return;
        }
      }

      if (method === 'OPTIONS') {
        res.statusCode = 204;
        res.end();
        return;
      }

      const host = req.headers.host || `127.0.0.1:${DEFAULT_ENGINE_PORT}`;
      let url: URL;
      try {
        url = new URL(req.url || '/', `http://${host}`);
      } catch {
        await replyError(400, 'Invalid request URL or Host header');
        return;
      }
      if (!isCompanion && !ALLOWED_LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase())) {
        await replyError(403, 'Forbidden: Host header must be loopback');
        return;
      }
      const pathname = url.pathname.replace(/\/+$/, '') || '/';

      // ── GET /api/ping (<1ms liveness probe, zero subprocesses) ─────────
      if (method === 'GET' && pathname === '/api/ping') {
        const body = JSON.stringify({
          ok: true,
          ts: Date.now(),
          authRequired: Boolean(expectedAuthToken)
        });
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Length', Buffer.byteLength(body));
        res.end(body);
        return;
      }

      // Per-session authentication guard when launched by desktop app with PRISM_ENGINE_TOKEN
      if (
        !isCompanion &&
        expectedAuthToken &&
        !verifyEngineAuthToken(req, url, method, pathname, expectedAuthToken)
      ) {
        await replyError(401, 'Unauthorized: missing or invalid PrismReview engine token');
        return;
      }

      // ── GET /api/app/latest-release (private-repo fallback via authenticated gh CLI) ──
      if (!isCompanion && method === 'GET' && pathname === '/api/app/latest-release') {
        try {
          const { stdout } = await execFileAsync(
            'gh',
            ['api', 'repos/nguyentung164/prism-review/releases/latest'],
            {
              timeout: 8_000,
              maxBuffer: 2 * 1024 * 1024,
              env: process.env,
              windowsHide: true
            }
          );
          const parsed = JSON.parse(stdout || '{}') as {
            tag_name?: string;
            html_url?: string;
            body?: string;
            published_at?: string;
            name?: string;
          };
          const tagName = String(parsed.tag_name ?? '').trim();
          const version = tagName.replace(/^v/i, '');
          await replyJson(200, {
            ok: Boolean(version),
            tagName,
            version,
            name: parsed.name ?? tagName,
            htmlUrl:
              parsed.html_url || 'https://github.com/nguyentung164/prism-review/releases',
            notes: typeof parsed.body === 'string' ? parsed.body : undefined,
            publishedAt: parsed.published_at ?? undefined,
            source: 'gh-cli'
          });
        } catch (err) {
          await replyJson(200, {
            ok: false,
            reason: err instanceof Error ? err.message : String(err),
            htmlUrl: 'https://github.com/nguyentung164/prism-review/releases',
            source: 'gh-cli'
          });
        }
        return;
      }

      // ── GET /api/health ────────────────────────────────────────────────
      if (method === 'GET' && pathname === '/api/health') {
        const refresh = url.searchParams.get('refresh') === '1';
        if (!refresh && cachedEnv && Date.now() - cachedEnv.at < 15_000) {
          await replyJson(200, cachedEnv.status);
          return;
        }
        const status = await detectEnvironment();
        cachedEnv = { status, at: Date.now() };
        await replyJson(200, status);
        return;
      }

      // ── GET /api/repo/info?repoPath=... ────────────────────────────────
      if (method === 'GET' && pathname === '/api/repo/info') {
        const repoPath = url.searchParams.get('repoPath');
        if (!repoPath) {
          await replyError(400, 'Query parameter repoPath is required');
          return;
        }
        const validated = await validateGitRepoPath(repoPath);
        if (!validated.ok) {
          await replyError(validated.statusCode, validated.error);
          return;
        }
        const localOnlyParam = url.searchParams.get('localOnly');
        const localOnly = localOnlyParam === '1' || localOnlyParam === 'true';
        const info = await getRepoInfo(validated.realRepoPath, { localOnly });
        const rawResolved = path.resolve(expandHomeDir(repoPath));
        const hasDna =
          db.getRepoDNA(validated.realRepoPath) !== null ||
          (rawResolved !== validated.realRepoPath && db.getRepoDNA(rawResolved) !== null);
        await replyJson(200, { ...info, repoPath: validated.realRepoPath, hasDna });
        return;
      }

      // ── GET /api/repo/branch-safety?repoPath=...&branch=... ────────────
      if (method === 'GET' && pathname === '/api/repo/branch-safety') {
        const repoPath = url.searchParams.get('repoPath');
        const branch = url.searchParams.get('branch');
        if (!repoPath || !branch) {
          await replyError(400, 'Query parameters repoPath and branch are required');
          return;
        }
        const validated = await validateGitRepoPath(repoPath);
        if (!validated.ok) {
          await replyError(validated.statusCode, validated.error);
          return;
        }
        const check = await inspectLocalBranchSafety(validated.realRepoPath, branch);
        if (!check.result) {
          await replyError(check.statusCode, check.error || 'Không thể kiểm tra trạng thái nhánh');
          return;
        }
        await replyJson(200, check.result);
        return;
      }

      // ── POST /api/repo/delete-branch { repoPath, branch, force?, checkoutBase? } ──
      if (method === 'POST' && pathname === '/api/repo/delete-branch') {
        if (isCompanion) {
          await replyError(403, 'Branch deletion is restricted to Desktop.');
          return;
        }
        const body = await readJsonBody<DeleteLocalBranchRequest>(req);
        if (!body?.repoPath || !body?.branch) {
          await replyError(400, 'Thiếu repoPath hoặc branch');
          return;
        }
        const validated = await validateGitRepoPath(body.repoPath);
        if (!validated.ok) {
          await replyError(validated.statusCode, validated.error);
          return;
        }
        const { statusCode, result } = await deleteLocalBranch(
          validated.realRepoPath,
          body.branch,
          {
            force: Boolean(body.force),
            checkoutBase: body.checkoutBase
          }
        );
        await replyJson(statusCode, result);
        return;
      }

      // ── GET /api/repo/file-slice?repoPath=...&filePath=...&line=...&radius=15&headRef=... ──
      if (method === 'GET' && pathname === '/api/repo/file-slice') {
        const repoPath = url.searchParams.get('repoPath');
        const filePath = url.searchParams.get('filePath');
        if (!repoPath || !filePath) {
          await replyError(400, 'Query parameters repoPath and filePath are required');
          return;
        }
        if (repoPath.includes('\0') || filePath.includes('\0')) {
          await replyError(400, 'Invalid null byte in repoPath or filePath');
          return;
        }
        if (hasGitPathSegment(filePath)) {
          await replyError(403, 'Access denied: cannot read files inside .git directory');
          return;
        }

        const resolvedRepo = path.resolve(expandHomeDir(repoPath));
        const resolvedTarget = path.resolve(resolvedRepo, filePath);
        if (isPathOutsideRoot(resolvedRepo, resolvedTarget)) {
          await replyError(403, 'Access denied: filePath must stay within repoPath');
          return;
        }

        // Resolve realpaths BEFORE stat to prevent symlink existence/size/type oracle outside repoPath
        let realRepo: string;
        try {
          realRepo = await fs.realpath(resolvedRepo);
        } catch (err: unknown) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            await replyError(404, `Repository path not found: ${repoPath}`);
            return;
          }
          throw err;
        }
        if (realRepo === path.parse(realRepo).root) {
          await replyError(403, 'Access denied: filesystem root is not allowed as repoPath');
          return;
        }

        // Enforce valid Git repository boundary for ALL callers (Desktop + Companion)
        // so non-git directories like `/etc` can NEVER be read via file-slice.
        const gitCheck = await validateGitRepoPath(realRepo);
        if (!gitCheck.ok) {
          await replyError(
            gitCheck.statusCode === 404 ? 404 : 403,
            'Access denied: repoPath must be a valid Git repository'
          );
          return;
        }

        // BUG-C09: Companion tokens may ONLY read files inside previously reviewed Git repositories
        if (isCompanion) {
          const knownRepo = await isKnownReviewedRepo(realRepo);
          if (!knownRepo) {
            await replyError(
              403,
              'Access denied: Companion can only read files inside reviewed Git repositories'
            );
            return;
          }
        }

        const rawLine = Number.parseInt(url.searchParams.get('line') ?? '1', 10);
        const rawRadius = Number.parseInt(url.searchParams.get('radius') ?? '15', 10);
        const requestedLine = Number.isFinite(rawLine) && rawLine >= 1 ? rawLine : 1;
        const radius = Number.isFinite(rawRadius) ? Math.max(0, Math.min(200, rawRadius)) : 15;

        let requestedRef =
          (url.searchParams.get('headRef') ?? url.searchParams.get('ref') ?? '').trim() ||
          undefined;
        const sliceRunId = url.searchParams.get('runId')?.trim();
        if (!requestedRef && sliceRunId) {
          const sliceRun = db.getRun(sliceRunId);
          if (sliceRun && sliceRun.pr.source !== 'working-tree') {
            const sliceRunRealRepo = await fs
              .realpath(expandHomeDir(sliceRun.repoPath))
              .catch(() => path.resolve(expandHomeDir(sliceRun.repoPath)));
            if (sliceRunRealRepo === realRepo) {
              requestedRef = sliceRun.headCommitSha || sliceRun.pr.headRef || undefined;
            }
          }
        }
        if (requestedRef && !isSafeGitRefForFileSlice(requestedRef)) {
          await replyError(400, 'Invalid headRef parameter');
          return;
        }

        const relPosixInput = path.relative(resolvedRepo, resolvedTarget).split(path.sep).join('/');
        let buf: Buffer | null = null;
        let safeRelPosix = relPosixInput;
        let displayAbsPath = isCompanion ? '' : path.resolve(realRepo, relPosixInput);

        // When headRef is specified, read exact revision via `git show <headRef>:./<filePath>`
        // (leading `./` resolves relative to cwd `realRepo`, preventing monorepo subdirectory fallback to disk)
        if (requestedRef) {
          try {
            const { stdout } = await execFileAsync(
              'git',
              ['show', `${requestedRef}:./${relPosixInput}`],
              {
                cwd: realRepo,
                encoding: 'buffer',
                timeout: 5_000,
                maxBuffer: MAX_FILE_SLICE_BYTES + 1024,
                windowsHide: true
              }
            );
            const gitBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
            if (gitBuf.byteLength > MAX_FILE_SLICE_BYTES) {
              await replyError(413, 'File is too large to slice');
              return;
            }
            if (isBinaryBuffer(gitBuf)) {
              await replyError(400, `Cannot preview binary file: ${filePath}`);
              return;
            }
            buf = gitBuf;
          } catch {
            // Fall through to working tree disk read if ref/file isn't in git object store
          }
        }

        if (buf === null) {
          let realTarget: string;
          try {
            realTarget = await fs.realpath(resolvedTarget);
          } catch (err: unknown) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === 'ENOENT' || code === 'ENOTDIR') {
              await replyError(404, `File not found: ${filePath}`);
              return;
            }
            throw err;
          }

          if (isPathOutsideRoot(realRepo, realTarget)) {
            await replyError(403, 'Access denied: symlink escapes repoPath');
            return;
          }

          // BUG-C09: Re-check .git segment AFTER fs.realpath() to block internal symlinks like src/link -> ../.git/config
          const relAfterReal = path.relative(realRepo, realTarget);
          if (hasGitPathSegment(relAfterReal)) {
            await replyError(403, 'Access denied: cannot read files inside .git directory');
            return;
          }

          let stat;
          try {
            stat = await fs.stat(realTarget);
          } catch (err: unknown) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === 'ENOENT' || code === 'ENOTDIR') {
              await replyError(404, `File not found: ${filePath}`);
              return;
            }
            throw err;
          }

          if (!stat.isFile()) {
            await replyError(400, `Path is not a file: ${filePath}`);
            return;
          }
          if (stat.size > MAX_FILE_SLICE_BYTES) {
            await replyError(413, 'File is too large to slice');
            return;
          }

          const diskBuf = await fs.readFile(realTarget);
          if (isBinaryBuffer(diskBuf)) {
            await replyError(400, `Cannot preview binary file: ${filePath}`);
            return;
          }

          buf = diskBuf;
          safeRelPosix = relAfterReal.split(path.sep).join('/');
          displayAbsPath = isCompanion ? '' : realTarget;
        }

        const content = buf.toString('utf8');
        const allLines = content.split(/\r?\n/);
        // Eliminate phantom +1 trailing empty line when file ends with a newline terminator
        if (allLines.length > 1 && allLines[allLines.length - 1] === '') {
          allLines.pop();
        }
        const totalLines = allLines.length;
        const highlightLine = Math.max(1, Math.min(Math.max(1, totalLines), requestedLine));
        const startLine = Math.max(1, highlightLine - radius);
        const endLine = Math.min(totalLines, highlightLine + radius);

        const lines: FileSliceLine[] = [];
        for (let ln = startLine; ln <= endLine; ln++) {
          lines.push({
            lineNumber: ln,
            content: allLines[ln - 1] ?? '',
            isHighlight: ln === highlightLine
          });
        }

        const slice: FileSliceResponse = {
          filePath: safeRelPosix,
          absolutePath: displayAbsPath,
          startLine,
          endLine,
          totalLines,
          highlightLine,
          lines
        };
        await replyJson(200, slice);
        return;
      }

      // ── GET /api/repo/dna?repoPath=... ─────────────────────────────────
      if (method === 'GET' && pathname === '/api/repo/dna') {
        const repoPath = url.searchParams.get('repoPath');
        if (!repoPath) {
          await replyError(400, 'Query parameter repoPath is required');
          return;
        }
        const expanded = path.resolve(expandHomeDir(repoPath));
        const normalizedPath = await canonicalizeRepoPathForLookup(repoPath);
        const dna =
          db.getRepoDNA(normalizedPath) ??
          (expanded !== normalizedPath ? db.getRepoDNA(expanded) : null);
        await replyJson(200, dna);
        return;
      }

      // ── POST /api/repo/dna { repoPath, force?, baseRef? } ──────────────
      if (method === 'POST' && pathname === '/api/repo/dna') {
        const body = await readJsonBody<{ repoPath?: string; force?: boolean; baseRef?: string }>(
          req
        );
        if (!body.repoPath) {
          await replyError(400, 'repoPath is required');
          return;
        }
        const validated = await validateGitRepoPath(body.repoPath);
        if (!validated.ok) {
          await replyError(validated.statusCode, validated.error);
          return;
        }
        const normalizedBaseRef =
          typeof body.baseRef === 'string' && body.baseRef.trim().length > 0
            ? body.baseRef.trim()
            : undefined;
        if (normalizedBaseRef && normalizedBaseRef.startsWith('-')) {
          await replyError(400, 'Invalid baseRef: refs cannot start with "-"');
          return;
        }
        if (!body.force) {
          const expectedCommitSha = await getHeadCommitSha(
            validated.realRepoPath,
            normalizedBaseRef ?? 'HEAD'
          ).catch(() => undefined);
          const cached = db.getRepoDNA(validated.realRepoPath, {
            baseRef: normalizedBaseRef ?? '',
            commitSha: expectedCommitSha
          });
          if (cached) {
            await replyJson(200, cached);
            return;
          }
        }
        const dna = await scanRepoDNA(
          validated.realRepoPath,
          normalizedBaseRef ? { baseRef: normalizedBaseRef } : undefined
        );
        db.saveRepoDNA(dna, { baseRef: normalizedBaseRef });
        await replyJson(200, dna);
        return;
      }

      // ── GET /api/rules/discover?repoPath=...&extraFile=... ─────────────
      if (method === 'GET' && pathname === '/api/rules/discover') {
        if (isCompanion) {
          await replyError(403, 'Rule discovery is restricted to Desktop.');
          return;
        }
        const repoPath = url.searchParams.get('repoPath');
        if (!repoPath) {
          await replyError(400, 'Query parameter repoPath is required');
          return;
        }
        const validated = await validateGitRepoPath(repoPath);
        if (!validated.ok) {
          await replyError(validated.statusCode, validated.error);
          return;
        }
        const extraFiles = url.searchParams
          .getAll('extraFile')
          .map((s) => s.trim())
          .filter(Boolean);
        const discovered = await discoverRepoInstructions(
          validated.realRepoPath,
          extraFiles.length > 0 ? extraFiles : undefined
        );
        await replyJson(200, discovered);
        return;
      }

      // ── POST /api/rules/import-repo ────────────────────────────────────
      if (method === 'POST' && pathname === '/api/rules/import-repo') {
        const body = await readJsonBody<Partial<ImportRepoRulesRequest>>(req);
        if (!body.repoPath) {
          await replyError(400, 'repoPath is required');
          return;
        }
        const validated = await validateWritableRepoDir(body.repoPath);
        if (!validated.ok) {
          await replyError(validated.statusCode, validated.error);
          return;
        }
        const importAbort = new AbortController();
        const onClientClose = () => {
          if (!res.writableEnded) {
            importAbort.abort();
          }
        };
        res.once('close', onClientClose);
        try {
          const imported = await importRepoRules(
            {
              repoPath: validated.realRepoPath,
              filePaths: body.filePaths,
              extraFilePaths: body.extraFilePaths,
              provider: body.provider,
              save: body.save,
              maxRulesPerFile: body.maxRulesPerFile
            },
            db,
            { signal: importAbort.signal }
          );
          if (!res.writableEnded && !importAbort.signal.aborted) {
            await replyJson(200, imported);
          }
        } catch (err) {
          if (!res.writableEnded && !importAbort.signal.aborted) {
            await replyError(
              extractErrorStatusCode(err, 500),
              err instanceof Error ? err.message : String(err)
            );
          }
        } finally {
          res.off('close', onClientClose);
        }
        return;
      }

      // ── Remote Repo & Isolated PR Workspaces (Desktop loopback only) ───
      if (pathname === '/api/workspaces' || pathname.startsWith('/api/workspaces/')) {

        // POST /api/workspaces/remote/inspect
        if (method === 'POST' && pathname === '/api/workspaces/remote/inspect') {
          const body = await readJsonBody<Partial<RemoteRepoInspectRequest>>(req);
          if (!body.url || typeof body.url !== 'string' || !body.url.trim()) {
            await replyError(400, 'url is required');
            return;
          }
          try {
            const inspected = await inspectRemoteRepo(body.url.trim(), workspaceRunner);
            await replyJson(200, inspected);
          } catch (err) {
            await replyError(400, err instanceof Error ? err.message : String(err));
          }
          return;
        }

        // GET /api/workspaces
        if (method === 'GET' && pathname === '/api/workspaces') {
          const includeSize = url.searchParams.get('includeSize') !== '0';
          const list = await listIsolatedWorkspaces(workspaceRunner, { includeSize });
          await replyJson(200, list);
          return;
        }

        // POST /api/workspaces/prepare
        if (method === 'POST' && pathname === '/api/workspaces/prepare') {
          const body = await readJsonBody<Partial<PrepareIsolatedWorkspaceRequest>>(req);
          if (!body.remoteUrl && !body.sourceRepoPath) {
            await replyError(400, 'remoteUrl or sourceRepoPath is required');
            return;
          }
          let validatedLocalSource: string | undefined;
          if (body.sourceRepoPath) {
            const validated = await validateGitRepoPath(body.sourceRepoPath);
            if (!validated.ok) {
              await replyError(validated.statusCode, validated.error);
              return;
            }
            validatedLocalSource = validated.realRepoPath;
          }
          try {
            const prepared = await prepareIsolatedPrWorkspace(
              {
                remoteUrl: body.remoteUrl?.trim() || undefined,
                sourceRepoPath: validatedLocalSource,
                prNumber: typeof body.prNumber === 'number' ? body.prNumber : undefined,
                prTitle: body.prTitle?.trim() || undefined,
                baseRef: body.baseRef?.trim() || undefined,
                headRef: body.headRef?.trim() || undefined,
                forceRefresh: Boolean(body.forceRefresh)
              },
              workspaceRunner
            );
            const linkRunId = body.linkRunId?.trim();
            if (linkRunId) {
              const existingRun = db.getRun(linkRunId);
              if (existingRun) {
                await linkRunToIsolatedWorkspace(prepared.workspace.id, linkRunId).catch(() => {});
                if (!prepared.workspace.runIds.includes(linkRunId)) {
                  prepared.workspace.runIds = [linkRunId, ...prepared.workspace.runIds];
                }
                const ws = prepared.workspace;
                db.saveRun({
                  ...existingRun,
                  isolatedWorkspace: {
                    id: ws.id,
                    workspacePath: ws.workspacePath,
                    kind: ws.kind,
                    repoName: ws.repoName,
                    ...(ws.remoteUrl ? { remoteUrl: ws.remoteUrl } : {}),
                    ...(ws.sourceRepoPath ? { sourceRepoPath: ws.sourceRepoPath } : {}),
                    ...(typeof ws.prNumber === 'number' ? { prNumber: ws.prNumber } : {}),
                    baseRef: ws.baseRef,
                    headRef: ws.headRef
                  }
                });
              }
            }
            await replyJson(200, prepared);
          } catch (err) {
            await replyError(400, err instanceof Error ? err.message : String(err));
          }
          return;
        }

        // POST /api/workspaces/cleanup
        if (method === 'POST' && pathname === '/api/workspaces/cleanup') {
          const body = await readJsonBody<{ includeMirrors?: boolean }>(req);
          const result = await cleanupAllIsolatedWorkspaces(workspaceRunner, {
            includeMirrors: Boolean(body.includeMirrors)
          });
          await replyJson(200, result);
          return;
        }

        // DELETE /api/workspaces/mirrors/:mirrorId
        const mirrorDeleteMatch = pathname.match(/^\/api\/workspaces\/mirrors\/([^/]+)$/);
        if (method === 'DELETE' && mirrorDeleteMatch) {
          const mirrorId = safeDecodeParam(mirrorDeleteMatch[1]);
          try {
            const result = await deleteWorkspaceMirror(mirrorId, workspaceRunner);
            await replyJson(200, result);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            await replyError(msg.includes('not found') ? 404 : 400, msg);
          }
          return;
        }

        // POST /api/workspaces/:workspaceId/run
        const wsRunMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/run$/);
        if (method === 'POST' && wsRunMatch) {
          if (isCompanion) {
            await replyError(403, 'Running workspace shell commands is restricted to Desktop.');
            return;
          }
          const workspaceId = safeDecodeParam(wsRunMatch[1]);
          const ws = await getIsolatedWorkspaceById(workspaceId, workspaceRunner, {
            includeSize: false,
            includePresets: false
          });
          if (!ws || !ws.existsOnDisk) {
            await replyError(404, `Isolated workspace "${workspaceId}" not found on disk.`);
            return;
          }
          const body = await readJsonBody<Partial<RunWorkspaceCommandRequest>>(req);
          if (!body.command || typeof body.command !== 'string' || !body.command.trim()) {
            await replyError(400, 'command is required');
            return;
          }
          try {
            const proc = await workspaceRunner.startCommand(ws.id, ws.workspacePath, {
              presetId: body.presetId,
              label: body.label,
              kind: body.kind,
              cwdRelative: body.cwdRelative,
              command: body.command.trim()
            });
            await replyJson(200, proc);
          } catch (err) {
            await replyError(400, err instanceof Error ? err.message : String(err));
          }
          return;
        }

        // GET /api/workspaces/:workspaceId/processes
        const wsProcsMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/processes$/);
        if (method === 'GET' && wsProcsMatch) {
          const workspaceId = safeDecodeParam(wsProcsMatch[1]);
          const ws = await getIsolatedWorkspaceById(workspaceId, workspaceRunner, {
            includeSize: false,
            includePresets: false
          });
          if (!ws) {
            await replyError(404, `Isolated workspace "${workspaceId}" not found.`);
            return;
          }
          await replyJson(200, { processes: workspaceRunner.listProcesses(ws.id) });
          return;
        }

        // GET /api/workspaces/:workspaceId/stream (SSE real-time logs & status)
        const wsStreamMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/stream$/);
        if (method === 'GET' && wsStreamMatch) {
          const workspaceId = safeDecodeParam(wsStreamMatch[1]);
          const ws = await getIsolatedWorkspaceById(workspaceId, workspaceRunner, {
            includeSize: false,
            includePresets: false
          });
          if (!ws) {
            await replyError(404, `Isolated workspace "${workspaceId}" not found.`);
            return;
          }
          setCorsHeaders(res, req);
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no'
          });
          const writeEvent = (eventName: string, payload: unknown) => {
            if (res.writableEnded || res.destroyed) return;
            res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
          };
          writeEvent('snapshot', { processes: workspaceRunner.listProcesses(ws.id) });
          const unsub = workspaceRunner.subscribe(ws.id, (ev) => {
            writeEvent(ev.type, ev);
          });
          const heartbeat = setInterval(() => {
            if (res.writableEnded || res.destroyed) {
              cleanup();
              return;
            }
            res.write(': keepalive\n\n');
          }, 15_000);
          heartbeat.unref?.();
          const cleanup = () => {
            clearInterval(heartbeat);
            unsub();
            activeWatchCleanups.delete(cleanup);
            if (!res.writableEnded && !res.destroyed) {
              res.end();
            }
          };
          activeWatchCleanups.add(cleanup);
          req.on('close', cleanup);
          res.on('close', cleanup);
          return;
        }

        // POST /api/workspaces/:workspaceId/processes/:processId/stop
        const wsStopMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/processes\/([^/]+)\/stop$/);
        if (method === 'POST' && wsStopMatch) {
          const workspaceId = safeDecodeParam(wsStopMatch[1]);
          const processId = safeDecodeParam(wsStopMatch[2]);
          const proc = workspaceRunner.getProcess(processId);
          if (!proc || proc.workspaceId !== workspaceId) {
            await replyError(404, `Process "${processId}" not found in workspace "${workspaceId}".`);
            return;
          }
          const stopped = await workspaceRunner.stopProcess(processId);
          await replyJson(200, stopped);
          return;
        }

        // POST /api/workspaces/:workspaceId/open-folder
        const wsOpenFolderMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/open-folder$/);
        if (method === 'POST' && wsOpenFolderMatch) {
          const workspaceId = safeDecodeParam(wsOpenFolderMatch[1]);
          const ws = await getIsolatedWorkspaceById(workspaceId, workspaceRunner, {
            includeSize: false,
            includePresets: false
          });
          if (!ws || !ws.existsOnDisk) {
            await replyError(404, `Isolated workspace "${workspaceId}" not found on disk.`);
            return;
          }
          const opened = await openFolderInOsExplorer(ws.workspacePath);
          await replyJson(opened.ok ? 200 : 400, opened);
          return;
        }

        // GET /api/workspaces/:workspaceId
        const wsDetailMatch = pathname.match(/^\/api\/workspaces\/([^/]+)$/);
        if (method === 'GET' && wsDetailMatch) {
          const workspaceId = safeDecodeParam(wsDetailMatch[1]);
          const ws = await getIsolatedWorkspaceById(workspaceId, workspaceRunner, {
            includeSize: true,
            includePresets: true
          });
          if (!ws) {
            await replyError(404, `Isolated workspace "${workspaceId}" not found.`);
            return;
          }
          await replyJson(200, ws);
          return;
        }

        // DELETE /api/workspaces/:workspaceId?deleteRuns=1
        if (method === 'DELETE' && wsDetailMatch) {
          const workspaceId = safeDecodeParam(wsDetailMatch[1]);
          const deleteRuns = url.searchParams.get('deleteRuns') === '1';
          try {
            const wsBeforeDelete = !deleteRuns
              ? await getIsolatedWorkspaceById(workspaceId, workspaceRunner, {
                  includeSize: false,
                  includePresets: false
                })
              : null;
            const result = await deleteIsolatedWorkspace(workspaceId, workspaceRunner, {
              deleteRuns,
              onDeleteRun: (runId) => {
                pipeline.markRunDeleted(runId);
                db.deleteRun(runId);
                staleArchGraphRuns.delete(runId);
                staleSlopRadarRuns.delete(runId);
                latestVerificationByRun.delete(runId);
              }
            });
            if (!deleteRuns && wsBeforeDelete) {
              for (const runId of wsBeforeDelete.runIds) {
                const run = db.getRun(runId);
                if (run && run.isolatedWorkspace?.id === workspaceId) {
                  const { isolatedWorkspace: _removed, ...rest } = run;
                  db.saveRun(rest);
                }
              }
            }
            await replyJson(200, result);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            await replyError(msg.includes('not found') ? 404 : 400, msg);
          }
          return;
        }
      }

      // ── GET /api/inbox?repoPaths=... ───────────────────────────────────
      if (method === 'GET' && pathname === '/api/inbox') {
        const repoPaths: string[] = [];
        // Repeated `repoPath` params are taken verbatim (preserves paths containing commas)
        for (const single of url.searchParams.getAll('repoPath')) {
          const trimmed = single.trim();
          if (trimmed) repoPaths.push(trimmed);
        }
        // Legacy comma-separated `repoPaths` param
        for (const raw of url.searchParams.getAll('repoPaths')) {
          for (const part of raw.split(',')) {
            const trimmed = part.trim();
            if (trimmed) repoPaths.push(trimmed);
          }
        }
        const inbox = await fetchMultiPrInbox(repoPaths);
        await replyJson(200, inbox);
        return;
      }

      // ── POST /api/launch-target (CLI -> Desktop handoff) ───────────────
      if (method === 'POST' && pathname === '/api/launch-target') {
        const body = await readJsonBody<Partial<LaunchTarget>>(req);
        if (!body.repoPath || typeof body.repoPath !== 'string' || !body.repoPath.trim()) {
          await replyError(400, 'repoPath is required');
          return;
        }
        if (
          body.workingTreeMode !== undefined &&
          (typeof body.workingTreeMode !== 'string' ||
            !VALID_WORKING_TREE_MODES.has(body.workingTreeMode))
        ) {
          await replyError(400, 'Invalid workingTreeMode: must be "all", "staged", or "unstaged"');
          return;
        }
        const target: LaunchTarget = {
          repoPath: body.repoPath.trim(),
          ...(typeof body.prNumber === 'number' ? { prNumber: body.prNumber } : {}),
          ...(body.workingTreeMode ? { workingTreeMode: body.workingTreeMode } : {}),
          ...(body.baseRef ? { baseRef: body.baseRef } : {}),
          ...(body.headRef ? { headRef: body.headRef } : {}),
          createdAt: body.createdAt || new Date().toISOString()
        };
        pendingLaunchTarget = { target, storedAt: Date.now() };
        await replyJson(200, { ok: true, target });
        return;
      }

      // ── GET /api/launch-target (consume once, 2-minute TTL) ────────────
      if (method === 'GET' && pathname === '/api/launch-target') {
        if (!pendingLaunchTarget) {
          await replyJson(200, null);
          return;
        }
        const expired = Date.now() - pendingLaunchTarget.storedAt > LAUNCH_TARGET_TTL_MS;
        const target = expired ? null : pendingLaunchTarget.target;
        pendingLaunchTarget = null;
        await replyJson(200, target);
        return;
      }

      // ── GET /api/rules?repoPath=... ────────────────────────────────────
      if (method === 'GET' && pathname === '/api/rules') {
        const repoPath = url.searchParams.get('repoPath');
        if (!repoPath) {
          await replyError(400, 'Query parameter repoPath is required');
          return;
        }
        const rules = loadEffectiveRules(repoPath);
        const suppressions = loadSuppressions(repoPath);
        const stats = db.getRulePrecisionStats(repoPath);
        const scope = describeRuleScope(createRepoReader(repoPath), rules);
        await replyJson(200, { rules, suppressions, stats, ...scope });
        return;
      }

      // ── POST /api/rules/dry-run ────────────────────────────────────────
      if (method === 'POST' && pathname === '/api/rules/dry-run') {
        const body = await readJsonBody<Partial<DryRunRuleRequest>>(req);
        if (!body.rule) {
          await replyError(400, 'rule is required');
          return;
        }
        const run = body.runId ? db.getRun(body.runId) : null;
        const result = dryRunRule(
          {
            repoPath: body.repoPath || run?.repoPath || process.cwd(),
            rule: body.rule,
            runId: body.runId,
            mustMatch: body.mustMatch,
            mustNotMatch: body.mustNotMatch
          },
          run
        );
        await replyJson(200, result);
        return;
      }

      // ── POST /api/rules { repoPath, rule } ─────────────────────────────
      if (method === 'POST' && pathname === '/api/rules') {
        if (isCompanion) {
          await replyError(403, 'Modifying project rules is restricted to Desktop.');
          return;
        }
        const body = await readJsonBody<{ repoPath?: string; rule?: ReviewRule }>(req);
        if (!body.repoPath || !body.rule) {
          await replyError(400, 'repoPath and rule are required');
          return;
        }
        const validatedRepo = await validateWritableRepoDir(body.repoPath);
        if (!validatedRepo.ok) {
          await replyError(validatedRepo.statusCode, validatedRepo.error);
          return;
        }
        const rule = body.rule;
        if (typeof rule.id !== 'string' || !rule.id.trim()) {
          await replyError(400, 'rule.id must be a non-empty string');
          return;
        }
        if (typeof rule.name !== 'string' || !rule.name.trim()) {
          await replyError(400, 'rule.name must be a non-empty string');
          return;
        }
        if (!Array.isArray(rule.globs) || rule.globs.length === 0) {
          await replyError(400, 'rule.globs must be a non-empty array of glob patterns');
          return;
        }

        const VALID_RULE_ENGINES = new Set([
          'ast-builtin',
          'ast-regex',
          'ast-grep',
          'structure',
          'duplicate',
          'consistency',
          'ai-scoped'
        ]);
        if (typeof rule.engine !== 'string' || !VALID_RULE_ENGINES.has(rule.engine)) {
          await replyError(
            400,
            `Invalid rule.engine "${String(rule.engine)}". Must be one of: ${[...VALID_RULE_ENGINES].join(', ')}`
          );
          return;
        }

        // ReDoS & Syntax Safety Guard before persisting rule to disk
        if (rule.engine === 'ast-regex') {
          if (typeof rule.pattern !== 'string' || !rule.pattern.trim()) {
            await replyError(400, 'ast-regex rule requires a non-empty regex pattern');
            return;
          }
          const safety = checkRegexSafety(rule.pattern);
          if (!safety.safe) {
            await replyError(400, safety.warning || 'Unsafe or invalid regex pattern');
            return;
          }
        } else if (rule.engine === 'structure' && typeof rule.pattern === 'string' && rule.pattern.trim()) {
          const safety = checkRegexSafety(rule.pattern);
          if (!safety.safe) {
            await replyError(400, safety.warning || 'Unsafe or invalid regex pattern');
            return;
          }
        } else if (rule.engine === 'ast-grep') {
          if (typeof rule.pattern !== 'string' || !rule.pattern.trim()) {
            await replyError(400, 'ast-grep rule requires a non-empty structural pattern');
            return;
          }
          const astValidation = validateAstGrepPattern(rule.pattern, rule.astGrepLanguage);
          if (!astValidation.valid) {
            await replyError(400, astValidation.error || 'Invalid ast-grep pattern');
            return;
          }
        }

        if (rule.enabled && rule.mode !== 'shadow' && rule.requiresSampleValidation) {
          const issue = sampleValidationError(rule);
          if (issue) {
            await replyError(400, issue);
            return;
          }
        }
        const rules = saveRule(validatedRepo.realRepoPath, rule);
        await replyJson(200, { rules });
        return;
      }

      // ── POST /api/rules/compile ────────────────────────────────────────
      if (method === 'POST' && pathname === '/api/rules/compile') {
        const body = await readJsonBody<CompileRuleRequest>(req);
        if (!body.naturalLanguage) {
          await replyError(400, 'naturalLanguage is required');
          return;
        }
        const compileAbort = new AbortController();
        const onCompileClose = () => {
          if (!res.writableEnded) {
            compileAbort.abort();
          }
        };
        res.once('close', onCompileClose);
        try {
          const compiled = await compileNaturalLanguageRule(
            {
              repoPath: body.repoPath || process.cwd(),
              naturalLanguage: body.naturalLanguage,
              sampleCode: body.sampleCode,
              provider: body.provider ?? 'heuristic'
            },
            db,
            { signal: compileAbort.signal }
          );
          if (!res.writableEnded && !compileAbort.signal.aborted) {
            await replyJson(200, compiled);
          }
        } catch (err) {
          if (!res.writableEnded && !compileAbort.signal.aborted) {
            const fallbackStatus =
              err instanceof Error && err.name === 'RuleCompilerBudgetBlockedError' ? 402 : 500;
            await replyError(
              extractErrorStatusCode(err, fallbackStatus),
              err instanceof Error ? err.message : String(err)
            );
          }
        } finally {
          res.off('close', onCompileClose);
        }
        return;
      }

      // ── DELETE /api/rules/:ruleId?repoPath=... ─────────────────────────
      const deleteRuleMatch = pathname.match(/^\/api\/rules\/([^/]+)$/);
      if (method === 'DELETE' && deleteRuleMatch) {
        const ruleId = safeDecodeParam(deleteRuleMatch[1]);
        const repoPath = url.searchParams.get('repoPath');
        if (!repoPath) {
          await replyError(400, 'Query parameter repoPath is required');
          return;
        }
        const validatedRepo = await validateWritableRepoDir(repoPath);
        if (!validatedRepo.ok) {
          await replyError(validatedRepo.statusCode, validatedRepo.error);
          return;
        }
        const rules = deleteRule(validatedRepo.realRepoPath, ruleId);
        await replyJson(200, { rules });
        return;
      }

      // ── POST /api/suppressions { repoPath, suppression } ───────────────
      if (method === 'POST' && pathname === '/api/suppressions') {
        const body = await readJsonBody<{
          repoPath?: string;
          suppression?: Omit<FalsePositiveSuppression, 'id' | 'createdAt'> & {
            id?: string;
            createdAt?: string;
          };
        }>(req);
        if (
          !body.repoPath ||
          !body.suppression ||
          typeof body.suppression !== 'object' ||
          Array.isArray(body.suppression)
        ) {
          await replyError(400, 'repoPath and suppression object are required');
          return;
        }
        const validatedRepo = await validateWritableRepoDir(body.repoPath);
        if (!validatedRepo.ok) {
          await replyError(validatedRepo.statusCode, validatedRepo.error);
          return;
        }
        const sup = body.suppression;
        if (sup.scope !== undefined && !VALID_SUPPRESSION_SCOPES.has(sup.scope)) {
          await replyError(400, 'Invalid suppression scope');
          return;
        }
        if (typeof sup.ruleId !== 'string' || sup.ruleId.trim().length === 0) {
          await replyError(400, 'suppression.ruleId must be a non-empty string');
          return;
        }
        const trimmedRuleId = sup.ruleId.trim();
        if (
          trimmedRuleId === '*' ||
          trimmedRuleId === '**' ||
          trimmedRuleId === '*/*' ||
          trimmedRuleId === '**/*'
        ) {
          await replyError(
            400,
            'Wildcard ruleId ("*", "**", "*/*") is not allowed in suppressions'
          );
          return;
        }
        if (typeof sup.filePattern !== 'string' || sup.filePattern.trim().length === 0) {
          await replyError(400, 'suppression.filePattern must be a non-empty string');
          return;
        }
        const normFilePattern = sup.filePattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
        if (normFilePattern.startsWith('!')) {
          await replyError(400, 'Negation filePattern is not allowed in suppressions');
          return;
        }
        if (
          normFilePattern === '*/*' ||
          (sup.scope !== 'repo' &&
            (normFilePattern === '*' || normFilePattern === '**' || normFilePattern === '**/*'))
        ) {
          await replyError(
            400,
            'Wildcard filePattern ("*", "**", "*/*") is only permitted with explicit scope="repo" and a specific ruleId'
          );
          return;
        }
        if (sup.reason !== undefined && typeof sup.reason !== 'string') {
          await replyError(400, 'suppression.reason must be a string');
          return;
        }
        if (sup.symbolOrSnippet !== undefined && typeof sup.symbolOrSnippet !== 'string') {
          await replyError(400, 'suppression.symbolOrSnippet must be a string');
          return;
        }
        if (sup.scope === 'line' && !(sup.symbolOrSnippet && sup.symbolOrSnippet.trim().length > 0)) {
          await replyError(400, 'Line-scoped suppression requires a non-empty symbolOrSnippet');
          return;
        }

        // Guard against symlinked or dangling `.review-rules` / `suppressions.json` BEFORE write
        const rulesDirCandidate = path.join(validatedRepo.realRepoPath, '.review-rules');
        for (const checkTarget of [
          rulesDirCandidate,
          path.join(rulesDirCandidate, 'suppressions.json')
        ]) {
          try {
            const lstat = await fs.lstat(checkTarget);
            if (lstat.isSymbolicLink()) {
              await replyError(
                400,
                `Refusing to write suppressions through symlink: ${path.basename(checkTarget)}`
              );
              return;
            }
          } catch (lstatErr) {
            const code = (lstatErr as NodeJS.ErrnoException | undefined)?.code;
            if (code !== 'ENOENT') {
              await replyError(
                400,
                lstatErr instanceof Error ? lstatErr.message : 'Invalid .review-rules path'
              );
              return;
            }
          }
        }

        try {
          const suppressions = saveSuppression(validatedRepo.realRepoPath, sup);
          await replyJson(200, { suppressions });
        } catch (err) {
          await replyError(
            extractErrorStatusCode(err, 400),
            err instanceof Error ? err.message : String(err)
          );
        }
        return;
      }

      // ── DELETE /api/suppressions/:id?repoPath=... ──────────────────────
      const deleteSupMatch = pathname.match(/^\/api\/suppressions\/([^/]+)$/);
      if (method === 'DELETE' && deleteSupMatch) {
        const supId = safeDecodeParam(deleteSupMatch[1]);
        const repoPath = url.searchParams.get('repoPath');
        if (!repoPath) {
          await replyError(400, 'Query parameter repoPath is required');
          return;
        }
        const validatedRepo = await validateWritableRepoDir(repoPath);
        if (!validatedRepo.ok) {
          await replyError(validatedRepo.statusCode, validatedRepo.error);
          return;
        }
        const suppressions = deleteSuppression(validatedRepo.realRepoPath, supId);
        await replyJson(200, { suppressions });
        return;
      }

      // ── GET /api/editors ───────────────────────────────────────────────
      if (method === 'GET' && pathname === '/api/editors') {
        const editors = await detectInstalledEditors();
        await replyJson(200, editors);
        return;
      }

      // ── GET /api/ai/budget ─────────────────────────────────────────────
      if (method === 'GET' && pathname === '/api/ai/budget') {
        const status = db.getAiBudgetStatus();
        await replyJson(200, status);
        return;
      }

      // ── PUT /api/ai/budget ─────────────────────────────────────────────
      if (method === 'PUT' && pathname === '/api/ai/budget') {
        const body = await readJsonBody<
          Partial<AiBudgetSettings> & { perPrCostLimitUsd?: unknown }
        >(req);
        const nonNegativeFields: Array<[string, unknown]> = [
          ['monthlyLimitUsd', body.monthlyLimitUsd],
          ['dailyTokenLimit', body.dailyTokenLimit],
          ['maxPerRunUsd', body.maxPerRunUsd],
          ['perPrCostLimitUsd', body.perPrCostLimitUsd],
          ['accounts.claude.monthlyLimitUsd', body.accounts?.claude?.monthlyLimitUsd],
          ['accounts.claude.dailyTokenLimit', body.accounts?.claude?.dailyTokenLimit],
          ['accounts.claude.inputPricePer1M', body.accounts?.claude?.inputPricePer1M],
          ['accounts.claude.outputPricePer1M', body.accounts?.claude?.outputPricePer1M],
          ['accounts.codex.monthlyLimitUsd', body.accounts?.codex?.monthlyLimitUsd],
          ['accounts.codex.dailyTokenLimit', body.accounts?.codex?.dailyTokenLimit],
          ['accounts.codex.inputPricePer1M', body.accounts?.codex?.inputPricePer1M],
          ['accounts.codex.outputPricePer1M', body.accounts?.codex?.outputPricePer1M]
        ];
        for (const [fieldName, value] of nonNegativeFields) {
          if (value !== undefined) {
            if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
              await replyError(400, `Invalid ${fieldName}: must be a non-negative finite number`);
              return;
            }
          }
        }
        for (const account of ['claude', 'codex'] as const) {
          const model = body.accounts?.[account]?.defaultModel;
          if (model !== undefined && model !== '' && !isValidAiModelId(model)) {
            await replyError(400, `Model mặc định của ${account} cần là một mã model hợp lệ.`);
            return;
          }
        }
        if (
          body.usdToVndRate !== undefined &&
          (typeof body.usdToVndRate !== 'number' ||
            !Number.isFinite(body.usdToVndRate) ||
            body.usdToVndRate <= 0)
        ) {
          await replyError(400, 'Invalid usdToVndRate: must be a positive finite number');
          return;
        }
        db.saveAiBudgetSettings(body);
        const status = db.getAiBudgetStatus();
        await replyJson(200, status);
        return;
      }

      // ── POST /api/ai/budget/reset ──────────────────────────────────────
      if (method === 'POST' && pathname === '/api/ai/budget/reset') {
        // Never swallow malformed JSON and silently wipe monthly usage logs!
        const body = await readJsonBody<{ scope?: 'month' | 'all' }>(req);
        if (body.scope !== undefined && body.scope !== 'month' && body.scope !== 'all') {
          await replyError(400, 'scope must be "month" or "all"');
          return;
        }
        const scope = body.scope === 'all' ? 'all' : 'month';
        const deletedRows = db.resetAiUsageLogs(scope);
        const status = db.getAiBudgetStatus();
        await replyJson(200, { deletedRows, status });
        return;
      }

      // ── POST /api/ai/cache/clear ───────────────────────────────────────
      if (method === 'POST' && pathname === '/api/ai/cache/clear') {
        const clearedEntries = db.clearAiUnitCache();
        const status = db.getAiBudgetStatus();
        await replyJson(200, { clearedEntries, status });
        return;
      }

      // ── POST /api/ai/estimate ──────────────────────────────────────────
      if (method === 'POST' && pathname === '/api/ai/estimate') {
        const body = await readJsonBody<
          Partial<AiEstimateRequest> & {
            customFocus?: string;
            disableCache?: boolean;
            initialRunCostUsd?: number;
          }
        >(req);
        const provider: ReviewProvider =
          body.provider === 'claude-cli' ||
          body.provider === 'codex-cli' ||
          body.provider === 'both' ||
          body.provider === 'ast-only'
            ? body.provider
            : 'ast-only';
        const customFocus =
          typeof body.customFocus === 'string' && body.customFocus.trim().length > 0
            ? body.customFocus.trim()
            : undefined;
        const disableCache = Boolean(body.disableCache);
        const modelSettings = db.getAiBudgetSettings();
        const explicitInitialCost =
          typeof body.initialRunCostUsd === 'number' &&
          Number.isFinite(body.initialRunCostUsd) &&
          body.initialRunCostUsd >= 0
            ? body.initialRunCostUsd
            : undefined;

        // Case 1: Exact estimation for a single unit ("Soi AI" popover)
        if (body.mode === 'unit' && body.runId && body.unitId) {
          const run = db.getRun(body.runId);
          if (!run) {
            await replyError(404, `Run ${body.runId} not found`);
            return;
          }
          const unit = run.units.find((u) => u.id === body.unitId);
          if (!unit) {
            await replyError(404, `Unit ${body.unitId} not found in run ${body.runId}`);
            return;
          }
          const rules = loadEffectiveRules(run.repoPath);
          const suppressions = loadSuppressions(run.repoPath);
          const dna = db.getRepoDNA(run.repoPath);
          const guidelinesBundle = await loadGuidelinesForChange(run.repoPath, { ...run.pr, headCommitSha: run.headCommitSha }).catch(() => null);
          const repoGuidelines = guidelinesBundle
            ? guidelinesBundle.resolveForFiles(
                unit.files.map((f) => f.path),
                3800
              )
            : '';
          const resolveGuidelinesForFiles = guidelinesBundle
            ? (fps: string[]) => guidelinesBundle.resolveForFiles(fps, 3800)
            : undefined;
          const estimate = estimateUnitsAiCost({
            units: [unit],
            provider,
            db,
            rules,
            suppressions,
            dna,
            repoPath: run.repoPath,
            existingFindings: run.findings,
            repoGuidelines: repoGuidelines || undefined,
            changeIntent: run.pr.description,
            resolveGuidelinesForFiles,
            ...resolveReviewModels({
              claudeModel: body.claudeModel ?? run.claudeModel,
              codexModel: body.codexModel ?? run.codexModel
            }, modelSettings),
            smartScope: false,
            customFocus,
            disableCache,
            initialRunCostUsd: explicitInitialCost ?? (run.aiUsage?.costUsd ?? 0)
          });
          await replyJson(200, estimate);
          return;
        }

        // Case 2: Exact estimation for an existing runId (or cached demo run)
        if (body.runId) {
          const run = db.getRun(body.runId);
          if (run && run.units.length > 0) {
            const rules = loadEffectiveRules(run.repoPath);
            const suppressions = loadSuppressions(run.repoPath);
            const dna = db.getRepoDNA(run.repoPath);
            const guidelinesBundle = await loadGuidelinesForChange(run.repoPath, { ...run.pr, headCommitSha: run.headCommitSha }).catch(() => null);
            const repoGuidelines = guidelinesBundle
              ? guidelinesBundle.resolveForFiles([], 3800)
              : '';
            const resolveGuidelinesForFiles = guidelinesBundle
              ? (fps: string[]) => guidelinesBundle.resolveForFiles(fps, 3800)
              : undefined;
            const estimate = estimateUnitsAiCost({
              units: run.units,
              provider,
              db,
              rules,
              suppressions,
              dna,
              repoPath: run.repoPath,
              existingFindings: run.findings,
              repoGuidelines: repoGuidelines || undefined,
              changeIntent: run.pr.description,
              resolveGuidelinesForFiles,
              ...resolveReviewModels({
                claudeModel: body.claudeModel ?? run.claudeModel,
                codexModel: body.codexModel ?? run.codexModel
              }, modelSettings),
              smartScope: body.smartScope ?? true,
              customFocus,
              disableCache,
              initialRunCostUsd: explicitInitialCost ?? (run.aiUsage?.costUsd ?? 0)
            });
            await replyJson(200, estimate);
            return;
          }
        }

        // Case 3: Demo mode — reuse latest persisted demo run units for exact cache-aware estimate when available
        if (body.mode === 'demo') {
          const runs = db.listRuns();
          const demoMeta = runs.find((r) => {
            const name = r.repoName.toLowerCase();
            const rp = r.repoPath.toLowerCase();
            return (
              name.includes('demo-angular-repo') ||
              name.includes('prism-demo') ||
              rp.includes('demo-angular-repo') ||
              rp.includes('prism-demo')
            );
          });
          if (demoMeta) {
            const demoRun = db.getRun(demoMeta.id);
            if (demoRun && demoRun.units.length > 0) {
              const rules = loadEffectiveRules(demoRun.repoPath);
              const suppressions = loadSuppressions(demoRun.repoPath);
              const dna = db.getRepoDNA(demoRun.repoPath);
              const guidelinesBundle = await loadGuidelinesForChange(demoRun.repoPath, { ...demoRun.pr, headCommitSha: demoRun.headCommitSha }).catch(
                () => null
              );
              const repoGuidelines = guidelinesBundle
                ? guidelinesBundle.resolveForFiles([], 3800)
                : '';
              const resolveGuidelinesForFiles = guidelinesBundle
                ? (fps: string[]) => guidelinesBundle.resolveForFiles(fps, 3800)
                : undefined;
              const estimate = estimateUnitsAiCost({
                units: demoRun.units,
                provider,
                db,
                rules,
                suppressions,
                dna,
                repoPath: demoRun.repoPath,
                existingFindings: demoRun.findings,
                repoGuidelines: repoGuidelines || undefined,
                changeIntent: demoRun.pr.description,
                resolveGuidelinesForFiles,
                ...resolveReviewModels(body, modelSettings),
                smartScope: body.smartScope ?? true,
                customFocus,
                disableCache,
                initialRunCostUsd: explicitInitialCost ?? 0
              });
              await replyJson(200, estimate);
              return;
            }
          }
        }

        // Case 4: Fast pre-scan heuristic estimate for Launchpad (PR / Branches / Working Tree / Demo)
        const status = db.getAiBudgetStatus();
        const quickEstimate = estimateQuickAiCost(
          {
            ...body,
            provider
          },
          status
        );
        await replyJson(200, quickEstimate);
        return;
      }

      // ── GET /api/mcp/config ────────────────────────────────────────────
      if (method === 'GET' && pathname === '/api/mcp/config') {
        await replyJson(200, getMcpConfigSnippet());
        return;
      }

      // ── Verification Global Routes (Dev Servers, Auth Profiles, Heal Loop Apply/Undo) ──
      if (pathname.startsWith('/api/verification/')) {
        if (method === 'GET' && pathname === '/api/verification/dev-servers') {
          const servers = await detectRunningDevServers();
          await replyJson(200, { servers });
          return;
        }
        if (method === 'GET' && pathname === '/api/verification/auth-profiles') {
          const rawRepoPath = url.searchParams.get('repoPath')?.trim() || undefined;
          if (!rawRepoPath) {
            const profiles = await listAuthProfiles();
            await replyJson(200, { profiles });
            return;
          }
          const canonicalRepo = await canonicalizeRepoPathForLookup(rawRepoPath);
          const resolvedRepo = path.resolve(expandHomeDir(rawRepoPath));
          const canonicalProfiles = await listAuthProfiles(canonicalRepo);
          if (canonicalRepo === resolvedRepo) {
            await replyJson(200, { profiles: canonicalProfiles });
            return;
          }
          const rawProfiles = await listAuthProfiles(resolvedRepo);
          const merged = new Map<string, (typeof canonicalProfiles)[number]>();
          for (const p of [...canonicalProfiles, ...rawProfiles]) {
            if (!merged.has(p.id)) merged.set(p.id, p);
          }
          await replyJson(200, { profiles: Array.from(merged.values()) });
          return;
        }
        if (method === 'POST' && pathname === '/api/verification/auth-profiles/capture') {
          const body = await readJsonBody<{
            repoPath?: string;
            name?: string;
            role?: string;
            loginUrl?: string;
            timeoutSeconds?: number;
          }>(req);
          if (!body?.repoPath?.trim() || !body?.name?.trim() || !body?.loginUrl?.trim()) {
            await replyError(400, 'repoPath, name, and loginUrl are required');
            return;
          }
          try {
            const canonicalRepo = await canonicalizeRepoPathForLookup(body.repoPath);
            const profile = await captureAuthProfileInteractive({
              repoPath: canonicalRepo,
              name: body.name,
              role: body.role,
              loginUrl: body.loginUrl,
              timeoutSeconds: body.timeoutSeconds
            });
            await replyJson(200, { profile });
          } catch (err) {
            await replyError(
              extractErrorStatusCode(err, 400),
              err instanceof Error ? err.message : String(err)
            );
          }
          return;
        }
        const delAuthMatch = pathname.match(/^\/api\/verification\/auth-profiles\/([^/]+)$/);
        if (method === 'DELETE' && delAuthMatch) {
          const profileId = safeDecodeParam(delAuthMatch[1]);
          const deleted = await deleteAuthProfile(profileId);
          await replyJson(200, { deleted });
          return;
        }
        const applyLoopMatch = pathname.match(/^\/api\/verification\/heal-loop\/([^/]+)\/apply$/);
        if (method === 'POST' && applyLoopMatch) {
          const loopId = safeDecodeParam(applyLoopMatch[1]);
          const body = await readJsonBody<{ forceApply?: boolean }>(req);
          try {
            const applied = await applyVerificationHealLoopPatches(loopId, {
              forceApply: Boolean(body?.forceApply)
            });
            await replyJson(200, applied);
          } catch (err) {
            await replyError(
              extractErrorStatusCode(err, 400),
              err instanceof Error ? err.message : String(err)
            );
          }
          return;
        }
        const undoLoopBackupMatch = pathname.match(
          /^\/api\/verification\/heal-loop\/backups\/([^/]+)\/undo$/
        );
        if (method === 'POST' && undoLoopBackupMatch) {
          const backupId = safeDecodeParam(undoLoopBackupMatch[1]);
          const body = await readJsonBody<{ forceUndo?: boolean }>(req);
          try {
            const reverted = await undoVerificationHealBackup(backupId, {
              forceUndo: Boolean(body?.forceUndo)
            });
            await replyJson(200, reverted);
          } catch (err) {
            await replyError(
              extractErrorStatusCode(err, 400),
              err instanceof Error ? err.message : String(err)
            );
          }
          return;
        }
      }

      // ── POST /api/open-in-editor ───────────────────────────────────────
      if (method === 'POST' && pathname === '/api/open-in-editor') {
        if (isCompanion) {
          await replyError(403, 'Opening local IDE is restricted to Desktop.');
          return;
        }
        const body = await readJsonBody<Partial<OpenInEditorRequest>>(req);
        if (
          typeof body.repoPath !== 'string' ||
          body.repoPath.trim().length === 0 ||
          body.repoPath.includes('\0')
        ) {
          await replyError(400, 'repoPath is required');
          return;
        }
        if (
          typeof body.filePath !== 'string' ||
          body.filePath.trim().length === 0 ||
          body.filePath.includes('\0')
        ) {
          await replyError(400, 'filePath is required');
          return;
        }
        if (hasGitPathSegment(body.filePath)) {
          await replyError(400, 'Access denied: cannot open files inside .git directory');
          return;
        }
        const validatedRepo = await validateGitRepoPath(body.repoPath);
        if (!validatedRepo.ok) {
          await replyError(400, validatedRepo.error);
          return;
        }

        try {
          const result = await openInEditor({
            repoPath: validatedRepo.realRepoPath,
            filePath: body.filePath,
            line: body.line,
            column: body.column,
            editor: body.editor
          });
          if (!result.opened && (!result.absolutePath || typeof result.statusCode === 'number')) {
            await replyError(
              extractErrorStatusCode(result, 400),
              result.error || 'Invalid repoPath or filePath'
            );
            return;
          }
          await replyJson(200, result);
        } catch (err) {
          await replyError(
            extractErrorStatusCode(err, 400),
            err instanceof Error ? err.message : String(err)
          );
        }
        return;
      }

      // ── GET /api/watch/working-tree?repoPath=... (SSE) ─────────────────
      if (method === 'GET' && pathname === '/api/watch/working-tree') {
        const repoPath = url.searchParams.get('repoPath');
        if (!repoPath || !repoPath.trim() || repoPath.includes('\0')) {
          await replyError(400, 'Query parameter repoPath is required');
          return;
        }
        const validated = await validateGitRepoPath(repoPath);
        if (!validated.ok) {
          await replyError(validated.statusCode, validated.error);
          return;
        }
        const resolvedRepoPath = validated.realRepoPath;

        const allowedOrigin = getAllowedRequestOrigin(req, activeServerPort);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          Vary: 'Origin',
          ...(allowedOrigin
            ? {
                'Access-Control-Allow-Origin': allowedOrigin,
                'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
                'Access-Control-Allow-Headers':
                  'Content-Type, Authorization, X-Requested-With, X-Prism-Token'
              }
            : {})
        });
        res.flushHeaders?.();

        let closed = false;
        let watcherHandle: WorkingTreeWatcherHandle | null = null;

        const keepAlive = setInterval(() => {
          if (!closed && !res.writableEnded) {
            res.write(': keepalive\n\n');
          }
        }, 20_000);
        keepAlive.unref();

        const cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(keepAlive);
          if (watcherHandle) {
            try {
              watcherHandle.close();
            } catch {
              // ignore watcher close errors
            }
            watcherHandle = null;
          }
          activeWatchCleanups.delete(cleanup);
          if (!res.writableEnded) {
            res.end();
          }
        };

        activeWatchCleanups.add(cleanup);
        watcherHandle = startWorkingTreeWatch(resolvedRepoPath, (ev) => {
          if (closed || res.writableEnded) return;
          res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        });

        req.on('close', cleanup);
        res.on('close', cleanup);
        return;
      }

      // ── GET /api/local-patches?runId=... (or ?repoPath=...) ────────────
      if (method === 'GET' && pathname === '/api/local-patches') {
        const runId = url.searchParams.get('runId');
        const rawRepoPath = url.searchParams.get('repoPath');
        let targetRepoPath: string | null = null;
        if (runId) {
          targetRepoPath = db.getRunRepoPath(runId);
          if (!targetRepoPath) {
            await replyError(404, `Run ${runId} not found`);
            return;
          }
        } else if (rawRepoPath && rawRepoPath.trim()) {
          targetRepoPath = expandHomeDir(rawRepoPath);
        } else {
          await replyError(400, 'Query parameter runId or repoPath is required');
          return;
        }
        const patches = listLocalPatchesForRun(targetRepoPath);
        await replyJson(200, { patches });
        return;
      }

      // ── POST /api/local-patches/:patchId/undo ──────────────────────────
      const undoPatchMatch = pathname.match(/^\/api\/local-patches\/([^/]+)\/undo$/);
      if (method === 'POST' && undoPatchMatch) {
        const patchId = safeDecodeParam(undoPatchMatch[1]);
        const body = await readJsonBody<{ force?: boolean }>(req);
        try {
          const result = await undoLocalPatch(patchId, { force: Boolean(body?.force) });
          await replyJson(200, result);
        } catch (err) {
          const explicitStatus = extractErrorStatusCode(err, 0);
          const msg = err instanceof Error ? err.message : String(err);
          if (explicitStatus > 0) {
            await replyError(explicitStatus, msg);
          } else {
            const lower = msg.toLowerCase();
            if (lower.includes('not found') || lower.includes('không tồn tại')) {
              await replyError(404, msg);
            } else if (
              lower.includes('changed externally') ||
              lower.includes('chỉnh sửa bên ngoài') ||
              lower.includes('bị xóa hoặc di chuyển')
            ) {
              await replyError(409, msg);
            } else {
              await replyError(400, msg);
            }
          }
        }
        return;
      }

      // ── GET /api/runs ──────────────────────────────────────────────────
      if (method === 'GET' && pathname === '/api/runs') {
        const repoPath = url.searchParams.get('repoPath') || undefined;
        const runs = db.listRuns(repoPath);
        await replyJson(200, runs);
        return;
      }

      // ── POST /api/runs/start ───────────────────────────────────────────
      if (method === 'POST' && pathname === '/api/runs/start') {
        const body = await readJsonBody<StartReviewRequest>(req);
        const hasRemoteUrl = typeof body.remoteUrl === 'string' && body.remoteUrl.trim().length > 0;
        const hasWorkspaceId = typeof body.workspaceId === 'string' && body.workspaceId.trim().length > 0;
        if (!body.repoPath && !body.resumeRunId && !hasRemoteUrl && !hasWorkspaceId) {
          await replyError(400, 'repoPath, remoteUrl, workspaceId, or resumeRunId is required');
          return;
        }
        if (
          body.workingTreeMode !== undefined &&
          (typeof body.workingTreeMode !== 'string' ||
            !VALID_WORKING_TREE_MODES.has(body.workingTreeMode))
        ) {
          await replyError(400, 'Invalid workingTreeMode: must be "all", "staged", or "unstaged"');
          return;
        }
        if (
          (typeof body.baseRef === 'string' && body.baseRef.trim().startsWith('-')) ||
          (typeof body.headRef === 'string' && body.headRef.trim().startsWith('-'))
        ) {
          await replyError(400, 'Invalid git ref: refs cannot start with "-"');
          return;
        }
        const existingRunForResume = body.resumeRunId ? db.getRun(body.resumeRunId) : null;
        if (body.resumeRunId && !existingRunForResume) {
          await replyError(404, `Run ${body.resumeRunId} not found`);
          return;
        }

        let resolvedIsolatedWorkspace: ReviewRun['isolatedWorkspace'] | undefined;
        let effectiveRepoPath = body.repoPath || existingRunForResume?.repoPath;
        let effectivePrNumber = body.prNumber;
        let effectiveBaseRef = body.baseRef;
        let effectiveHeadRef = body.headRef;
        let preparedWorkspaceDetail: Awaited<ReturnType<typeof getIsolatedWorkspaceById>> | undefined;

        if (!body.resumeRunId && (hasRemoteUrl || hasWorkspaceId || (body.isolateWorkspace && !body.workingTreeMode))) {
          if (hasWorkspaceId) {
            const ws = await getIsolatedWorkspaceById(body.workspaceId!.trim(), workspaceRunner, {
              includeSize: false,
              includePresets: true
            });
            if (!ws || !ws.existsOnDisk) {
              await replyError(404, `Isolated workspace "${body.workspaceId}" not found on disk.`);
              return;
            }
            preparedWorkspaceDetail = ws;
          } else {
            let validatedLocalSource: string | undefined;
            if (!hasRemoteUrl && effectiveRepoPath) {
              const vLocal = await validateGitRepoPath(effectiveRepoPath);
              if (!vLocal.ok) {
                await replyError(400, vLocal.error);
                return;
              }
              validatedLocalSource = vLocal.realRepoPath;
            }
            try {
              const prepared = await prepareIsolatedPrWorkspace(
                {
                  remoteUrl: hasRemoteUrl ? body.remoteUrl!.trim() : undefined,
                  sourceRepoPath: validatedLocalSource,
                  prNumber: typeof body.prNumber === 'number' ? body.prNumber : undefined,
                  baseRef: body.baseRef?.trim() || undefined,
                  headRef: body.headRef?.trim() || undefined
                },
                workspaceRunner
              );
              preparedWorkspaceDetail = prepared.workspace;
            } catch (err) {
              await replyError(400, err instanceof Error ? err.message : String(err));
              return;
            }
          }

          if (preparedWorkspaceDetail) {
            effectiveRepoPath = preparedWorkspaceDetail.workspacePath;
            effectivePrNumber = effectivePrNumber ?? preparedWorkspaceDetail.prNumber;
            effectiveBaseRef = effectiveBaseRef ?? preparedWorkspaceDetail.baseRef;
            effectiveHeadRef = effectiveHeadRef ?? preparedWorkspaceDetail.headRef;
            resolvedIsolatedWorkspace = {
              id: preparedWorkspaceDetail.id,
              workspacePath: preparedWorkspaceDetail.workspacePath,
              kind: preparedWorkspaceDetail.kind,
              repoName: preparedWorkspaceDetail.repoName,
              ...(preparedWorkspaceDetail.remoteUrl ? { remoteUrl: preparedWorkspaceDetail.remoteUrl } : {}),
              ...(preparedWorkspaceDetail.sourceRepoPath
                ? { sourceRepoPath: preparedWorkspaceDetail.sourceRepoPath }
                : {}),
              ...(typeof preparedWorkspaceDetail.prNumber === 'number'
                ? { prNumber: preparedWorkspaceDetail.prNumber }
                : {}),
              baseRef: preparedWorkspaceDetail.baseRef,
              headRef: preparedWorkspaceDetail.headRef
            };
          }
        }

        if (!effectiveRepoPath) {
          await replyError(404, `Run ${body.resumeRunId} not found`);
          return;
        }
        const validatedRepo = await validateGitRepoPath(effectiveRepoPath);
        if (!validatedRepo.ok) {
          await replyError(400, validatedRepo.error);
          return;
        }

        // Preserve isolated workspace association if re-scanning or starting on an existing isolated PR folder
        if (!resolvedIsolatedWorkspace) {
          const matchedWs = await findIsolatedWorkspaceByPath(validatedRepo.realRepoPath, workspaceRunner);
          if (matchedWs) {
            preparedWorkspaceDetail = matchedWs;
            resolvedIsolatedWorkspace = {
              id: matchedWs.id,
              workspacePath: matchedWs.workspacePath,
              kind: matchedWs.kind,
              repoName: matchedWs.repoName,
              ...(matchedWs.remoteUrl ? { remoteUrl: matchedWs.remoteUrl } : {}),
              ...(matchedWs.sourceRepoPath ? { sourceRepoPath: matchedWs.sourceRepoPath } : {}),
              ...(typeof matchedWs.prNumber === 'number' ? { prNumber: matchedWs.prNumber } : {}),
              baseRef: matchedWs.baseRef,
              headRef: matchedWs.headRef
            };
          }
        }

        // Preserve existing.provider when resuming without an explicit provider override
        const effectiveProvider: ReviewProvider =
          body.provider ?? existingRunForResume?.provider ?? 'ast-only';
        const result = await pipeline.startReview({
          ...body,
          repoPath: validatedRepo.realRepoPath,
          prNumber: effectivePrNumber,
          baseRef: effectiveBaseRef,
          headRef: effectiveHeadRef,
          provider: effectiveProvider,
          ...(resolvedIsolatedWorkspace ? { isolatedWorkspace: resolvedIsolatedWorkspace } : {})
        });
        if (resolvedIsolatedWorkspace) {
          await linkRunToIsolatedWorkspace(resolvedIsolatedWorkspace.id, result.runId).catch(() => {});
        }
        staleArchGraphRuns.delete(result.runId);
        staleSlopRadarRuns.delete(result.runId);
        await replyJson(200, {
          ...result,
          repoPath: validatedRepo.realRepoPath,
          ...(preparedWorkspaceDetail ? { workspace: preparedWorkspaceDetail } : {})
        });
        return;
      }

      // ── POST /api/runs/demo ────────────────────────────────────────────
      if (method === 'POST' && pathname === '/api/runs/demo') {
        const body = await readJsonBody<{
          provider?: ReviewProvider;
          forceRegenerate?: boolean;
          claudeModel?: string;
          codexModel?: string;
        }>(req);

        let fixtures: DemoRepoModule;
        try {
          fixtures = await loadDemoFixturesModule();
        } catch (err) {
          await replyError(503, err instanceof Error ? err.message : String(err));
          return;
        }

        const demo = await fixtures.ensureDemoAngularRepo({
          force: Boolean(body.forceRegenerate)
        });
        const { runId } = await pipeline.startReview({
          repoPath: demo.repoPath,
          baseRef: demo.baseRef,
          headRef: demo.headRef,
          provider: body.provider ?? 'ast-only',
          claudeModel: body.claudeModel,
          codexModel: body.codexModel,
          smartScope: true
        });
        await replyJson(200, { runId, repoPath: demo.repoPath });
        return;
      }

      // ── GET /api/runs/:runId/stream (SSE) ──────────────────────────────
      const streamMatch = pathname.match(/^\/api\/runs\/([^/]+)\/stream$/);
      if (method === 'GET' && streamMatch) {
        const runId = safeDecodeParam(streamMatch[1]);
        const currentStatus = db.getRunStatus(runId);
        if (!currentStatus) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }

        const allowedOrigin = getAllowedRequestOrigin(req, activeServerPort);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          Vary: 'Origin',
          ...(allowedOrigin
            ? {
                'Access-Control-Allow-Origin': allowedOrigin,
                'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
                'Access-Control-Allow-Headers':
                  'Content-Type, Authorization, X-Requested-With, X-Prism-Token'
              }
            : {})
        });
        res.flushHeaders?.();

        const sendEvent = (event: string, data: unknown) => {
          if (res.writableEnded) return;
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        // Replay cached progress events for late subscribers
        for (const pastEv of pipeline.getProgressHistory(runId)) {
          sendEvent('progress', pastEv);
        }

        // If already terminal, immediately emit lightweight run-updated and close cleanly
        if (currentStatus !== 'running') {
          const info = db.getRunStatusAndSummary(runId);
          sendEvent('run-updated', {
            runId,
            status: info?.status ?? currentStatus,
            summary: info?.summary ?? null,
            partial: false
          });
          res.end();
          return;
        }

        let streamClosed = false;
        const keepAlive = setInterval(() => {
          if (!streamClosed && !res.writableEnded) {
            res.write(': keepalive\n\n');
          }
        }, 15_000);
        keepAlive.unref();

        let unsubscribe: (() => void) | null = null;
        const cleanupStream = () => {
          if (streamClosed) return;
          streamClosed = true;
          clearInterval(keepAlive);
          if (unsubscribe) {
            unsubscribe();
            unsubscribe = null;
          }
          activeWatchCleanups.delete(cleanupStream);
          if (!res.writableEnded) {
            res.end();
          }
        };

        activeWatchCleanups.add(cleanupStream);
        unsubscribe = pipeline.subscribe(
          runId,
          (ev) => {
            sendEvent('progress', ev);
          },
          (updatedRun) => {
            sendEvent('run-updated', {
              runId: updatedRun.id,
              status: updatedRun.status,
              summary: updatedRun.summary,
              partial: updatedRun.status === 'running'
            });
            if (updatedRun.status !== 'running') {
              cleanupStream();
            }
          }
        );

        req.on('close', cleanupStream);
        res.on('close', cleanupStream);
        return;
      }

      // ── POST /api/runs/:runId/cancel ───────────────────────────────────
      const cancelMatch = pathname.match(/^\/api\/runs\/([^/]+)\/cancel$/);
      if (method === 'POST' && cancelMatch) {
        const runId = safeDecodeParam(cancelMatch[1]);
        const ok = pipeline.cancelRun(runId) || db.cancelStaleRunningRun(runId);
        await replyJson(200, { ok });
        return;
      }

      // ── POST /api/runs/:runId/units/:unitId/ai-review ──────────────────
      const unitAiMatch = pathname.match(/^\/api\/runs\/([^/]+)\/units\/([^/]+)\/ai-review$/);
      if (method === 'POST' && unitAiMatch) {
        const runId = safeDecodeParam(unitAiMatch[1]);
        const unitId = safeDecodeParam(unitAiMatch[2]);
        const body = await readJsonBody<Partial<UnitAiReviewRequest>>(req);
        const provider = body.provider ?? 'claude-cli';
        if (provider !== 'claude-cli' && provider !== 'codex-cli' && provider !== 'both') {
          await replyError(400, 'provider must be one of claude-cli, codex-cli, or both');
          return;
        }
        try {
          const result = await pipeline.reviewSingleUnitWithAi(runId, unitId, {
            provider,
            claudeModel: body.claudeModel,
            codexModel: body.codexModel,
            customFocus: body.customFocus
          });
          invalidateRunDerivedCaches(runId);
          await replyJson(200, result);
        } catch (err) {
          const status = (err as { statusCode?: number })?.statusCode;
          const msg = err instanceof Error ? err.message : String(err);
          if (typeof status === 'number' && status >= 400 && status < 600) {
            await replyError(status, msg);
          } else if (msg.includes('not found')) {
            await replyError(404, msg);
          } else {
            throw err;
          }
        }
        return;
      }

      // ── POST /api/runs/:runId/findings (Human Inline Comment) ──────────
      const createFindingMatch = pathname.match(/^\/api\/runs\/([^/]+)\/findings$/);
      if (method === 'POST' && createFindingMatch) {
        const runId = safeDecodeParam(createFindingMatch[1]);
        const body = await readJsonBody<Partial<CreateManualFindingRequest>>(req);

        if (!body.unitId || !body.filePath || !body.message || !body.message.trim()) {
          await replyError(400, 'unitId, filePath, and non-empty message are required');
          return;
        }
        const lineNum = Number(body.line);
        if (!Number.isFinite(lineNum) || lineNum < 1) {
          await replyError(400, 'line must be a positive integer');
          return;
        }
        if (body.severity !== undefined && !VALID_SEVERITIES.has(body.severity)) {
          await replyError(400, 'Invalid severity value');
          return;
        }

        const existingRun = db.getRun(runId);
        if (!existingRun) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }

        const normalizedFilePath = body.filePath.replace(/\\/g, '/').replace(/^\.\//, '');
        const matchingUnit = existingRun.units.find((u) => u.id === body.unitId);
        if (!matchingUnit) {
          await replyError(400, `Unit ${body.unitId} does not belong to run ${runId}`);
          return;
        }
        const fileBelongsToUnit = matchingUnit.files.some(
          (f) => f.path.replace(/\\/g, '/').replace(/^\.\//, '') === normalizedFilePath
        );
        if (!fileBelongsToUnit) {
          await replyError(400, `File ${normalizedFilePath} does not belong to unit ${body.unitId}`);
          return;
        }

        const severity: FindingSeverity =
          body.severity && VALID_SEVERITIES.has(body.severity) ? body.severity : 'medium';

        const trimmedMsg = body.message.trim();
        const finding: Finding = {
          id: `manual-${crypto.randomUUID().slice(0, 10)}`,
          runId,
          unitId: body.unitId,
          filePath: normalizedFilePath,
          line: Math.round(lineNum),
          side: body.side === 'LEFT' ? 'LEFT' : 'RIGHT',
          category: 'ai-logic',
          severity,
          source: 'human',
          ruleId: 'human-review',
          ruleName: 'Nhận xét của Reviewer',
          title: body.title?.trim() || trimmedMsg.split('\n')[0].slice(0, 90),
          message: trimmedMsg,
          ...(body.suggestion?.trim() ? { suggestion: body.suggestion.trim() } : {}),
          decision: 'accepted',
          verified: true,
          confidence: 1.0
        };

        const summary = db.addManualFinding(runId, finding);
        if (!summary) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        invalidateRunDerivedCaches(runId);

        const resp: CreateManualFindingResponse = { finding, summary };
        await replyJson(200, resp);
        return;
      }

      // ── PATCH /api/runs/:runId/findings/batch ──────────────────────────
      // MUST be checked BEFORE /api/runs/:runId/findings/:findingId
      const batchFindingsMatch = pathname.match(/^\/api\/runs\/([^/]+)\/findings\/batch$/);
      if (method === 'PATCH' && batchFindingsMatch) {
        const runId = safeDecodeParam(batchFindingsMatch[1]);
        const body = await readJsonBody<Partial<BatchFindingUpdateRequest>>(req);
        if (!Array.isArray(body.updates)) {
          await replyError(400, 'updates array is required');
          return;
        }

        for (const item of body.updates) {
          if (!item || typeof item !== 'object') {
            await replyError(400, 'Each update item must be an object');
            return;
          }
          if (item.decision !== undefined && !VALID_DECISIONS.has(item.decision)) {
            await replyError(
              400,
              `Invalid decision "${String(item.decision)}": must be pending, accepted, dismissed, or false-positive`
            );
            return;
          }
          if (
            item.suppressionScope !== undefined &&
            !VALID_SUPPRESSION_SCOPES.has(item.suppressionScope)
          ) {
            await replyError(
              400,
              `Invalid suppressionScope "${String(item.suppressionScope)}": must be line, file, folder, or repo`
            );
            return;
          }
          if (item.editedMessage !== undefined && typeof item.editedMessage !== 'string') {
            await replyError(400, 'editedMessage must be a string');
            return;
          }
        }

        // Snapshot prior decisions & stored suppressionIds so Undo removes ONLY the exact suppression created
        const prevDecisions = new Map<string, FindingDecision | null>();
        const prevSuppressionIds = new Map<string, string | null>();
        for (const item of body.updates) {
          if (item?.findingId) {
            prevDecisions.set(item.findingId, db.getFindingDecision(runId, item.findingId));
            prevSuppressionIds.set(item.findingId, db.getFindingSuppressionId(runId, item.findingId));
          }
        }

        const result = db.batchUpdateFindingDecisions(runId, body.updates);
        if (!result) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        if (result.updated.length > 0) {
          invalidateRunDerivedCaches(runId);
        }

        // Batch auto-save / exact-ID undo FalsePositiveSuppression in .review-rules/suppressions.json
        const repoPath = db.getRunRepoPath(runId);
        if (repoPath) {
          const updatedById = new Map(result.updated.map((f) => [f.id, f]));
          const supInputs: Array<{ findingId: string; supId: string; input: SuppressionInput }> = [];
          for (const item of body.updates) {
            if (!item?.findingId) continue;
            const updatedFinding = updatedById.get(item.findingId);
            if (!updatedFinding) continue;

            if (item.decision === 'false-positive') {
              const prevSupId = prevSuppressionIds.get(item.findingId);
              if (prevSupId) {
                deleteSuppression(repoPath, prevSupId);
                db.setFindingSuppressionId(runId, item.findingId, null);
              }
              const supId = `sup-${crypto.randomBytes(6).toString('hex')}`;
              supInputs.push({
                findingId: item.findingId,
                supId,
                input: buildSuppressionInputForFinding(
                  updatedFinding,
                  item.suppressionScope,
                  item.falsePositiveReason,
                  supId
                )
              });
            } else if (
              item.decision !== undefined &&
              prevDecisions.get(item.findingId) === 'false-positive'
            ) {
              const storedSupId = prevSuppressionIds.get(item.findingId);
              if (storedSupId) {
                deleteSuppression(repoPath, storedSupId);
                db.setFindingSuppressionId(runId, item.findingId, null);
              } else {
                removeLegacyLineSuppressionOnly(repoPath, updatedFinding);
              }
            }
          }
          if (supInputs.length > 0) {
            const savedList = saveSuppressionsBatch(
              repoPath,
              supInputs.map((s) => s.input)
            );
            const savedIds = new Set(savedList.map((s) => s.id));
            for (const entry of supInputs) {
              if (savedIds.has(entry.supId)) {
                db.setFindingSuppressionId(runId, entry.findingId, entry.supId);
              }
            }
          }
        }

        await replyJson(200, result);
        return;
      }

      // ── POST /api/runs/:runId/findings/:findingId/apply-fix ────────────
      const applyFixMatch = pathname.match(/^\/api\/runs\/([^/]+)\/findings\/([^/]+)\/apply-fix$/);
      if (method === 'POST' && applyFixMatch) {
        const runId = safeDecodeParam(applyFixMatch[1]);
        const findingId = safeDecodeParam(applyFixMatch[2]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const finding = run.findings.find((f) => f.id === findingId);
        if (!finding) {
          await replyError(404, `Finding ${findingId} in run ${runId} not found`);
          return;
        }

        const body = await readJsonBody<Partial<ApplyLocalFixRequest>>(req);
        if (body?.suggestedCode !== undefined && typeof body.suggestedCode !== 'string') {
          await replyError(400, 'suggestedCode must be a string when provided');
          return;
        }

        const rules = loadEffectiveRules(run.repoPath);
        const rule = rules.find((r) => r.id === finding.ruleId);

        let patch;
        try {
          patch = await applyFindingFixToLocalFile({
            repoPath: run.repoPath,
            finding,
            rule,
            suggestedCodeOverride: body?.suggestedCode
          });
        } catch (err) {
          await replyError(
            extractErrorStatusCode(err, 400),
            err instanceof Error ? err.message : String(err)
          );
          return;
        }

        let responseFinding: Finding = finding;
        let responseSummary = run.summary;
        if (body?.markAccepted !== false && finding.decision !== 'accepted') {
          const updatedPair = db.updateFindingDecisionWithSummary(runId, findingId, {
            decision: 'accepted'
          });
          if (updatedPair) {
            responseFinding = updatedPair.finding;
            responseSummary = updatedPair.summary;
            invalidateRunDerivedCaches(runId);
          }
        }

        const resp: ApplyLocalFixResponse = {
          patch,
          finding: responseFinding,
          summary: responseSummary
        };
        await replyJson(200, resp);
        return;
      }

      // ── DELETE /api/runs/:runId/findings/:findingId ────────────────────
      const findingItemMatch = pathname.match(/^\/api\/runs\/([^/]+)\/findings\/([^/]+)$/);
      if (method === 'DELETE' && findingItemMatch) {
        const runId = safeDecodeParam(findingItemMatch[1]);
        const findingId = safeDecodeParam(findingItemMatch[2]);
        const summary = db.deleteManualFinding(runId, findingId);
        if (!summary) {
          await replyError(404, `Manual finding ${findingId} in run ${runId} not found`);
          return;
        }
        invalidateRunDerivedCaches(runId);
        const resp: DeleteManualFindingResponse = { deletedId: findingId, summary };
        await replyJson(200, resp);
        return;
      }

      // ── PATCH /api/runs/:runId/findings/:findingId ─────────────────────
      if (method === 'PATCH' && findingItemMatch) {
        const runId = safeDecodeParam(findingItemMatch[1]);
        const findingId = safeDecodeParam(findingItemMatch[2]);
        const body = await readJsonBody<{
          decision?: FindingDecision;
          editedMessage?: string;
          falsePositiveReason?: string;
          suppressionScope?: SuppressionScope;
        }>(req);

        if (body.decision !== undefined && !VALID_DECISIONS.has(body.decision)) {
          await replyError(
            400,
            `Invalid decision "${String(body.decision)}": must be pending, accepted, dismissed, or false-positive`
          );
          return;
        }
        if (
          body.suppressionScope !== undefined &&
          !VALID_SUPPRESSION_SCOPES.has(body.suppressionScope)
        ) {
          await replyError(
            400,
            `Invalid suppressionScope "${String(body.suppressionScope)}": must be line, file, folder, or repo`
          );
          return;
        }
        if (body.editedMessage !== undefined && typeof body.editedMessage !== 'string') {
          await replyError(400, 'editedMessage must be a string');
          return;
        }

        const prevDecision = db.getFindingDecision(runId, findingId);
        if (prevDecision === null) {
          await replyError(404, `Finding ${findingId} in run ${runId} not found`);
          return;
        }
        const prevSuppressionId = db.getFindingSuppressionId(runId, findingId);
        const repoPath = db.getRunRepoPath(runId);

        let createdSuppressionId: string | null = null;
        let preloadedFindingForSup: Finding | undefined;

        // Write FalsePositiveSuppression to disk BEFORE committing DB decision so a disk error never desyncs SQLite.
        if (body.decision === 'false-positive' && repoPath) {
          if (prevSuppressionId) {
            deleteSuppression(repoPath, prevSuppressionId);
          }
          const runSnapshot = db.getRun(runId);
          preloadedFindingForSup = runSnapshot?.findings.find((f) => f.id === findingId);
          if (preloadedFindingForSup) {
            const candidateSupId = `sup-${crypto.randomBytes(6).toString('hex')}`;
            const savedList = saveSuppression(
              repoPath,
              buildSuppressionInputForFinding(
                preloadedFindingForSup,
                body.suppressionScope,
                body.falsePositiveReason,
                candidateSupId
              )
            );
            // Only bind suppressionId if newly created (never bind a pre-existing team suppression)
            if (savedList.some((s) => s.id === candidateSupId)) {
              createdSuppressionId = candidateSupId;
            }
          }
        }

        const updatedPair = db.updateFindingDecisionWithSummary(runId, findingId, {
          decision: body.decision,
          editedMessage: body.editedMessage,
          ...(body.decision === 'false-positive'
            ? { suppressionId: createdSuppressionId }
            : body.decision !== undefined && prevDecision === 'false-positive'
              ? { suppressionId: null }
              : {})
        });

        if (!updatedPair) {
          if (createdSuppressionId && repoPath) {
            deleteSuppression(repoPath, createdSuppressionId);
          }
          await replyError(404, `Finding ${findingId} in run ${runId} not found`);
          return;
        }

        invalidateRunDerivedCaches(runId);

        // On Undo away from false-positive, delete ONLY the exact suppression created for this finding
        if (
          repoPath &&
          body.decision !== undefined &&
          body.decision !== 'false-positive' &&
          prevDecision === 'false-positive'
        ) {
          if (prevSuppressionId) {
            deleteSuppression(repoPath, prevSuppressionId);
          } else {
            removeLegacyLineSuppressionOnly(repoPath, updatedPair.finding);
          }
        }

        // Return both `{ finding, summary, suppressionId? }` and backward-compatible top-level Finding fields
        await replyJson(200, {
          ...updatedPair.finding,
          finding: updatedPair.finding,
          summary: updatedPair.summary,
          ...(createdSuppressionId ? { suppressionId: createdSuppressionId } : {})
        });
        return;
      }

      // ── GET /api/runs/:runId/github-pending-review ─────────────────────
      const pendingReviewMatch = pathname.match(/^\/api\/runs\/([^/]+)\/github-pending-review$/);
      if (method === 'GET' && pendingReviewMatch) {
        const runId = safeDecodeParam(pendingReviewMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        if (!run.pr.number) {
          await replyJson(200, { hasPending: false });
          return;
        }
        const status = await getExistingPendingGitHubReview(run.repoPath, run.pr.number);
        await replyJson(200, status);
        return;
      }

      // ── DELETE /api/runs/:runId/github-pending-review/:reviewId ────────
      const deletePendingReviewMatch = pathname.match(
        /^\/api\/runs\/([^/]+)\/github-pending-review\/(\d+)$/
      );
      if (method === 'DELETE' && deletePendingReviewMatch) {
        const runId = safeDecodeParam(deletePendingReviewMatch[1]);
        const reviewId = Number(deletePendingReviewMatch[2]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        if (!run.pr.number) {
          await replyJson(200, {
            deleted: false,
            error: 'This review run is not linked to a GitHub PR number.'
          });
          return;
        }
        const result = await deletePendingGitHubReview(run.repoPath, run.pr.number, reviewId);
        await replyJson(200, result);
        return;
      }

      const completionMatch = pathname.match(/^\/api\/runs\/([^/]+)\/review-completion$/);
      if (completionMatch && (method === 'GET' || method === 'POST')) {
        const runId = safeDecodeParam(completionMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        if (method === 'GET') {
          const { status, message } = await getReviewCompletionTarget(run);
          await replyJson(200, { status, message });
          return;
        }

        const body = await readJsonBody<Partial<CompleteReviewRequest>>(req);
        const { mode, reviewedUnitIds, acceptedFindingIds } = body;
        if ((mode !== 'local' && mode !== 'approve' && mode !== 'request-changes') ||
            !Array.isArray(reviewedUnitIds) || !Array.isArray(acceptedFindingIds)) {
          await replyError(400, 'A review decision and reviewed unit and finding IDs are required.');
          return;
        }
        const replyCompletion = (result: CompleteReviewResult) => replyJson(200, result);
        if (completingReviews.has(runId)) {
          await replyCompletion({ error: 'Phiên review đang được hoàn thành. Hãy thử lại sau.' });
          return;
        }
        completingReviews.add(runId);
        try {
          const saved = db.getRun(runId)?.reviewCompletion;
          if (saved) {
            await replyCompletion({ completion: saved });
            return;
          }

          const liveComments = mode !== 'local' && run.pr.number && mode === 'request-changes'
            ? await fetchGitHubPrComments(run.repoPath, run.pr.number).catch(() => undefined)
            : undefined;
          const target = await getReviewCompletionTarget(run);
          if (target.status !== (mode === 'local' ? 'local-only' : 'ready')) {
            await replyCompletion({
              target: { status: target.status, message: target.message },
              error: target.message || 'Trạng thái PR đã thay đổi. Hãy xem lại quyết định review.'
            });
            return;
          }
          const latest = db.getRun(runId);
          if (!latest || latest.status !== 'completed' || latest.headCommitSha !== run.headCommitSha) {
            await replyCompletion({ error: 'Phiên phân tích đã thay đổi. Hãy xem lại trước khi hoàn thành.' });
            return;
          }
          const reviewed = new Set(reviewedUnitIds);
          const reviewableUnits = latest.units.filter(isReviewableUnit);
          if (reviewableUnits.some((unit) => requiresManualReview(unit) && !reviewed.has(unit.id))) {
            await replyCompletion({ error: 'Còn nhóm rủi ro Cao hoặc Nghiêm trọng chưa xem.' });
            return;
          }
          const reviewProgress = {
            reviewedUnitIds: reviewableUnits.filter((unit) => reviewed.has(unit.id)).map((unit) => unit.id),
            totalUnitCount: reviewableUnits.length
          };
          const findings = latest.findings.filter((f) => !f.shadow);
          const accepted = findings.filter((f) => f.decision === 'accepted');
          const confirmedIds = new Set(acceptedFindingIds);
          if (findings.some((f) => f.decision === 'pending') ||
              accepted.length !== confirmedIds.size || accepted.some((f) => !confirmedIds.has(f.id))) {
            await replyCompletion({ error: 'Các phát hiện hoặc góp ý đã thay đổi. Hãy xem lại trước khi hoàn thành.' });
            return;
          }
          if ((mode === 'approve' && (accepted.length > 0 || !evaluateMergeReadiness(latest).ready)) ||
              (mode === 'request-changes' && accepted.length === 0)) {
            await replyCompletion({ error: 'Kết quả review hiện tại cần một quyết định khác.' });
            return;
          }

          let reviewUrl: string | undefined;
          if (mode !== 'local' && latest.pr.number) {
            const result = await publishGitHubReview(
              latest.repoPath,
              latest.pr.number,
              {
                mode,
                summaryBody: mode === 'approve'
                  ? 'Đã duyệt PR.'
                  : 'Vui lòng xử lý các góp ý review trước khi merge PR.'
              },
              accepted,
              liveComments ?? latest.githubComments ?? [],
              {
                files: latest.units.flatMap((u) => u.files),
                commitId: latest.headCommitSha,
                ownerRepo: target.ownerRepo,
                allowSummaryOnly: mode === 'request-changes'
              }
            );
            if (!result.success) {
              await replyCompletion({ error: result.error || 'Không gửi được review lên GitHub.' });
              return;
            }
            reviewUrl = result.reviewUrl;
          }
          const completion = { mode, completedAt: new Date().toISOString(), reviewUrl, reviewProgress };
          const current = db.getRun(runId);
          if (current) db.saveRun({ ...current, reviewCompletion: completion });
          await replyCompletion({ completion });
        } finally {
          completingReviews.delete(runId);
        }
        return;
      }

      // ── POST /api/runs/:runId/publish-github ───────────────────────────
      const publishMatch = pathname.match(/^\/api\/runs\/([^/]+)\/publish-github$/);
      if (method === 'POST' && publishMatch) {
        const runId = safeDecodeParam(publishMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }

        const body = await readJsonBody<Partial<GitHubPublishRequest>>(req);
        if (!run.pr.number) {
          await replyJson(200, {
            success: false,
            postedComments: 0,
            skippedComments: 0,
            error: 'This review run is for a local diff and is not linked to a GitHub PR number.'
          });
          return;
        }

        const effectivePublishMode = body.mode ?? 'pending-draft';
        const replyIfApprovalBlocked = async (current: ReviewRun): Promise<boolean> => {
          if (effectivePublishMode !== 'approve') return false;
          const gate = evaluateMergeReadiness(current);
          if (gate.ready) return false;
          const blockers = gate.checks
            .filter((check) => check.blocking && !check.passed)
            .map((check) => `${check.label} (${check.detail})`)
            .join(', ');
          await replyJson(200, {
            success: false,
            postedComments: 0,
            skippedComments: 0,
            error: `PR còn chốt chặn, chưa thể Approve. ${blockers}`
          });
          return true;
        };
        if (await replyIfApprovalBlocked(run)) return;

        if (body.imageBase64 !== undefined) {
          const comment = typeof body.summaryBody === 'string' ? body.summaryBody.trim() : '';
          if (body.mode !== 'comment' || !comment || comment.length > 50_000 ||
              !Array.isArray(body.findingIds) || body.findingIds.length > 0) {
            await replyError(400, 'Ảnh chỉ được đính kèm vào comment tổng quan có nội dung.');
            return;
          }
          await replyJson(200, await publishGitHubImageComment(run, comment, body.imageBase64));
          return;
        }

        // Respect explicit empty `findingIds: []` (summary-only review) and ALWAYS exclude shadow findings
        const targetFindings = Array.isArray(body.findingIds)
          ? run.findings.filter((f) => body.findingIds!.includes(f.id) && !f.shadow)
          : run.findings.filter((f) => f.decision === 'accepted' && !f.shadow);

        const summaryBody =
          body.summaryBody?.trim() ||
          [
            `## PrismReview Summary — Health Score: ${run.summary.healthScore}/100`,
            '',
            `- **Logical Angular Units:** ${run.summary.logicalUnits} (${run.summary.highRiskUnits} high-risk)`,
            `- **Published Comments:** ${targetFindings.length}`,
            `- **Duplicates:** ${run.summary.countsByCategory.duplicate} | **Structure:** ${run.summary.countsByCategory.structure} | **Consistency:** ${run.summary.countsByCategory.consistency} | **AST:** ${run.summary.countsByCategory.ast} | **AI/Security:** ${run.summary.countsByCategory['ai-logic'] + run.summary.countsByCategory.security}`
          ].join('\n');

        // Refresh live GitHub PR comments before deduping/publishing so repeat clicks never spam duplicates
        const liveComments = await fetchGitHubPrComments(run.repoPath, run.pr.number).catch(
          () => undefined
        );
        const existingComments = liveComments ?? run.githubComments ?? [];
        const allPrFiles = run.units.flatMap((u) => u.files);

        if (effectivePublishMode === 'approve') {
          const latest = db.getRun(runId);
          if (!latest) {
            await replyError(404, `Run ${runId} not found`);
            return;
          }
          if (await replyIfApprovalBlocked(latest)) return;
        }

        const publishResult = await publishGitHubReview(
          run.repoPath,
          run.pr.number,
          {
            mode: effectivePublishMode,
            summaryBody
          },
          targetFindings,
          existingComments,
          {
            files: allPrFiles,
            commitId: run.headCommitSha
          }
        );

        // Refresh & persist run.githubComments after publishing so subsequent publishes dedup accurately
        if (publishResult.success) {
          const refreshedComments = await fetchGitHubPrComments(run.repoPath, run.pr.number).catch(
            () => undefined
          );
          if (refreshedComments) {
            const latestRun = db.getRun(runId);
            if (latestRun) {
              latestRun.githubComments = refreshedComments;
              latestRun.githubCommentsSynced = true;
              latestRun.githubCommentsError = undefined;
              db.saveRun(latestRun);
            }
          }
        }

        await replyJson(200, publishResult);
        return;
      }

      // ── POST /api/runs/:runId/fix-prompt ───────────────────────────────
      const fixPromptMatch = pathname.match(/^\/api\/runs\/([^/]+)\/fix-prompt$/);
      if (method === 'POST' && fixPromptMatch) {
        const runId = safeDecodeParam(fixPromptMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const body = await readJsonBody<Partial<FixPromptOptions>>(req);
        const result = generateFixPrompt(run, {
          runId,
          findingIds: body.findingIds,
          language: body.language ?? 'vi',
          includeRepoBlueprint: body.includeRepoBlueprint ?? true
        });
        await replyJson(200, result);
        return;
      }

      // ── GET /api/runs/:runId/architecture-graph ────────────────────────
      const archGraphMatch = pathname.match(/^\/api\/runs\/([^/]+)\/architecture-graph$/);
      if (method === 'GET' && archGraphMatch) {
        const runId = safeDecodeParam(archGraphMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const forceRefresh =
          url.searchParams.get('refresh') === '1' || staleArchGraphRuns.has(runId);
        if (run.architectureGraph?.schemaVersion === ARCHITECTURE_GRAPH_SCHEMA_VERSION && !forceRefresh) {
          await replyJson(200, run.architectureGraph);
          return;
        }
        // Hydrate file contents before rebuilding; NEVER wipe a valid persisted graph if repo is missing
        const hydrated = await hydrateRunFileContentsWithStatus(run);
        const canRebuildGraph =
          hydrated.repoAvailable && (hydrated.hydratableCount === 0 || hydrated.hydratedCount > 0);
        if (!canRebuildGraph && run.architectureGraph) {
          staleArchGraphRuns.delete(runId);
          await replyJson(200, run.architectureGraph);
          return;
        }
        const graph = buildArchitectureGraph(hydrated.run);
        if (canRebuildGraph || !run.architectureGraph) {
          safePatchRunArtifact(runId, (latest) => {
            latest.architectureGraph = graph;
          });
        }
        staleArchGraphRuns.delete(runId);
        await replyJson(200, graph);
        return;
      }

      // ── GET /api/runs/:runId/archify ───────────────────────────────────
      const archifyMatch = pathname.match(/^\/api\/runs\/([^/]+)\/archify$/);
      if (method === 'GET' && archifyMatch) {
        const runId = safeDecodeParam(archifyMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const hydrated = await hydrateRunFileContentsWithStatus(run);
        const canRebuildGraph =
          hydrated.repoAvailable && (hydrated.hydratableCount === 0 || hydrated.hydratedCount > 0);
        if (
          url.searchParams.get('refresh') === '1' ||
          staleArchGraphRuns.has(runId) ||
          run.architectureGraph?.schemaVersion !== ARCHITECTURE_GRAPH_SCHEMA_VERSION
        ) {
          if (canRebuildGraph || !run.architectureGraph) {
            const freshGraph = buildArchitectureGraph(hydrated.run);
            hydrated.run.architectureGraph = freshGraph;
            safePatchRunArtifact(runId, (latest) => {
              latest.architectureGraph = freshGraph;
            });
          }
          staleArchGraphRuns.delete(runId);
        }
        const bundle = buildArchifyBundle(hydrated.run);
        await replyJson(200, bundle);
        return;
      }

      // ── POST /api/runs/:runId/test-plan ────────────────────────────────
      const testPlanMatch = pathname.match(/^\/api\/runs\/([^/]+)\/test-plan$/);
      if (method === 'POST' && testPlanMatch) {
        const runId = safeDecodeParam(testPlanMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const body = await readJsonBody<{ baseUrl?: string }>(req);
        const plan = generatePrTestPlan(run, { baseUrl: body?.baseUrl });
        await replyJson(200, plan);
        return;
      }

      // ── POST /api/runs/:runId/verify-runtime ───────────────────────────
      const verifyRuntimeMatch = pathname.match(/^\/api\/runs\/([^/]+)\/verify-runtime$/);
      if (method === 'POST' && verifyRuntimeMatch) {
        const runId = safeDecodeParam(verifyRuntimeMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const body = await readJsonBody<
          RunPrVerificationRequest & { authHeaders?: Record<string, string>; cookieHeader?: string }
        >(req);
        try {
          const resolvedAuth = await resolveVerificationAuth({
            authProfileId: body?.authProfileId,
            bearerToken: body?.bearerToken,
            cookieHeader: body?.cookieHeader,
            authHeaders: body?.authHeaders,
            targetUrl: body?.apiBaseUrl?.trim() || body?.baseUrl?.trim()
          });
          const plan = generatePrTestPlan(run, { baseUrl: body?.baseUrl });
          const verifyReq: RunPrVerificationRequest = {
            ...(body ?? {}),
            ...(resolvedAuth.authProfileId ? { authProfileId: resolvedAuth.authProfileId } : {}),
            ...(resolvedAuth.bearerToken ? { bearerToken: resolvedAuth.bearerToken } : {})
          };
          const result = await runPrRuntimeVerification(run, plan, verifyReq);
          const prevVerify = latestVerificationByRun.get(runId);
          setBoundedVerificationEntry(runId, {
            ...prevVerify,
            verification: result,
            ...(result.apiReport ? { apiReport: result.apiReport } : {}),
            ...(body?.prdMarkdown?.trim() ? { prdMarkdown: body.prdMarkdown } : {}),
            ...(body?.baseUrl?.trim() ? { baseUrl: body.baseUrl } : {})
          });
          await replyJson(200, result);
        } catch (err) {
          await replyError(
            extractErrorStatusCode(err, 400),
            err instanceof Error ? err.message : String(err)
          );
        }
        return;
      }

      // ── POST /api/runs/:runId/heal-loop ────────────────────────────────
      const healLoopMatch = pathname.match(/^\/api\/runs\/([^/]+)\/heal-loop$/);
      if (method === 'POST' && healLoopMatch) {
        const runId = safeDecodeParam(healLoopMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const body = await readJsonBody<{
          baseUrl?: string;
          authProfileId?: string;
          prdMarkdown?: string;
          includeBackendApi?: boolean;
          apiBaseUrl?: string;
          bearerToken?: string;
          cookieHeader?: string;
          authHeaders?: Record<string, string>;
          provider?: 'claude-cli' | 'codex-cli' | 'auto';
          maxIterations?: number;
        }>(req);
        try {
          const resolvedAuth = await resolveVerificationAuth({
            authProfileId: body?.authProfileId,
            bearerToken: body?.bearerToken,
            cookieHeader: body?.cookieHeader,
            authHeaders: body?.authHeaders,
            targetUrl: body?.apiBaseUrl?.trim() || body?.baseUrl?.trim()
          });
          const result = await runVerificationHealLoop(
            run,
            {
              ...(body ?? {}),
              ...(resolvedAuth.authProfileId ? { authProfileId: resolvedAuth.authProfileId } : {}),
              ...(resolvedAuth.bearerToken ? { bearerToken: resolvedAuth.bearerToken } : {})
            },
            {
              db,
              generatePlan: (r, baseUrl) => generatePrTestPlan(r, { baseUrl })
            }
          );
          if (result.finalVerification || body?.prdMarkdown?.trim() || body?.baseUrl?.trim()) {
            const prevVerify = latestVerificationByRun.get(runId);
            setBoundedVerificationEntry(runId, {
              ...prevVerify,
              ...(result.finalVerification ? { verification: result.finalVerification } : {}),
              ...(result.finalVerification?.apiReport
                ? { apiReport: result.finalVerification.apiReport }
                : {}),
              ...(body?.prdMarkdown?.trim() ? { prdMarkdown: body.prdMarkdown } : {}),
              ...(body?.baseUrl?.trim() ? { baseUrl: body.baseUrl } : {})
            });
          }
          await replyJson(200, result);
        } catch (err) {
          await replyError(
            extractErrorStatusCode(err, 400),
            err instanceof Error ? err.message : String(err)
          );
        }
        return;
      }

      // ── POST /api/runs/:runId/export-spec ──────────────────────────────
      const exportSpecMatch = pathname.match(/^\/api\/runs\/([^/]+)\/export-spec$/);
      if (!isCompanion && method === 'POST' && exportSpecMatch) {
        const runId = safeDecodeParam(exportSpecMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const body = await readJsonBody<{
          outputPath?: string;
          overwrite?: boolean;
          includeApiTests?: boolean;
          onlyPassedOrHealed?: boolean;
          baseUrl?: string;
          prdMarkdown?: string;
          verification?: PrRuntimeVerificationRun | null;
          apiReport?: BackendApiVerificationReport | null;
        }>(req);
        try {
          const cachedVerify = latestVerificationByRun.get(runId);
          const effectivePrdMarkdown = body?.prdMarkdown ?? cachedVerify?.prdMarkdown;
          const effectiveVerification =
            body?.verification !== undefined
              ? body.verification
              : (cachedVerify?.verification ?? null);
          const effectiveApiReport =
            body?.apiReport !== undefined
              ? body.apiReport
              : (cachedVerify?.apiReport ?? effectiveVerification?.apiReport ?? null);
          const effectiveBaseUrl =
            body?.baseUrl ??
            effectiveVerification?.baseUrl ??
            cachedVerify?.baseUrl;
          const plan = generatePrTestPlan(run, {
            baseUrl: effectiveBaseUrl
          });
          const exported = await exportPlaywrightSpecToRepo(run, plan, {
            outputPath: body?.outputPath,
            overwrite: body?.overwrite,
            includeApiTests: body?.includeApiTests,
            onlyPassedOrHealed: body?.onlyPassedOrHealed,
            verification: effectiveVerification,
            apiReport: effectiveApiReport
          });
          await replyJson(200, exported);
        } catch (err) {
          await replyError(
            extractErrorStatusCode(err, 400),
            err instanceof Error ? err.message : String(err)
          );
        }
        return;
      }

      // ── POST /api/runs/:runId/self-healing/apply ───────────────────────
      // MUST be checked BEFORE /api/runs/:runId/self-healing
      const selfHealApplyMatch = pathname.match(/^\/api\/runs\/([^/]+)\/self-healing\/apply$/);
      if (method === 'POST' && selfHealApplyMatch) {
        if (isCompanion) {
          await replyError(403, 'Applying self-healing patches is restricted to Desktop.');
          return;
        }
        const runId = safeDecodeParam(selfHealApplyMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const body = await readJsonBody<Partial<ApplySelfHealingRequest>>(req);
        const proposal = body?.proposal;
        if (!proposal) {
          await replyError(400, 'proposal is required');
          return;
        }
        if (
          typeof proposal.specFilePath !== 'string' ||
          !proposal.specFilePath.trim() ||
          proposal.specFilePath.includes('\0')
        ) {
          await replyError(400, 'Invalid proposal.specFilePath');
          return;
        }
        if (hasGitPathSegment(proposal.specFilePath)) {
          await replyError(403, 'Access denied: cannot modify files inside .git/');
          return;
        }
        if (!ALLOWED_SPEC_FILE_RE.test(proposal.specFilePath)) {
          await replyError(400, 'Self-healing apply is restricted to .spec/.test/.e2e test files');
          return;
        }
        if (!Number.isInteger(proposal.specLine) || proposal.specLine < 1) {
          await replyError(400, 'proposal.specLine must be a positive integer');
          return;
        }
        if (typeof proposal.beforeSpecLine !== 'string' || !proposal.beforeSpecLine.trim()) {
          await replyError(400, 'proposal.beforeSpecLine is required for safe line verification');
          return;
        }

        // Validate realpath containment, reject .git/ & non-spec targets, and verify beforeSpecLine matches disk
        let realRepo: string;
        let realTarget: string;
        try {
          realRepo = await fs.realpath(run.repoPath);
          const candidateTarget = path.resolve(realRepo, proposal.specFilePath);
          if (isPathOutsideRoot(realRepo, candidateTarget)) {
            await replyError(403, 'Access denied: specFilePath escapes repository root');
            return;
          }
          realTarget = await fs.realpath(candidateTarget);
          if (isPathOutsideRoot(realRepo, realTarget)) {
            await replyError(403, 'Access denied: specFilePath symlink escapes repository root');
            return;
          }
          const relAfterReal = path.relative(realRepo, realTarget).split(path.sep).join('/');
          if (hasGitPathSegment(relAfterReal)) {
            await replyError(403, 'Access denied: symlink points into .git/');
            return;
          }
          if (!ALLOWED_SPEC_FILE_RE.test(relAfterReal)) {
            await replyError(400, 'Resolved target is not a valid .spec/.test file');
            return;
          }
          const targetStat = await fs.stat(realTarget);
          if (!targetStat.isFile()) {
            await replyError(400, 'Target spec path is not a regular file');
            return;
          }
        } catch (err: unknown) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === 'ENOENT') {
            await replyError(404, `Spec file not found: ${proposal.specFilePath}`);
            return;
          }
          await replyError(400, err instanceof Error ? err.message : String(err));
          return;
        }

        // Verify beforeSpecLine matches actual content on disk at specLine..specEndLine (prevents line-drift corruption)
        const specContent = await fs.readFile(realTarget, 'utf8');
        const specLines = specContent.replace(/\r\n/g, '\n').split('\n');
        const endLine =
          typeof proposal.specEndLine === 'number' &&
          Number.isInteger(proposal.specEndLine) &&
          proposal.specEndLine >= proposal.specLine
            ? proposal.specEndLine
            : proposal.specLine;

        if (proposal.specLine > specLines.length || endLine > specLines.length) {
          await replyError(
            409,
            `File spec chỉ có ${specLines.length} dòng nhưng proposal trỏ tới dòng ${proposal.specLine}. Hãy bấm Quét lại Self-Healing.`
          );
          return;
        }
        const actualSlice = specLines.slice(proposal.specLine - 1, endLine).join('\n').trim();
        const expectedBefore = proposal.beforeSpecLine.replace(/\r\n/g, '\n').trim();
        if (actualSlice !== expectedBefore) {
          await replyError(
            409,
            `Nội dung dòng ${proposal.specLine} của ${proposal.specFilePath} đã thay đổi so với lúc quét (không khớp beforeSpecLine). Hãy bấm Quét lại Self-Healing trước khi áp dụng.`
          );
          return;
        }

        try {
          const patch = await applySelfHealingProposal(realRepo, proposal);
          const resp: ApplySelfHealingResponse = {
            patch,
            proposalId: proposal.id
          };
          await replyJson(200, resp);
        } catch (err) {
          await replyError(
            extractErrorStatusCode(err, 400),
            err instanceof Error ? err.message : String(err)
          );
        }
        return;
      }

      // ── GET /api/runs/:runId/self-healing ──────────────────────────────
      const selfHealMatch = pathname.match(/^\/api\/runs\/([^/]+)\/self-healing$/);
      if (method === 'GET' && selfHealMatch) {
        const runId = safeDecodeParam(selfHealMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const report = await analyzePrSelfHealing(run);
        await replyJson(200, report);
        return;
      }

      // ── Autonomous PR Healer ───────────────────────────────────────────
      // POST /api/runs/:id/healer/start
      const healerStartMatch = pathname.match(/^\/api\/runs\/([^/]+)\/healer\/start$/);
      if (method === 'POST' && healerStartMatch) {
        if (isCompanion) {
          await replyError(403, 'PR Healer is restricted to Desktop.');
          return;
        }
        const runId = safeDecodeParam(healerStartMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const body = await readJsonBody<PrHealerRequest>(req);
        if (
          body.findingIds !== undefined &&
          (!Array.isArray(body.findingIds) ||
            body.findingIds.some((id) => typeof id !== 'string'))
        ) {
          await replyError(400, 'findingIds must be an array of strings when provided');
          return;
        }
        if (
          body.provider !== undefined &&
          body.provider !== 'auto' &&
          body.provider !== 'claude-cli' &&
          body.provider !== 'codex-cli' &&
          body.provider !== 'deterministic-only'
        ) {
          await replyError(
            400,
            'provider must be one of auto, claude-cli, codex-cli, or deterministic-only'
          );
          return;
        }
        if (body.devServerUrl !== undefined && typeof body.devServerUrl !== 'string') {
          await replyError(400, 'devServerUrl must be a string when provided');
          return;
        }
        if (
          body.runCompilerCheck !== undefined &&
          typeof body.runCompilerCheck !== 'boolean'
        ) {
          await replyError(400, 'runCompilerCheck must be a boolean when provided');
          return;
        }
        if (
          body.runPlaywrightVerify !== undefined &&
          typeof body.runPlaywrightVerify !== 'boolean'
        ) {
          await replyError(400, 'runPlaywrightVerify must be a boolean when provided');
          return;
        }
        if (
          body.includeBrokenExternalCallers !== undefined &&
          typeof body.includeBrokenExternalCallers !== 'boolean'
        ) {
          await replyError(400, 'includeBrokenExternalCallers must be a boolean when provided');
          return;
        }
        if (
          body.maxIterations !== undefined &&
          (typeof body.maxIterations !== 'number' ||
            !Number.isFinite(body.maxIterations) ||
            body.maxIterations < 1 ||
            body.maxIterations > 10)
        ) {
          await replyError(400, 'maxIterations must be a finite number between 1 and 10');
          return;
        }
        const session = await runAutonomousPrHealer({ run, request: body, db });
        await replyJson(200, session);
        return;
      }

      // GET /api/runs/:id/healer/sessions
      const healerRunSessionsMatch = pathname.match(/^\/api\/runs\/([^/]+)\/healer\/sessions$/);
      if (method === 'GET' && healerRunSessionsMatch) {
        const runId = safeDecodeParam(healerRunSessionsMatch[1]);
        if (!db.getRunStatus(runId)) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        await replyJson(200, { sessions: listHealerSessionsForRun(runId) });
        return;
      }

      // POST /api/healer/sessions/:sessionId/apply (checked BEFORE GET /api/healer/sessions/:sessionId)
      const healerApplyMatch = pathname.match(/^\/api\/healer\/sessions\/([^/]+)\/apply$/);
      if (method === 'POST' && healerApplyMatch) {
        const sessionId = safeDecodeParam(healerApplyMatch[1]);
        try {
          const applied = await applyHealerSessionToRepo(sessionId);
          await replyJson(200, applied);
        } catch (err) {
          const explicitStatus = extractErrorStatusCode(err, 0);
          const msg = err instanceof Error ? err.message : String(err);
          if (explicitStatus > 0) {
            await replyError(explicitStatus, msg);
          } else {
            const lower = msg.toLowerCase();
            if (lower.includes('không tìm thấy') || lower.includes('not found')) {
              await replyError(404, msg);
            } else if (
              lower.includes('đang chạy') ||
              lower.includes('đã bị hủy') ||
              lower.includes('đã được áp dụng') ||
              lower.includes('conflict')
            ) {
              await replyError(409, msg);
            } else {
              await replyError(400, msg);
            }
          }
        }
        return;
      }

      // POST /api/healer/sessions/:sessionId/discard (checked BEFORE GET /api/healer/sessions/:sessionId)
      const healerDiscardMatch = pathname.match(/^\/api\/healer\/sessions\/([^/]+)\/discard$/);
      if (method === 'POST' && healerDiscardMatch) {
        const sessionId = safeDecodeParam(healerDiscardMatch[1]);
        const session = discardHealerSession(sessionId);
        await replyJson(200, { discarded: Boolean(session), session });
        return;
      }

      // GET /api/healer/sessions/:sessionId
      const healerSessionMatch = pathname.match(/^\/api\/healer\/sessions\/([^/]+)$/);
      if (method === 'GET' && healerSessionMatch) {
        const sessionId = safeDecodeParam(healerSessionMatch[1]);
        const session = getHealerSession(sessionId);
        if (!session) {
          await replyError(404, `Healer session ${sessionId} not found`);
          return;
        }
        await replyJson(200, session);
        return;
      }

      // POST /api/healer/backups/:backupId/undo
      const healerUndoMatch = pathname.match(/^\/api\/healer\/backups\/([^/]+)\/undo$/);
      if (method === 'POST' && healerUndoMatch) {
        const backupId = safeDecodeParam(healerUndoMatch[1]);
        const body = await readJsonBody<{ force?: boolean }>(req);
        try {
          const result = await undoHealerPatch(backupId, { force: Boolean(body?.force) });
          await replyJson(200, result);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const lower = msg.toLowerCase();
          const explicitStatus = extractErrorStatusCode(err, 0);
          if (explicitStatus > 0) {
            await replyError(explicitStatus, msg);
          } else if (lower.includes('không tìm thấy') || lower.includes('not found')) {
            await replyError(404, msg);
          } else if (lower.includes('conflict')) {
            await replyError(409, msg);
          } else {
            await replyError(400, msg);
          }
        }
        return;
      }

      // ── Feature #4: macOS Menu Bar Autopilot ───────────────────────────
      // GET /api/autopilot/status
      if (method === 'GET' && pathname === '/api/autopilot/status') {
        await replyJson(200, autopilot.getStatus());
        return;
      }

      // PUT /api/autopilot/config
      if (method === 'PUT' && pathname === '/api/autopilot/config') {
        const body = await readJsonBody<Partial<AutopilotConfig>>(req);
        if (body.repos !== undefined) {
          if (!Array.isArray(body.repos)) {
            await replyError(400, 'repos must be an array');
            return;
          }
          const existingRepoPaths = new Set<string>();
          for (const existingRepo of autopilot.getStatus().config.repos) {
            const resolvedExisting = path.resolve(expandHomeDir(existingRepo.repoPath));
            existingRepoPaths.add(resolvedExisting);
            existingRepoPaths.add(await canonicalizeRepoPathForLookup(existingRepo.repoPath));
          }
          const validatedRepos = [];
          for (const item of body.repos) {
            if (
              !item ||
              typeof item !== 'object' ||
              typeof item.repoPath !== 'string' ||
              !item.repoPath.trim()
            ) {
              await replyError(400, 'Each watched repo must include a valid repoPath');
              return;
            }
            const validated = await validateGitRepoPath(item.repoPath);
            if (!validated.ok) {
              // Do not lock out autopilot config updates when a previously watched repo vanished on disk
              const normalizedCandidate = path.resolve(expandHomeDir(item.repoPath));
              const canonicalCandidate = await canonicalizeRepoPathForLookup(item.repoPath);
              if (
                validated.statusCode === 404 &&
                (existingRepoPaths.has(normalizedCandidate) ||
                  existingRepoPaths.has(canonicalCandidate))
              ) {
                continue;
              }
              await replyError(400, validated.error);
              return;
            }
            validatedRepos.push({ ...item, repoPath: validated.realRepoPath });
          }
          body.repos = validatedRepos;
        }
        try {
          autopilot.updateConfig(body);
          await replyJson(200, autopilot.getStatus());
        } catch (err) {
          await replyError(
            extractErrorStatusCode(err, 400),
            err instanceof Error ? err.message : String(err)
          );
        }
        return;
      }

      // POST /api/autopilot/repos
      if (method === 'POST' && pathname === '/api/autopilot/repos') {
        const body = await readJsonBody<{
          repoPath?: string;
          autoScanInboxPrs?: boolean;
          autoScanLocalCommits?: boolean;
          enabled?: boolean;
          repoName?: string;
        }>(req);
        if (typeof body.repoPath !== 'string' || !body.repoPath.trim()) {
          await replyError(400, 'repoPath is required');
          return;
        }
        const validated = await validateGitRepoPath(body.repoPath);
        if (!validated.ok) {
          await replyError(400, validated.error);
          return;
        }
        try {
          await autopilot.addRepo(validated.realRepoPath, {
            ...(typeof body.autoScanInboxPrs === 'boolean'
              ? { autoScanInboxPrs: body.autoScanInboxPrs }
              : {}),
            ...(typeof body.autoScanLocalCommits === 'boolean'
              ? { autoScanLocalCommits: body.autoScanLocalCommits }
              : {}),
            ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
            ...(typeof body.repoName === 'string' && body.repoName.trim()
              ? { repoName: body.repoName.trim() }
              : {})
          });
          await replyJson(200, autopilot.getStatus());
        } catch (err) {
          await replyError(
            extractErrorStatusCode(err, 400),
            err instanceof Error ? err.message : String(err)
          );
        }
        return;
      }

      // DELETE /api/autopilot/repos
      if (method === 'DELETE' && pathname === '/api/autopilot/repos') {
        let rawRepoPath = url.searchParams.get('repoPath') ?? undefined;
        if (!rawRepoPath) {
          const body = await readJsonBody<{ repoPath?: string }>(req);
          if (typeof body.repoPath === 'string') {
            rawRepoPath = body.repoPath;
          }
        }
        if (!rawRepoPath || !rawRepoPath.trim() || rawRepoPath.includes('\0')) {
          await replyError(400, 'repoPath is required');
          return;
        }
        const expanded = expandHomeDir(rawRepoPath);
        autopilot.removeRepo(expanded);
        try {
          const real = await fs.realpath(path.resolve(expanded));
          if (real !== path.resolve(expanded)) {
            autopilot.removeRepo(real);
          }
        } catch {
          // ignore if directory was already deleted on disk
        }
        await replyJson(200, autopilot.getStatus());
        return;
      }

      // POST /api/autopilot/poll
      if (method === 'POST' && pathname === '/api/autopilot/poll') {
        const newEvents = await autopilot.pollNow();
        await replyJson(200, { newEvents, status: autopilot.getStatus() });
        return;
      }

      // POST /api/autopilot/events/read-all (checked BEFORE /api/autopilot/events/:eventId/read)
      if (method === 'POST' && pathname === '/api/autopilot/events/read-all') {
        autopilot.markAllRead();
        const status = autopilot.getStatus();
        await replyJson(200, status);
        return;
      }

      // POST /api/autopilot/events/:eventId/read
      const autopilotEventReadMatch = pathname.match(/^\/api\/autopilot\/events\/([^/]+)\/read$/);
      if (method === 'POST' && autopilotEventReadMatch) {
        const eventId = safeDecodeParam(autopilotEventReadMatch[1]);
        autopilot.markEventRead(eventId);
        const status = autopilot.getStatus();
        await replyJson(200, status);
        return;
      }

      // ── GET /api/runs/:runId & DELETE /api/runs/:runId ─────────────────
      const runDetailMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (runDetailMatch) {
        const runId = safeDecodeParam(runDetailMatch[1]);
        if (method === 'GET') {
          const run = db.getRun(runId);
          if (!run) {
            await replyError(404, `Run ${runId} not found`);
            return;
          }
          await replyJson(200, run);
          return;
        }
        if (method === 'DELETE') {
          // Mark deleted BEFORE deleting from DB so an in-flight cancelling pipeline can never resurrect the run
          pipeline.markRunDeleted(runId);
          const deleted = db.deleteRun(runId);
          staleArchGraphRuns.delete(runId);
          staleSlopRadarRuns.delete(runId);
          latestVerificationByRun.delete(runId);
          await replyJson(200, { deleted });
          return;
        }
      }

      await replyError(404, `Route not found: ${method} ${pathname}`);
    } catch (err) {
      const statusCode =
        err instanceof HttpError
          ? err.statusCode
          : typeof (err as { statusCode?: number })?.statusCode === 'number'
            ? (err as { statusCode: number }).statusCode
            : 500;
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        await replyError(statusCode, msg);
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  serverWatchCleanups.set(server, activeWatchCleanups);
  server.on('close', () => {
    autopilot.stop();
    void workspaceRunner.stopAll().catch(() => {});
    if (tempAutopilotConfigPath) {
      void fs.unlink(tempAutopilotConfigPath).catch(() => {});
    }
    for (const cleanup of [...activeWatchCleanups]) {
      cleanup();
    }
  });

  return { server, pipeline, autopilot, workspaceRunner };
}

export async function startServer(
  port: number = Number(process.env.PRISM_PORT || DEFAULT_ENGINE_PORT),
  db: PrismDatabase = getDb(),
  serverOptions?: Omit<CreatePrismServerOptions, 'port'>
): Promise<PrismServerHandle> {
  const recoveredRuns = db.recoverOrphanRunningRuns();
  if (recoveredRuns > 0) {
    console.log(
      `[PrismReview Engine] Recovered ${recoveredRuns} stale running session(s) from previous shutdown.`
    );
  }
  const isEphemeral = port === 0 || isTempDbPath(db.dbPath);
  const { server, pipeline, autopilot, workspaceRunner } = createPrismServer(db, {
    port,
    enableOsNotifications: process.platform === 'darwin' && port !== 0 && !isEphemeral,
    ...serverOptions
  });

  if (autopilot.getStatus().config.enabled && !autopilot.getStatus().running) {
    autopilot.start();
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const url = `http://127.0.0.1:${actualPort}`;

  const activeToken =
    (serverOptions?.authToken ?? process.env.PRISM_ENGINE_TOKEN ?? '').trim() || undefined;
  const sessionFilePath = !isEphemeral
    ? path.join(os.homedir(), '.prism-review', 'engine-session.json')
    : null;
  if (sessionFilePath && activeToken) {
    try {
      fsSync.mkdirSync(path.dirname(sessionFilePath), { recursive: true, mode: 0o700 });
      fsSync.writeFileSync(
        sessionFilePath,
        JSON.stringify({ pid: process.pid, port: actualPort, token: activeToken, startedAt: new Date().toISOString() }),
        { encoding: 'utf8', mode: 0o600 }
      );
      if (process.platform !== 'win32') {
        try {
          fsSync.chmodSync(sessionFilePath, 0o600);
        } catch {
          // ignore chmod error
        }
      }
    } catch {
      // non-fatal session token hint
    }
  }

  console.log(`[PrismReview Engine] Listening on ${url} (DB: ${db.dbPath})`);

  return {
    server,
    port: actualPort,
    url,
    db,
    pipeline,
    autopilot,
    close: () =>
      new Promise<void>((resolve, reject) => {
        if (sessionFilePath && activeToken) {
          try {
            const raw = fsSync.readFileSync(sessionFilePath, 'utf8');
            const parsed = JSON.parse(raw) as { pid?: number };
            if (parsed.pid === process.pid) {
              fsSync.unlinkSync(sessionFilePath);
            }
          } catch {
            // ignore missing/stale session file
          }
        }
        autopilot.stop();
        const cleanups = serverWatchCleanups.get(server);
        if (cleanups) {
          for (const cleanup of [...cleanups]) {
            cleanup();
          }
        }
        void Promise.allSettled([workspaceRunner.stopAll()]).finally(() => {
            server.close((err) => (err ? reject(err) : resolve()));
            // Release keep-alive & SSE sockets immediately so shutdown / Windows updates
            // never hang waiting for idle TCP connections.
            if (typeof server.closeAllConnections === 'function') {
              server.closeAllConnections();
            }
          });
      })
  };
}

export function stripWindowsVerbatimPrefix(filePath: string): string {
  if (filePath.startsWith('\\\\?\\UNC\\')) {
    return `\\\\${filePath.slice('\\\\?\\UNC\\'.length)}`;
  }
  if (filePath.startsWith('\\\\?\\') || filePath.startsWith('\\\\.\\')) {
    return filePath.slice(4);
  }
  return filePath;
}

export function isDirectServerExecution(
  argv1: string | undefined,
  moduleUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (env.PRISM_ENGINE_AUTOSTART === '1') {
    return true;
  }
  try {
    if (!argv1) return false;
    const isWin = platform === 'win32';
    const normalizeForCompare = (rawPath: string): string => {
      const cleaned = isWin ? stripWindowsVerbatimPrefix(rawPath) : rawPath;
      const abs = isWin ? path.win32.resolve(cleaned) : path.resolve(cleaned);
      let resolved = abs;
      try {
        resolved = fsSync.realpathSync(abs);
      } catch {
        resolved = abs;
      }
      const finalPath = isWin ? stripWindowsVerbatimPrefix(resolved) : resolved;
      return isWin ? finalPath.toLowerCase() : finalPath;
    };
    const modulePath = moduleUrl.startsWith('file://')
      ? isWin && process.platform !== 'win32'
        ? decodeURIComponent(new URL(moduleUrl).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\//g, '\\')
        : fileURLToPath(moduleUrl)
      : moduleUrl;
    return normalizeForCompare(argv1) === normalizeForCompare(modulePath);
  } catch {
    return false;
  }
}

// Start server automatically when executed directly (handles macOS /var -> /private/var, Windows \\?\ verbatim paths, and Linux AppImage FUSE mounts)
const isDirectExecution = isDirectServerExecution(process.argv[1], import.meta.url, process.env);

if (isDirectExecution) {
  startServer()
    .then((handle) => {
      let shuttingDown = false;
      const gracefulShutdown = (signal: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`[PrismReview Engine] Received ${signal}, shutting down cleanly...`);
        handle.pipeline.cancelAllRuns();
        const forceExitTimer = setTimeout(() => {
          process.exit(0);
        }, 3_000);
        forceExitTimer.unref();

        void handle
          .close()
          .catch(() => {})
          .finally(() => {
            try {
              handle.db.close();
            } catch {
              // ignore db close errors on shutdown
            }
            clearTimeout(forceExitTimer);
            process.exit(0);
          });
      };

      process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
      process.on('SIGINT', () => gracefulShutdown('SIGINT'));

      // Self-terminate cleanly if the parent Desktop shell exits unexpectedly (crash / force-quit / reinstall)
      const parentPid = Number.parseInt(process.env.PRISM_PARENT_PID ?? '', 10);
      if (Number.isInteger(parentPid) && parentPid > 1) {
        const parentWatchdog = setInterval(() => {
          try {
            process.kill(parentPid, 0);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === 'ESRCH') {
              clearInterval(parentWatchdog);
              gracefulShutdown(`PARENT_EXIT(${parentPid})`);
            }
          }
        }, 750);
        parentWatchdog.unref();
      }
    })
    .catch((err) => {
      console.error('[PrismReview Engine] Failed to start server:', err);
      process.exitCode = 1;
    });
}
