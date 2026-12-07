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
  type AiBudgetSettings,
  type AiEstimateRequest,
  type ApplyLocalFixRequest,
  type ApplyLocalFixResponse,
  type ApplySelfHealingRequest,
  type ApplySelfHealingResponse,
  type AutopilotConfig,
  type BatchFindingUpdateRequest,
  type CompanionPairedDevice,
  type CompanionPermissionMode,
  type CompileRuleRequest,
  type CreateManualFindingRequest,
  type CreateManualFindingResponse,
  type CrossExamRequest,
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
  type ReviewProvider,
  type ReviewRule,
  type ReviewRun,
  type RunPrVerificationRequest,
  type StartReviewRequest,
  type SuppressionScope,
  type TeamMemoryLearnRequest,
  type UnitAiReviewRequest,
  type VisualRegressionRequest
} from '@prism/shared';
import { estimateUnitsAiCost } from './ai/batch-reviewer.js';
import { applyCrossExamToRun, runCrossExamination } from './ai/cross-exam.js';
import { generateFixPrompt } from './ai/fix-prompt.js';
import { estimateQuickAiCost } from './ai/pricing.js';
import { compileNaturalLanguageRule } from './ai/rule-compiler.js';
import { analyzeAiSlopRadar } from './analyzer/ai-slop-radar.js';
import { validateAstGrepPattern } from './analyzer/ast-grep-runner.js';
import { analyzeFullStackMonorepo } from './analyzer/fullstack-bridge.js';
import {
  buildArchifyBundle,
  buildArchitectureGraph,
  exportArchifyStandaloneHtml,
  scanRepoDNA
} from './analyzer/index.js';
import { buildPrWalkthrough } from './analyzer/pr-walkthrough.js';
import { AutopilotDaemon, createPipelinePreScanner } from './autopilot/autopilot-daemon.js';
import {
  detectEnvironment,
  detectInstalledEditors,
  fetchGitHubPrComments,
  fetchMultiPrInbox,
  getRepoInfo,
  openInEditor,
  publishGitHubReview,
  startWorkingTreeWatch,
  type WorkingTreeWatcherHandle
} from './git/index.js';
import { CompanionBridgeManager } from './companion/companion-bridge.js';
import { detectMcpClientStatuses, installMcpForClient } from './mcp/mcp-installer.js';
import { getMcpConfigSnippet } from './mcp/mcp-server.js';
import { runBackendApiVerification } from './testing/api-runner.js';
import {
  captureAuthProfileInteractive,
  deleteAuthProfile,
  detectRunningDevServers,
  listAuthProfiles,
  loadAuthStorageState
} from './testing/auth-profiles.js';
import { runLocalVerificationBenchmark } from './testing/benchmark-runner.js';
import { generateIntentDrivenTestPlan } from './testing/prd-intent-planner.js';
import { listRegressionMemory } from './testing/regression-memory.js';
import { exportPlaywrightSpecToRepo } from './testing/spec-exporter.js';
import {
  applyVerificationHealLoopPatches,
  runVerificationHealLoop
} from './testing/verify-heal-loop.js';
import { ReviewPipelineManager } from './pipeline.js';
import { checkRegexSafety, dryRunRule } from './rules/dry-run.js';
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
import { applyFindingFixToLocalFile, undoLocalPatch } from './rules/local-patch.js';
import {
  discoverRepoInstructions,
  importRepoRules,
  readCombinedRepoGuidelines
} from './rules/repo-guidelines.js';
import {
  learnTeamReviewMemory,
  loadTeamMemoryProfile,
  saveTeamMemoryRulesToRepo
} from './rules/team-memory.js';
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
import { runVisualRegressionDiff } from './testing/visual-diff.js';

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
  'http://127.0.0.1:47891',
  'http://localhost:47891',
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost'
]);

const ALLOWED_LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function isAllowedOrigin(origin: string): boolean {
  const trimmed = origin.trim();
  if (!trimmed) return false;
  if (STATIC_ALLOWED_ORIGINS.has(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:') return false;
    if (!ALLOWED_LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) return false;
    return true;
  } catch {
    return false;
  }
}

function getAllowedRequestOrigin(req?: IncomingMessage): string | undefined {
  const rawOrigin = typeof req?.headers.origin === 'string' ? req.headers.origin.trim() : undefined;
  if (!rawOrigin) return undefined;
  return isAllowedOrigin(rawOrigin) ? rawOrigin : undefined;
}

function setCorsHeaders(res: ServerResponse, req?: IncomingMessage): void {
  res.setHeader('Vary', 'Origin');
  const allowedOrigin = getAllowedRequestOrigin(req);
  if (allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Requested-With, X-Prism-Token'
    );
  }
}

function verifyEngineAuthToken(
  req: IncomingMessage,
  url: URL,
  expectedToken: string | undefined
): boolean {
  if (!expectedToken) return true;
  const headerRaw = req.headers['x-prism-token'];
  const headerToken = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;
  const queryToken = url.searchParams.get('token') ?? undefined;
  const provided = (headerToken ?? queryToken ?? '').trim();
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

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
        error: `Thư mục không phải là Git repository hợp lệ: ${rawRepoPath}`
      };
    }
  } catch {
    return {
      ok: false,
      statusCode: 400,
      error: `Thư mục không phải là Git repository hợp lệ: ${rawRepoPath}`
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

async function hydrateRunFileContentsFromDisk(run: ReviewRun): Promise<ReviewRun> {
  if (!run.repoPath || !run.units || run.units.length === 0) return run;

  let repoReal: string;
  try {
    repoReal = await fs.realpath(run.repoPath);
  } catch {
    return run;
  }

  const MAX_HYDRATE_FILE_BYTES = 2 * 1024 * 1024;
  let hydratedAny = false;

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
            hydratedAny = true;
            return { ...file, newContent: buf.toString('utf8') };
          } catch {
            return file;
          }
        })
      );
      return unitChanged ? { ...unit, files: nextFiles } : unit;
    })
  );

  return hydratedAny ? { ...run, units: nextUnits } : run;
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
  companionBridge: CompanionBridgeManager;
  close: () => Promise<void>;
}

export interface CreatePrismServerOptions {
  port?: number;
  autopilotConfigPath?: string;
  companionStatePath?: string;
  companionPort?: number;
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
  companionBridge: CompanionBridgeManager;
} {
  const pipeline = new ReviewPipelineManager(db);
  const isEphemeral = options.port === 0 || isTempDbPath(db.dbPath);
  const tempAutopilotConfigPath =
    !options.autopilotConfigPath && isEphemeral
      ? path.join(
          os.tmpdir(),
          `prism-autopilot-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`
        )
      : undefined;
  const tempCompanionStatePath =
    !options.companionStatePath && isEphemeral
      ? path.join(
          os.tmpdir(),
          `prism-companion-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`
        )
      : undefined;
  const autopilotConfigPath = options.autopilotConfigPath ?? tempAutopilotConfigPath;
  const companionStatePath = options.companionStatePath ?? tempCompanionStatePath;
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
  const expectedAuthToken =
    (options.authToken ?? process.env.PRISM_ENGINE_TOKEN ?? '').trim() || undefined;
  let cachedEnv: { status: EnvironmentStatus; at: number } | null = null;
  let pendingLaunchTarget: { target: LaunchTarget; storedAt: number } | null = null;

  let companionBridge!: CompanionBridgeManager;

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    companionDevice: CompanionPairedDevice | null
  ): Promise<void> => {
    const replyJson = (statusCode: number, data: unknown) => sendJson(res, statusCode, data, req);
    const replyError = (statusCode: number, message: string) =>
      sendError(res, statusCode, message, req);

    try {
      const isCompanion = companionDevice !== null;
      if (!isCompanion) {
        // Strict Origin allowlist guard: reject any cross-origin request from untrusted origins with 403 (no CORS header).
        // Requests with NO Origin header (curl/CLI/tests/same-origin) remain allowed.
        const rawOrigin =
          typeof req.headers.origin === 'string' ? req.headers.origin.trim() : undefined;
        if (rawOrigin !== undefined && !isAllowedOrigin(rawOrigin)) {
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

        setCorsHeaders(res, req);
      }

      const method = (req.method ?? 'GET').toUpperCase();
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
      if (!isCompanion && expectedAuthToken && !verifyEngineAuthToken(req, url, expectedAuthToken)) {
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

      // ── Remote Companion Bridge Admin Routes (Desktop loopback ONLY) ───
      if (!isCompanion && pathname.startsWith('/api/companion')) {
        if (method === 'GET' && pathname === '/api/companion/stream') {
          const allowedOrigin = getAllowedRequestOrigin(req);
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            Vary: 'Origin',
            'X-Accel-Buffering': 'no',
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

          const sendEvent = (eventName: string, payload: unknown) => {
            if (res.writableEnded || res.destroyed) return;
            res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
          };
          sendEvent('snapshot', { type: 'snapshot', status: companionBridge.getStatus() });
          const unsubscribe = companionBridge.subscribe((ev) => {
            sendEvent(ev.type, ev);
          });
          const heartbeat = setInterval(() => {
            if (res.writableEnded || res.destroyed) {
              clearInterval(heartbeat);
              return;
            }
            res.write(': ping\n\n');
          }, 25_000);
          req.on('close', () => {
            clearInterval(heartbeat);
            unsubscribe();
          });
          return;
        }
        if (method === 'GET' && pathname === '/api/companion/status') {
          await replyJson(200, companionBridge.getStatus());
          return;
        }
        if (method === 'POST' && pathname === '/api/companion/enable') {
          const body = await readJsonBody<{
            port?: number;
            permissionMode?: CompanionPermissionMode;
          }>(req);
          const status = await companionBridge.enable({
            port: typeof body.port === 'number' ? body.port : undefined,
            permissionMode: body.permissionMode
          });
          await replyJson(200, status);
          return;
        }
        if (method === 'POST' && pathname === '/api/companion/disable') {
          const status = await companionBridge.disable();
          await replyJson(200, status);
          return;
        }
        if (method === 'POST' && pathname === '/api/companion/pairing-code') {
          const body = await readJsonBody<{
            permissionMode?: CompanionPermissionMode;
            ttlSeconds?: number;
          }>(req);
          const offer = await companionBridge.createPairingOffer({
            permissionMode: body.permissionMode,
            ttlSeconds: body.ttlSeconds
          });
          await replyJson(200, offer);
          return;
        }
        if (method === 'DELETE' && pathname === '/api/companion/devices') {
          const revokedCount = companionBridge.revokeAllDevices();
          await replyJson(200, { revokedCount, status: companionBridge.getStatus() });
          return;
        }
        const deviceMatch = pathname.match(/^\/api\/companion\/devices\/([^/]+)$/);
        if (method === 'DELETE' && deviceMatch) {
          const deviceId = safeDecodeParam(deviceMatch[1]);
          const revoked = companionBridge.revokeDevice(deviceId);
          await replyJson(200, { revoked, status: companionBridge.getStatus() });
          return;
        }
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
        const info = await getRepoInfo(validated.realRepoPath);
        const hasDna = db.getRepoDNA(validated.realRepoPath) !== null;
        await replyJson(200, { ...info, repoPath: validated.realRepoPath, hasDna });
        return;
      }

      // ── GET /api/repo/file-slice?repoPath=...&filePath=...&line=...&radius=15 ──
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

        const buf = await fs.readFile(realTarget);
        if (isBinaryBuffer(buf)) {
          await replyError(400, `Cannot preview binary file: ${filePath}`);
          return;
        }

        const rawLine = Number.parseInt(url.searchParams.get('line') ?? '1', 10);
        const rawRadius = Number.parseInt(url.searchParams.get('radius') ?? '15', 10);
        const requestedLine = Number.isFinite(rawLine) && rawLine >= 1 ? rawLine : 1;
        const radius = Number.isFinite(rawRadius) ? Math.max(0, Math.min(200, rawRadius)) : 15;

        const content = buf.toString('utf8');
        const allLines = content.split(/\r?\n/);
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

        const safeRelPosix = path.relative(realRepo, realTarget).split(path.sep).join('/');
        const slice: FileSliceResponse = {
          filePath: safeRelPosix,
          absolutePath: realTarget,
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
        const dna = db.getRepoDNA(repoPath);
        await replyJson(200, dna);
        return;
      }

      // ── POST /api/repo/dna { repoPath, force? } ────────────────────────
      if (method === 'POST' && pathname === '/api/repo/dna') {
        const body = await readJsonBody<{ repoPath?: string; force?: boolean }>(req);
        if (!body.repoPath) {
          await replyError(400, 'repoPath is required');
          return;
        }
        if (!body.force) {
          const cached = db.getRepoDNA(body.repoPath);
          if (cached) {
            await replyJson(200, cached);
            return;
          }
        }
        const dna = await scanRepoDNA(body.repoPath);
        db.saveRepoDNA(dna);
        await replyJson(200, dna);
        return;
      }

      // ── GET /api/rules/discover?repoPath=... ───────────────────────────
      if (method === 'GET' && pathname === '/api/rules/discover') {
        const repoPath = url.searchParams.get('repoPath');
        if (!repoPath) {
          await replyError(400, 'Query parameter repoPath is required');
          return;
        }
        const discovered = await discoverRepoInstructions(repoPath);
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
        const imported = await importRepoRules(
          {
            repoPath: validated.realRepoPath,
            filePaths: body.filePaths,
            provider: body.provider,
            save: body.save
          },
          db
        );
        await replyJson(200, imported);
        return;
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
        await replyJson(200, { rules, suppressions, stats });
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
        const compiled = await compileNaturalLanguageRule(
          {
            repoPath: body.repoPath || process.cwd(),
            naturalLanguage: body.naturalLanguage,
            sampleCode: body.sampleCode,
            provider: body.provider ?? 'heuristic'
          },
          db
        );
        await replyJson(200, compiled);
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
        if (!body.repoPath || !body.suppression) {
          await replyError(400, 'repoPath and suppression are required');
          return;
        }
        const validatedRepo = await validateWritableRepoDir(body.repoPath);
        if (!validatedRepo.ok) {
          await replyError(validatedRepo.statusCode, validatedRepo.error);
          return;
        }
        if (
          body.suppression.scope !== undefined &&
          !VALID_SUPPRESSION_SCOPES.has(body.suppression.scope)
        ) {
          await replyError(400, 'Invalid suppression scope');
          return;
        }
        const suppressions = saveSuppression(validatedRepo.realRepoPath, body.suppression);
        await replyJson(200, { suppressions });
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
        const body = await readJsonBody<Partial<AiBudgetSettings>>(req);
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
        const body = await readJsonBody<Partial<AiEstimateRequest>>(req);
        const provider: ReviewProvider =
          body.provider === 'claude-cli' ||
          body.provider === 'codex-cli' ||
          body.provider === 'both' ||
          body.provider === 'ast-only'
            ? body.provider
            : 'ast-only';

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
          const dna = db.getRepoDNA(run.repoPath);
          const repoGuidelines = await readCombinedRepoGuidelines(run.repoPath, 3500).catch(
            () => ''
          );
          const estimate = estimateUnitsAiCost({
            units: [unit],
            provider,
            db,
            rules,
            dna,
            repoGuidelines: repoGuidelines || undefined,
            claudeModel: body.claudeModel ?? run.claudeModel,
            codexModel: body.codexModel ?? run.codexModel,
            smartScope: false
          });
          await replyJson(200, estimate);
          return;
        }

        // Case 2: Exact estimation for an existing runId (or cached demo run)
        if (body.runId) {
          const run = db.getRun(body.runId);
          if (run && run.units.length > 0) {
            const rules = loadEffectiveRules(run.repoPath);
            const dna = db.getRepoDNA(run.repoPath);
            const repoGuidelines = await readCombinedRepoGuidelines(run.repoPath, 3500).catch(
              () => ''
            );
            const estimate = estimateUnitsAiCost({
              units: run.units,
              provider,
              db,
              rules,
              dna,
              repoGuidelines: repoGuidelines || undefined,
              claudeModel: body.claudeModel ?? run.claudeModel,
              codexModel: body.codexModel ?? run.codexModel,
              smartScope: body.smartScope ?? true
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
              const dna = db.getRepoDNA(demoRun.repoPath);
              const repoGuidelines = await readCombinedRepoGuidelines(demoRun.repoPath, 3500).catch(
                () => ''
              );
              const estimate = estimateUnitsAiCost({
                units: demoRun.units,
                provider,
                db,
                rules,
                dna,
                repoGuidelines: repoGuidelines || undefined,
                claudeModel: body.claudeModel,
                codexModel: body.codexModel,
                smartScope: body.smartScope ?? true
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

      // ── GET /api/mcp/status & POST /api/mcp/install (1-Click IDE MCP) ──
      if (!isCompanion && method === 'GET' && pathname === '/api/mcp/status') {
        await replyJson(200, { targets: detectMcpClientStatuses() });
        return;
      }
      if (!isCompanion && method === 'POST' && pathname === '/api/mcp/install') {
        const body = await readJsonBody<{ client?: string }>(req);
        const validClients = new Set(['cursor', 'claude-code', 'codex', 'windsurf', 'vscode']);
        if (!body?.client || !validClients.has(body.client)) {
          await replyError(400, 'Invalid client: must be cursor, claude-code, codex, windsurf, or vscode');
          return;
        }
        try {
          const result = installMcpForClient(
            body.client as 'cursor' | 'claude-code' | 'codex' | 'windsurf' | 'vscode'
          );
          await replyJson(200, result);
        } catch (err) {
          await replyError(400, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      // ── Verification v2 Global Routes (Dev Servers, Auth Profiles, Regression, Benchmark) ──
      if (!isCompanion && pathname.startsWith('/api/verification/')) {
        if (method === 'GET' && pathname === '/api/verification/dev-servers') {
          const servers = await detectRunningDevServers();
          await replyJson(200, { servers });
          return;
        }
        if (method === 'GET' && pathname === '/api/verification/auth-profiles') {
          const repoPath = url.searchParams.get('repoPath') || undefined;
          const profiles = await listAuthProfiles(repoPath);
          await replyJson(200, { profiles });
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
            const profile = await captureAuthProfileInteractive({
              repoPath: body.repoPath,
              name: body.name,
              role: body.role,
              loginUrl: body.loginUrl,
              timeoutSeconds: body.timeoutSeconds
            });
            await replyJson(200, { profile });
          } catch (err) {
            await replyError(400, err instanceof Error ? err.message : String(err));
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
        if (method === 'GET' && pathname === '/api/verification/regression-memory') {
          const repoPath = url.searchParams.get('repoPath') || undefined;
          const entries = listRegressionMemory(repoPath);
          await replyJson(200, { entries });
          return;
        }
        if (method === 'POST' && pathname === '/api/verification/benchmark') {
          const body = await readJsonBody<{ repoPath?: string }>(req);
          const report = await runLocalVerificationBenchmark(body?.repoPath || process.cwd());
          await replyJson(200, report);
          return;
        }
        const applyLoopMatch = pathname.match(/^\/api\/verification\/heal-loop\/([^/]+)\/apply$/);
        if (method === 'POST' && applyLoopMatch) {
          const loopId = safeDecodeParam(applyLoopMatch[1]);
          try {
            const applied = await applyVerificationHealLoopPatches(loopId);
            await replyJson(200, applied);
          } catch (err) {
            await replyError(400, err instanceof Error ? err.message : String(err));
          }
          return;
        }
      }

      // ── POST /api/open-in-editor ───────────────────────────────────────
      if (method === 'POST' && pathname === '/api/open-in-editor') {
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

        const result = await openInEditor({
          repoPath: body.repoPath,
          filePath: body.filePath,
          line: body.line,
          column: body.column,
          editor: body.editor
        });
        if (!result.opened && !result.absolutePath) {
          await replyError(400, result.error || 'Invalid repoPath or filePath');
          return;
        }
        await replyJson(200, result);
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

        const allowedOrigin = isCompanion
          ? typeof req.headers.origin === 'string' && req.headers.origin.trim()
            ? req.headers.origin.trim()
            : '*'
          : getAllowedRequestOrigin(req);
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
                  'Content-Type, Authorization, X-Requested-With, X-Prism-Token, X-Prism-Companion-Token'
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

      // ── POST /api/local-patches/:patchId/undo ──────────────────────────
      const undoPatchMatch = pathname.match(/^\/api\/local-patches\/([^/]+)\/undo$/);
      if (method === 'POST' && undoPatchMatch) {
        const patchId = safeDecodeParam(undoPatchMatch[1]);
        const body = await readJsonBody<{ force?: boolean }>(req);
        try {
          const result = await undoLocalPatch(patchId, { force: Boolean(body?.force) });
          await replyJson(200, result);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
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
        if (!body.repoPath && !body.resumeRunId) {
          await replyError(400, 'repoPath (or resumeRunId) is required');
          return;
        }
        if (
          (typeof body.baseRef === 'string' && body.baseRef.trim().startsWith('-')) ||
          (typeof body.headRef === 'string' && body.headRef.trim().startsWith('-'))
        ) {
          await replyError(400, 'Invalid git ref: refs cannot start with "-"');
          return;
        }
        const effectiveRepoPath =
          body.repoPath ||
          (body.resumeRunId ? db.getRunRepoPath(body.resumeRunId) ?? undefined : undefined);
        if (!effectiveRepoPath) {
          await replyError(404, `Run ${body.resumeRunId} not found`);
          return;
        }
        const result = await pipeline.startReview({
          ...body,
          repoPath: effectiveRepoPath,
          provider: body.provider ?? 'ast-only'
        });
        companionBridge.broadcastToMobile({
          type: 'runs_changed',
          runId: result.runId,
          ts: Date.now()
        });
        const unsubDone = pipeline.subscribe(result.runId, (ev) => {
          if (ev.stage === 'completed' || ev.stage === 'error' || ev.stage === 'paused-rate-limit') {
            companionBridge.broadcastToMobile({
              type: 'runs_changed',
              runId: result.runId,
              ts: Date.now()
            });
            unsubDone();
          }
        });
        await replyJson(200, result);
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

        const allowedOrigin = isCompanion
          ? typeof req.headers.origin === 'string' && req.headers.origin.trim()
            ? req.headers.origin.trim()
            : '*'
          : getAllowedRequestOrigin(req);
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
                  'Content-Type, Authorization, X-Requested-With, X-Prism-Token, X-Prism-Companion-Token'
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

        const resp: CreateManualFindingResponse = { finding, summary };
        if (companionDevice) {
          companionBridge.notifyDeviceActivity(companionDevice, 'finding_created', {
            runId,
            findingId: finding.id
          });
        }
        companionBridge.broadcastToMobile({
          type: 'finding_updated',
          runId,
          findingId: finding.id,
          ts: Date.now()
        });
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

        if (companionDevice) {
          companionBridge.notifyDeviceActivity(companionDevice, 'findings_batch_updated', {
            runId,
            count: body.updates.length
          });
        }
        companionBridge.broadcastToMobile({
          type: 'finding_updated',
          runId,
          ts: Date.now()
        });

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
          await replyError(400, err instanceof Error ? err.message : String(err));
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

        // Write FalsePositiveSuppression to disk BEFORE committing DB decision so a disk error never desyncs SQLite
        if (body.decision === 'false-positive' && repoPath) {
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

        if (companionDevice) {
          companionBridge.notifyDeviceActivity(companionDevice, 'finding_updated', {
            runId,
            findingId,
            decision: body.decision
          });
        }
        companionBridge.broadcastToMobile({
          type: 'finding_updated',
          runId,
          findingId,
          decision: body.decision,
          ts: Date.now()
        });

        // Return both `{ finding, summary, suppressionId? }` and backward-compatible top-level Finding fields
        await replyJson(200, {
          ...updatedPair.finding,
          finding: updatedPair.finding,
          summary: updatedPair.summary,
          ...(createdSuppressionId ? { suppressionId: createdSuppressionId } : {})
        });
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

        const publishResult = await publishGitHubReview(
          run.repoPath,
          run.pr.number,
          {
            mode: body.mode ?? 'pending-draft',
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
            run.githubComments = refreshedComments;
            db.saveRun(run);
          }
        }

        if (companionDevice && publishResult.success) {
          companionBridge.notifyDeviceActivity(companionDevice, 'github_published', { runId });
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
        if (run.architectureGraph && url.searchParams.get('refresh') !== '1') {
          await replyJson(200, run.architectureGraph);
          return;
        }
        // Hydrate file contents from disk before rebuilding so stripped runs never overwrite a valid graph
        const hydratedRun = await hydrateRunFileContentsFromDisk(run);
        const graph = buildArchitectureGraph(hydratedRun);
        run.architectureGraph = graph;
        db.saveRun(run);
        await replyJson(200, graph);
        return;
      }

      // ── GET /api/runs/:runId/archify/export-html ───────────────────────
      // MUST be checked BEFORE /api/runs/:runId/archify
      const archifyExportMatch = pathname.match(/^\/api\/runs\/([^/]+)\/archify\/export-html$/);
      if (method === 'GET' && archifyExportMatch) {
        const runId = safeDecodeParam(archifyExportMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const hydratedRun = await hydrateRunFileContentsFromDisk(run);
        const bundle = buildArchifyBundle(hydratedRun);
        const exported = exportArchifyStandaloneHtml(bundle);
        await replyJson(200, exported);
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
        const hydratedRun = await hydrateRunFileContentsFromDisk(run);
        const bundle = buildArchifyBundle(hydratedRun);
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
        const body = await readJsonBody<RunPrVerificationRequest>(req);
        const plan = body?.prdMarkdown?.trim()
          ? await generateIntentDrivenTestPlan(run, {
              baseUrl: body.baseUrl,
              prdMarkdown: body.prdMarkdown,
              includeRegressionMemory: true
            })
          : generatePrTestPlan(run, { baseUrl: body?.baseUrl });
        const result = await runPrRuntimeVerification(run, plan, body);
        await replyJson(200, result);
        return;
      }

      // ── POST /api/runs/:runId/prd-plan ─────────────────────────────────
      const prdPlanMatch = pathname.match(/^\/api\/runs\/([^/]+)\/prd-plan$/);
      if (!isCompanion && method === 'POST' && prdPlanMatch) {
        const runId = safeDecodeParam(prdPlanMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const body = await readJsonBody<{
          baseUrl?: string;
          prdMarkdown?: string;
          useAi?: boolean;
          provider?: 'claude-cli' | 'codex-cli';
          includeRegressionMemory?: boolean;
        }>(req);
        const plan = await generateIntentDrivenTestPlan(run, body ?? {});
        await replyJson(200, plan);
        return;
      }

      // ── POST /api/runs/:runId/api-verify ───────────────────────────────
      const apiVerifyMatch = pathname.match(/^\/api\/runs\/([^/]+)\/api-verify$/);
      if (!isCompanion && method === 'POST' && apiVerifyMatch) {
        const runId = safeDecodeParam(apiVerifyMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const body = await readJsonBody<{
          apiBaseUrl?: string;
          authProfileId?: string;
          bearerToken?: string;
        }>(req);
        if (!body?.apiBaseUrl?.trim()) {
          await replyError(400, 'apiBaseUrl is required');
          return;
        }
        try {
          const loaded = body.authProfileId
            ? await loadAuthStorageState(body.authProfileId).catch(() => null)
            : null;
          const cookieHeader = loaded?.storageState.cookies.length
            ? loaded.storageState.cookies.map((c) => `${c.name}=${c.value}`).join('; ')
            : undefined;
          const report = await runBackendApiVerification(run, {
            apiBaseUrl: body.apiBaseUrl,
            cookieHeader,
            bearerToken: body.bearerToken
          });
          await replyJson(200, report);
        } catch (err) {
          await replyError(400, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      // ── POST /api/runs/:runId/heal-loop ────────────────────────────────
      const healLoopMatch = pathname.match(/^\/api\/runs\/([^/]+)\/heal-loop$/);
      if (!isCompanion && method === 'POST' && healLoopMatch) {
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
          provider?: 'claude-cli' | 'codex-cli' | 'auto';
          maxIterations?: number;
        }>(req);
        const result = await runVerificationHealLoop(run, body ?? {}, {
          generatePlan: (r, baseUrl, prdMarkdown) =>
            generateIntentDrivenTestPlan(r, {
              baseUrl,
              prdMarkdown,
              includeRegressionMemory: true
            })
        });
        await replyJson(200, result);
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
        }>(req);
        try {
          const plan = await generateIntentDrivenTestPlan(run, { includeRegressionMemory: true });
          const exported = await exportPlaywrightSpecToRepo(run, plan, body ?? {});
          await replyJson(200, exported);
        } catch (err) {
          await replyError(400, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      // ── POST /api/runs/:runId/self-healing/apply ───────────────────────
      // MUST be checked BEFORE /api/runs/:runId/self-healing
      const selfHealApplyMatch = pathname.match(/^\/api\/runs\/([^/]+)\/self-healing\/apply$/);
      if (method === 'POST' && selfHealApplyMatch) {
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
          await replyError(400, err instanceof Error ? err.message : String(err));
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

      // ── POST /api/runs/:runId/visual-diff ──────────────────────────────
      const visualDiffMatch = pathname.match(/^\/api\/runs\/([^/]+)\/visual-diff$/);
      if (method === 'POST' && visualDiffMatch) {
        const runId = safeDecodeParam(visualDiffMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const body = await readJsonBody<VisualRegressionRequest>(req);
        const report = await runVisualRegressionDiff(run, body);
        await replyJson(200, report);
        return;
      }

      // ── Feature #1: Multi-Model Cross-Examination Council ──────────────
      // POST /api/runs/:id/cross-exam & GET /api/runs/:id/cross-exam
      const crossExamMatch = pathname.match(/^\/api\/runs\/([^/]+)\/cross-exam$/);
      if (crossExamMatch && (method === 'POST' || method === 'GET')) {
        const runId = safeDecodeParam(crossExamMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        if (method === 'GET') {
          await replyJson(200, { report: run.crossExamReport ?? null });
          return;
        }
        const body = await readJsonBody<CrossExamRequest>(req);
        if (
          body.findingIds !== undefined &&
          (!Array.isArray(body.findingIds) ||
            body.findingIds.some((id) => typeof id !== 'string'))
        ) {
          await replyError(400, 'findingIds must be an array of strings when provided');
          return;
        }
        if (
          body.defenseProvider !== undefined &&
          body.defenseProvider !== 'claude-cli' &&
          body.defenseProvider !== 'codex-cli' &&
          body.defenseProvider !== 'auto'
        ) {
          await replyError(400, 'defenseProvider must be one of claude-cli, codex-cli, or auto');
          return;
        }
        if (
          body.maxFindings !== undefined &&
          (typeof body.maxFindings !== 'number' ||
            !Number.isFinite(body.maxFindings) ||
            body.maxFindings < 1)
        ) {
          await replyError(400, 'maxFindings must be a positive number when provided');
          return;
        }
        const isValidModelName = (val: unknown): boolean =>
          typeof val === 'string' &&
          val.trim().length > 0 &&
          val.trim().length <= 128 &&
          !val.trim().startsWith('-') &&
          /^[A-Za-z0-9._:/-]+$/.test(val.trim());
        if (body.claudeModel !== undefined && !isValidModelName(body.claudeModel)) {
          await replyError(400, 'claudeModel must be a valid model identifier');
          return;
        }
        if (body.codexModel !== undefined && !isValidModelName(body.codexModel)) {
          await replyError(400, 'codexModel must be a valid model identifier');
          return;
        }
        const report = await runCrossExamination({ run, request: body, db });
        const updatedRun = applyCrossExamToRun(run, report);
        db.saveRun(updatedRun);
        await replyJson(200, { report, run: updatedRun });
        return;
      }

      // ── Feature #2: Autonomous PR Healer ───────────────────────────────
      // POST /api/runs/:id/healer/start
      const healerStartMatch = pathname.match(/^\/api\/runs\/([^/]+)\/healer\/start$/);
      if (method === 'POST' && healerStartMatch) {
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
        const session = await runAutonomousPrHealer({ run, request: body });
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
          const msg = err instanceof Error ? err.message : String(err);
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
        try {
          const result = await undoHealerPatch(backupId);
          await replyJson(200, result);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const lower = msg.toLowerCase();
          if (lower.includes('không tìm thấy') || lower.includes('not found')) {
            await replyError(404, msg);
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
          const validatedRepos = [];
          for (const item of body.repos) {
            if (!item || typeof item !== 'object' || typeof item.repoPath !== 'string') {
              await replyError(400, 'Each watched repo must include a valid repoPath');
              return;
            }
            const validated = await validateWritableRepoDir(item.repoPath);
            if (!validated.ok) {
              await replyError(validated.statusCode, validated.error);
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
          await replyError(400, err instanceof Error ? err.message : String(err));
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
        const validated = await validateWritableRepoDir(body.repoPath);
        if (!validated.ok) {
          await replyError(validated.statusCode, validated.error);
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
          await replyError(400, err instanceof Error ? err.message : String(err));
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
        await replyJson(200, autopilot.getStatus());
        return;
      }

      // POST /api/autopilot/events/:eventId/read
      const autopilotEventReadMatch = pathname.match(/^\/api\/autopilot\/events\/([^/]+)\/read$/);
      if (method === 'POST' && autopilotEventReadMatch) {
        const eventId = safeDecodeParam(autopilotEventReadMatch[1]);
        autopilot.markEventRead(eventId);
        await replyJson(200, autopilot.getStatus());
        return;
      }

      // ── Feature #5: Team Review Memory ─────────────────────────────────
      // GET /api/team-memory?repoPath=...
      if (method === 'GET' && pathname === '/api/team-memory') {
        const repoPath = url.searchParams.get('repoPath');
        if (!repoPath) {
          await replyError(400, 'Query parameter repoPath is required');
          return;
        }
        const validated = await validateWritableRepoDir(repoPath);
        if (!validated.ok) {
          await replyError(validated.statusCode, validated.error);
          return;
        }
        const profile = await loadTeamMemoryProfile(validated.realRepoPath);
        await replyJson(200, { profile });
        return;
      }

      // POST /api/team-memory/learn
      if (method === 'POST' && pathname === '/api/team-memory/learn') {
        const body = await readJsonBody<Partial<TeamMemoryLearnRequest>>(req);
        if (!body.repoPath) {
          await replyError(400, 'repoPath is required');
          return;
        }
        if (
          body.maxPrs !== undefined &&
          (typeof body.maxPrs !== 'number' ||
            !Number.isFinite(body.maxPrs) ||
            body.maxPrs < 1 ||
            body.maxPrs > 100)
        ) {
          await replyError(400, 'maxPrs must be a finite number between 1 and 100');
          return;
        }
        if (
          body.includeLocalHistoryFallback !== undefined &&
          typeof body.includeLocalHistoryFallback !== 'boolean'
        ) {
          await replyError(400, 'includeLocalHistoryFallback must be a boolean when provided');
          return;
        }
        const validated = await validateWritableRepoDir(body.repoPath);
        if (!validated.ok) {
          await replyError(validated.statusCode, validated.error);
          return;
        }
        const profile = await learnTeamReviewMemory({
          repoPath: validated.realRepoPath,
          maxPrs: body.maxPrs,
          includeLocalHistoryFallback: body.includeLocalHistoryFallback
        });
        await replyJson(200, profile);
        return;
      }

      // POST /api/team-memory/save-rules
      if (method === 'POST' && pathname === '/api/team-memory/save-rules') {
        const body = await readJsonBody<{
          repoPath?: string;
          patternIds?: string[];
          boundaryIds?: string[];
        }>(req);
        if (!body.repoPath) {
          await replyError(400, 'repoPath is required');
          return;
        }
        if (
          !Array.isArray(body.patternIds) ||
          body.patternIds.some((id) => typeof id !== 'string')
        ) {
          await replyError(400, 'patternIds array is required');
          return;
        }
        if (
          body.boundaryIds !== undefined &&
          (!Array.isArray(body.boundaryIds) ||
            body.boundaryIds.some((id) => typeof id !== 'string'))
        ) {
          await replyError(400, 'boundaryIds must be an array of strings when provided');
          return;
        }
        const validated = await validateWritableRepoDir(body.repoPath);
        if (!validated.ok) {
          await replyError(validated.statusCode, validated.error);
          return;
        }
        try {
          const result = await saveTeamMemoryRulesToRepo(
            validated.realRepoPath,
            body.patternIds,
            body.boundaryIds
          );
          const profile = await loadTeamMemoryProfile(validated.realRepoPath);
          await replyJson(200, { ...result, profile });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.toLowerCase().includes('no team review memory profile found')) {
            await replyError(404, msg);
          } else {
            await replyError(400, msg);
          }
        }
        return;
      }

      // ── Feature #6: Full-Stack Monorepo Report ─────────────────────────
      // GET /api/runs/:id/fullstack
      const fullstackMatch = pathname.match(/^\/api\/runs\/([^/]+)\/fullstack$/);
      if (method === 'GET' && fullstackMatch) {
        const runId = safeDecodeParam(fullstackMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        if (run.fullstackReport && url.searchParams.get('refresh') !== '1') {
          await replyJson(200, run.fullstackReport);
          return;
        }
        const hydratedRun = await hydrateRunFileContentsFromDisk(run);
        const allFiles = hydratedRun.units.flatMap((u) => u.files);
        const unitIdByFile = new Map<string, string>();
        for (const unit of hydratedRun.units) {
          for (const file of unit.files) {
            unitIdByFile.set(file.path, unit.id);
          }
        }
        const { report } = analyzeFullStackMonorepo(allFiles, run.id, unitIdByFile, run.repoPath);
        run.fullstackReport = report;
        db.saveRun(run);
        await replyJson(200, report);
        return;
      }

      // ── Feature #7: 60s PR Walkthrough & AI Slop Radar ─────────────────
      // GET /api/runs/:id/walkthrough
      const walkthroughMatch = pathname.match(/^\/api\/runs\/([^/]+)\/walkthrough$/);
      if (method === 'GET' && walkthroughMatch) {
        const runId = safeDecodeParam(walkthroughMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const slopRadar = run.slopRadar ?? analyzeAiSlopRadar(run);
        const walkthrough = buildPrWalkthrough(run, { slopRadar });
        await replyJson(200, { walkthrough, slopRadar });
        return;
      }

      // GET /api/runs/:id/slop-radar
      const slopRadarMatch = pathname.match(/^\/api\/runs\/([^/]+)\/slop-radar$/);
      if (method === 'GET' && slopRadarMatch) {
        const runId = safeDecodeParam(slopRadarMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const slopRadar = run.slopRadar ?? analyzeAiSlopRadar(run);
        await replyJson(200, slopRadar);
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

  companionBridge = new CompanionBridgeManager({
    statePath: companionStatePath,
    initialPort: options.companionPort,
    apiHandler: handleRequest
  });

  const server = http.createServer((req, res) => {
    void handleRequest(req, res, null);
  });

  serverWatchCleanups.set(server, activeWatchCleanups);
  server.on('close', () => {
    autopilot.stop();
    void companionBridge.close();
    if (tempAutopilotConfigPath) {
      void fs.unlink(tempAutopilotConfigPath).catch(() => {});
    }
    if (tempCompanionStatePath) {
      void fs.unlink(tempCompanionStatePath).catch(() => {});
    }
    for (const cleanup of [...activeWatchCleanups]) {
      cleanup();
    }
  });

  return { server, pipeline, autopilot, companionBridge };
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
  const { server, pipeline, autopilot, companionBridge } = createPrismServer(db, {
    port,
    enableOsNotifications: process.platform === 'darwin' && port !== 0 && !isEphemeral,
    ...serverOptions
  });

  if (autopilot.getStatus().config.enabled && !autopilot.getStatus().running) {
    autopilot.start();
  }

  if (!isEphemeral && (companionBridge.getStatus().enabled || process.env.PRISM_COMPANION_ENABLED === '1')) {
    await companionBridge.enable().catch((err: unknown) => {
      console.warn('[PrismReview Companion] Failed to auto-start remote bridge:', err);
    });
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

  console.log(`[PrismReview Engine] Listening on ${url} (DB: ${db.dbPath})`);

  return {
    server,
    port: actualPort,
    url,
    db,
    pipeline,
    autopilot,
    companionBridge,
    close: () =>
      new Promise<void>((resolve, reject) => {
        autopilot.stop();
        const cleanups = serverWatchCleanups.get(server);
        if (cleanups) {
          for (const cleanup of [...cleanups]) {
            cleanup();
          }
        }
        void companionBridge
          .close()
          .catch(() => {})
          .finally(() => {
            server.close((err) => (err ? reject(err) : resolve()));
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
        }, 1_500);
        parentWatchdog.unref();
      }
    })
    .catch((err) => {
      console.error('[PrismReview Engine] Failed to start server:', err);
      process.exitCode = 1;
    });
}
