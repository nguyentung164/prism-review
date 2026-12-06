import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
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
  type BatchFindingUpdateRequest,
  type CompileRuleRequest,
  type CreateManualFindingRequest,
  type CreateManualFindingResponse,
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
  type ReviewProvider,
  type ReviewRule,
  type RunPrVerificationRequest,
  type StartReviewRequest,
  type SuppressionScope,
  type UnitAiReviewRequest,
  type VisualRegressionRequest
} from '@prism/shared';
import { estimateUnitsAiCost } from './ai/batch-reviewer.js';
import { generateFixPrompt } from './ai/fix-prompt.js';
import { estimateQuickAiCost } from './ai/pricing.js';
import { compileNaturalLanguageRule } from './ai/rule-compiler.js';
import {
  buildArchifyBundle,
  buildArchitectureGraph,
  exportArchifyStandaloneHtml,
  scanRepoDNA
} from './analyzer/index.js';
import {
  detectEnvironment,
  detectInstalledEditors,
  fetchMultiPrInbox,
  getRepoInfo,
  openInEditor,
  publishGitHubReview,
  startWorkingTreeWatch,
  type WorkingTreeWatcherHandle
} from './git/index.js';
import { getMcpConfigSnippet } from './mcp/mcp-server.js';
import { ReviewPipelineManager } from './pipeline.js';
import { dryRunRule } from './rules/dry-run.js';
import {
  deleteRule,
  deleteSuppression,
  loadEffectiveRules,
  loadSuppressions,
  removeMatchingSuppression,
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
import { getDb, type PrismDatabase } from './storage/db.js';
import { runPrRuntimeVerification } from './testing/playwright-runner.js';
import { generatePrTestPlan } from './testing/pr-test-planner.js';
import { analyzePrSelfHealing, applySelfHealingProposal } from './testing/self-healer.js';
import { runVisualRegressionDiff } from './testing/visual-diff.js';

const gzipAsync = promisify(zlib.gzip);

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

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
}

const GZIP_MIN_BYTES = 8 * 1024;
const MAX_FILE_SLICE_BYTES = 10 * 1024 * 1024;
const LAUNCH_TARGET_TTL_MS = 2 * 60 * 1000;
const VALID_SEVERITIES = new Set<FindingSeverity>(['critical', 'high', 'medium', 'low', 'info']);

function buildSuppressionInputForFinding(
  finding: Finding,
  suppressionScope?: SuppressionScope,
  reason?: string
): SuppressionInput {
  const scope: SuppressionScope = suppressionScope ?? 'line';
  const normFilePath = finding.filePath.replace(/\\/g, '/').replace(/^\.\//, '');

  let filePattern: string;
  let symbolOrSnippet: string | undefined;

  if (scope === 'repo') {
    filePattern = '**';
  } else if (scope === 'folder') {
    const dir = path.posix.dirname(normFilePath);
    filePattern = dir && dir !== '.' ? `${dir}/**` : '**';
  } else if (scope === 'file') {
    filePattern = normFilePath;
  } else {
    filePattern = normFilePath;
    symbolOrSnippet =
      finding.duplicateMatch?.newSymbol ??
      finding.codeSnippet?.trim().slice(0, 80) ??
      undefined;
  }

  return {
    ruleId: finding.ruleId,
    filePattern,
    ...(symbolOrSnippet ? { symbolOrSnippet } : {}),
    scope,
    reason: reason?.trim() || 'Marked as false positive during review'
  };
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
  setCorsHeaders(res);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const payload = Buffer.from(JSON.stringify(data), 'utf8');

  if (acceptsGzip(req) && payload.byteLength > GZIP_MIN_BYTES) {
    const compressed = await gzipAsync(payload, { level: 5 });
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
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
      throw new Error('Request body exceeds 10MB limit');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error('Invalid JSON request body');
  }
}

export interface PrismServerHandle {
  server: http.Server;
  port: number;
  url: string;
  db: PrismDatabase;
  pipeline: ReviewPipelineManager;
  close: () => Promise<void>;
}

const serverWatchCleanups = new WeakMap<http.Server, Set<() => void>>();

export function createPrismServer(db: PrismDatabase = getDb()): {
  server: http.Server;
  pipeline: ReviewPipelineManager;
} {
  const pipeline = new ReviewPipelineManager(db);
  const activeWatchCleanups = new Set<() => void>();
  let cachedEnv: { status: EnvironmentStatus; at: number } | null = null;
  let pendingLaunchTarget: { target: LaunchTarget; storedAt: number } | null = null;

  const server = http.createServer(async (req, res) => {
    setCorsHeaders(res);

    const replyJson = (statusCode: number, data: unknown) => sendJson(res, statusCode, data, req);
    const replyError = (statusCode: number, message: string) =>
      sendError(res, statusCode, message, req);

    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const host = req.headers.host || `127.0.0.1:${DEFAULT_ENGINE_PORT}`;
    const url = new URL(req.url || '/', `http://${host}`);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    try {
      // ── GET /api/ping (<1ms liveness probe, zero subprocesses) ─────────
      if (method === 'GET' && pathname === '/api/ping') {
        const body = JSON.stringify({ ok: true, ts: Date.now() });
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Length', Buffer.byteLength(body));
        res.end(body);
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
        const info = await getRepoInfo(repoPath);
        const hasDna = db.getRepoDNA(repoPath) !== null;
        await replyJson(200, { ...info, hasDna });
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

        const resolvedRepo = path.resolve(repoPath);
        const resolvedTarget = path.resolve(resolvedRepo, filePath);
        const relCheck = path.relative(resolvedRepo, resolvedTarget);
        if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          await replyError(403, 'Access denied: filePath must stay within repoPath');
          return;
        }

        let stat;
        try {
          stat = await fs.stat(resolvedTarget);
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

        // Guard against symlinks pointing outside repoPath
        const [realRepo, realTarget] = await Promise.all([
          fs.realpath(resolvedRepo),
          fs.realpath(resolvedTarget)
        ]);
        const realRel = path.relative(realRepo, realTarget);
        if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
          await replyError(403, 'Access denied: symlink escapes repoPath');
          return;
        }

        const rawLine = Number.parseInt(url.searchParams.get('line') ?? '1', 10);
        const rawRadius = Number.parseInt(url.searchParams.get('radius') ?? '15', 10);
        const requestedLine = Number.isFinite(rawLine) && rawLine >= 1 ? rawLine : 1;
        const radius = Number.isFinite(rawRadius) ? Math.max(0, Math.min(200, rawRadius)) : 15;

        const content = await fs.readFile(realTarget, 'utf8');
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

        const slice: FileSliceResponse = {
          filePath: relCheck.replace(/\\/g, '/'),
          absolutePath: resolvedTarget,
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
        const imported = await importRepoRules({
          repoPath: body.repoPath,
          filePaths: body.filePaths,
          provider: body.provider,
          save: body.save
        });
        await replyJson(200, imported);
        return;
      }

      // ── GET /api/inbox?repoPaths=... ───────────────────────────────────
      if (method === 'GET' && pathname === '/api/inbox') {
        const repoPaths: string[] = [];
        for (const raw of [
          ...url.searchParams.getAll('repoPaths'),
          ...url.searchParams.getAll('repoPath')
        ]) {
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
        const rules = saveRule(body.repoPath, body.rule);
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
        const ruleId = decodeURIComponent(deleteRuleMatch[1]);
        const repoPath = url.searchParams.get('repoPath');
        if (!repoPath) {
          await replyError(400, 'Query parameter repoPath is required');
          return;
        }
        const rules = deleteRule(repoPath, ruleId);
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
        const suppressions = saveSuppression(body.repoPath, body.suppression);
        await replyJson(200, { suppressions });
        return;
      }

      // ── DELETE /api/suppressions/:id?repoPath=... ──────────────────────
      const deleteSupMatch = pathname.match(/^\/api\/suppressions\/([^/]+)$/);
      if (method === 'DELETE' && deleteSupMatch) {
        const supId = decodeURIComponent(deleteSupMatch[1]);
        const repoPath = url.searchParams.get('repoPath');
        if (!repoPath) {
          await replyError(400, 'Query parameter repoPath is required');
          return;
        }
        const suppressions = deleteSuppression(repoPath, supId);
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
        let body: Partial<AiBudgetSettings>;
        try {
          body = await readJsonBody<Partial<AiBudgetSettings>>(req);
        } catch (err) {
          await replyError(400, err instanceof Error ? err.message : String(err));
          return;
        }
        db.saveAiBudgetSettings(body);
        const status = db.getAiBudgetStatus();
        await replyJson(200, status);
        return;
      }

      // ── POST /api/ai/budget/reset ──────────────────────────────────────
      if (method === 'POST' && pathname === '/api/ai/budget/reset') {
        let body: { scope?: 'month' | 'all' } = {};
        try {
          body = await readJsonBody<{ scope?: 'month' | 'all' }>(req);
        } catch {
          body = {};
        }
        const scope = body?.scope === 'all' ? 'all' : 'month';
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
        let body: Partial<AiEstimateRequest>;
        try {
          body = await readJsonBody<Partial<AiEstimateRequest>>(req);
        } catch (err) {
          await replyError(400, err instanceof Error ? err.message : String(err));
          return;
        }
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

      // ── POST /api/open-in-editor ───────────────────────────────────────
      if (method === 'POST' && pathname === '/api/open-in-editor') {
        let body: Partial<OpenInEditorRequest>;
        try {
          body = await readJsonBody<Partial<OpenInEditorRequest>>(req);
        } catch (err) {
          await replyError(400, err instanceof Error ? err.message : String(err));
          return;
        }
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
        const resolvedRepoPath = path.resolve(repoPath);
        try {
          const stat = await fs.stat(resolvedRepoPath);
          if (!stat.isDirectory()) {
            await replyError(400, `repoPath is not a directory: ${repoPath}`);
            return;
          }
        } catch {
          await replyError(400, `repoPath does not exist or is not a directory: ${repoPath}`);
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With'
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
        const patchId = decodeURIComponent(undoPatchMatch[1]);
        let body: { force?: boolean };
        try {
          body = await readJsonBody<{ force?: boolean }>(req);
        } catch (err) {
          await replyError(400, err instanceof Error ? err.message : String(err));
          return;
        }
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
        const runId = decodeURIComponent(streamMatch[1]);
        const currentStatus = db.getRunStatus(runId);
        if (!currentStatus) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*'
        });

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

        const keepAlive = setInterval(() => {
          if (!res.writableEnded) {
            res.write(': keepalive\n\n');
          }
        }, 15_000);

        const unsubscribe = pipeline.subscribe(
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
              clearInterval(keepAlive);
              unsubscribe();
              if (!res.writableEnded) res.end();
            }
          }
        );

        req.on('close', () => {
          clearInterval(keepAlive);
          unsubscribe();
        });
        return;
      }

      // ── POST /api/runs/:runId/cancel ───────────────────────────────────
      const cancelMatch = pathname.match(/^\/api\/runs\/([^/]+)\/cancel$/);
      if (method === 'POST' && cancelMatch) {
        const runId = decodeURIComponent(cancelMatch[1]);
        const ok = pipeline.cancelRun(runId) || db.cancelStaleRunningRun(runId);
        await replyJson(200, { ok });
        return;
      }

      // ── POST /api/runs/:runId/units/:unitId/ai-review ──────────────────
      const unitAiMatch = pathname.match(/^\/api\/runs\/([^/]+)\/units\/([^/]+)\/ai-review$/);
      if (method === 'POST' && unitAiMatch) {
        const runId = decodeURIComponent(unitAiMatch[1]);
        const unitId = decodeURIComponent(unitAiMatch[2]);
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
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('not found')) {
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
        const runId = decodeURIComponent(createFindingMatch[1]);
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
        const severity: FindingSeverity =
          body.severity && VALID_SEVERITIES.has(body.severity) ? body.severity : 'medium';

        const trimmedMsg = body.message.trim();
        const finding: Finding = {
          id: `manual-${crypto.randomUUID().slice(0, 10)}`,
          runId,
          unitId: body.unitId,
          filePath: body.filePath.replace(/\\/g, '/'),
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
        await replyJson(200, resp);
        return;
      }

      // ── PATCH /api/runs/:runId/findings/batch ──────────────────────────
      // MUST be checked BEFORE /api/runs/:runId/findings/:findingId
      const batchFindingsMatch = pathname.match(/^\/api\/runs\/([^/]+)\/findings\/batch$/);
      if (method === 'PATCH' && batchFindingsMatch) {
        const runId = decodeURIComponent(batchFindingsMatch[1]);
        const body = await readJsonBody<Partial<BatchFindingUpdateRequest>>(req);
        if (!Array.isArray(body.updates)) {
          await replyError(400, 'updates array is required');
          return;
        }

        // Snapshot prior decisions so we can clean up suppressions when reverting away from false-positive
        const prevDecisions = new Map<string, FindingDecision | null>();
        for (const item of body.updates) {
          if (item?.findingId) {
            prevDecisions.set(item.findingId, db.getFindingDecision(runId, item.findingId));
          }
        }

        const result = db.batchUpdateFindingDecisions(runId, body.updates);
        if (!result) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }

        // Batch auto-save / undo FalsePositiveSuppression in .review-rules/suppressions.json
        const repoPath = db.getRunRepoPath(runId);
        if (repoPath) {
          const updatedById = new Map(result.updated.map((f) => [f.id, f]));
          const supInputs: SuppressionInput[] = [];
          for (const item of body.updates) {
            if (!item?.findingId) continue;
            const updatedFinding = updatedById.get(item.findingId);
            if (!updatedFinding) continue;

            if (item.decision === 'false-positive') {
              supInputs.push(
                buildSuppressionInputForFinding(
                  updatedFinding,
                  item.suppressionScope,
                  item.falsePositiveReason
                )
              );
            } else if (
              item.decision !== undefined &&
              prevDecisions.get(item.findingId) === 'false-positive'
            ) {
              removeMatchingSuppression(
                repoPath,
                updatedFinding.ruleId,
                updatedFinding.filePath,
                updatedFinding.duplicateMatch?.newSymbol ?? updatedFinding.codeSnippet
              );
            }
          }
          if (supInputs.length > 0) {
            saveSuppressionsBatch(repoPath, supInputs);
          }
        }

        await replyJson(200, result);
        return;
      }

      // ── POST /api/runs/:runId/findings/:findingId/apply-fix ────────────
      const applyFixMatch = pathname.match(/^\/api\/runs\/([^/]+)\/findings\/([^/]+)\/apply-fix$/);
      if (method === 'POST' && applyFixMatch) {
        const runId = decodeURIComponent(applyFixMatch[1]);
        const findingId = decodeURIComponent(applyFixMatch[2]);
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

        let body: Partial<ApplyLocalFixRequest>;
        try {
          body = await readJsonBody<Partial<ApplyLocalFixRequest>>(req);
        } catch (err) {
          await replyError(400, err instanceof Error ? err.message : String(err));
          return;
        }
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
          const updatedFinding = db.updateFindingDecision(runId, findingId, {
            decision: 'accepted'
          });
          if (updatedFinding) {
            responseFinding = updatedFinding;
            responseSummary = db.getRunStatusAndSummary(runId)?.summary ?? run.summary;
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
        const runId = decodeURIComponent(findingItemMatch[1]);
        const findingId = decodeURIComponent(findingItemMatch[2]);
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
        const runId = decodeURIComponent(findingItemMatch[1]);
        const findingId = decodeURIComponent(findingItemMatch[2]);
        const body = await readJsonBody<{
          decision?: FindingDecision;
          editedMessage?: string;
          falsePositiveReason?: string;
          suppressionScope?: SuppressionScope;
        }>(req);

        const prevDecision = db.getFindingDecision(runId, findingId);

        const updated = db.updateFindingDecision(runId, findingId, {
          decision: body.decision,
          editedMessage: body.editedMessage
        });

        if (!updated) {
          await replyError(404, `Finding ${findingId} in run ${runId} not found`);
          return;
        }

        // Auto-learn scoped false positive suppression or clean up on Undo
        const repoPath = db.getRunRepoPath(runId);
        if (repoPath) {
          if (body.decision === 'false-positive') {
            saveSuppression(
              repoPath,
              buildSuppressionInputForFinding(
                updated,
                body.suppressionScope,
                body.falsePositiveReason
              )
            );
          } else if (
            body.decision !== undefined &&
            prevDecision === 'false-positive'
          ) {
            removeMatchingSuppression(
              repoPath,
              updated.ruleId,
              updated.filePath,
              updated.duplicateMatch?.newSymbol ?? updated.codeSnippet
            );
          }
        }

        await replyJson(200, updated);
        return;
      }

      // ── POST /api/runs/:runId/publish-github ───────────────────────────
      const publishMatch = pathname.match(/^\/api\/runs\/([^/]+)\/publish-github$/);
      if (method === 'POST' && publishMatch) {
        const runId = decodeURIComponent(publishMatch[1]);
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

        const targetFindings =
          body.findingIds && body.findingIds.length > 0
            ? run.findings.filter((f) => body.findingIds!.includes(f.id))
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

        const publishResult = await publishGitHubReview(
          run.repoPath,
          run.pr.number,
          {
            mode: body.mode ?? 'pending-draft',
            summaryBody
          },
          targetFindings,
          run.githubComments
        );

        await replyJson(200, publishResult);
        return;
      }

      // ── POST /api/runs/:runId/fix-prompt ───────────────────────────────
      const fixPromptMatch = pathname.match(/^\/api\/runs\/([^/]+)\/fix-prompt$/);
      if (method === 'POST' && fixPromptMatch) {
        const runId = decodeURIComponent(fixPromptMatch[1]);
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
        const runId = decodeURIComponent(archGraphMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        if (run.architectureGraph && url.searchParams.get('refresh') !== '1') {
          await replyJson(200, run.architectureGraph);
          return;
        }
        const graph = buildArchitectureGraph(run);
        run.architectureGraph = graph;
        db.saveRun(run);
        await replyJson(200, graph);
        return;
      }

      // ── GET /api/runs/:runId/archify/export-html ───────────────────────
      // MUST be checked BEFORE /api/runs/:runId/archify
      const archifyExportMatch = pathname.match(/^\/api\/runs\/([^/]+)\/archify\/export-html$/);
      if (method === 'GET' && archifyExportMatch) {
        const runId = decodeURIComponent(archifyExportMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const bundle = buildArchifyBundle(run);
        const exported = exportArchifyStandaloneHtml(bundle);
        await replyJson(200, exported);
        return;
      }

      // ── GET /api/runs/:runId/archify ───────────────────────────────────
      const archifyMatch = pathname.match(/^\/api\/runs\/([^/]+)\/archify$/);
      if (method === 'GET' && archifyMatch) {
        const runId = decodeURIComponent(archifyMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        const bundle = buildArchifyBundle(run);
        await replyJson(200, bundle);
        return;
      }

      // ── POST /api/runs/:runId/test-plan ────────────────────────────────
      const testPlanMatch = pathname.match(/^\/api\/runs\/([^/]+)\/test-plan$/);
      if (method === 'POST' && testPlanMatch) {
        const runId = decodeURIComponent(testPlanMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        let body: { baseUrl?: string };
        try {
          body = await readJsonBody<{ baseUrl?: string }>(req);
        } catch (err) {
          await replyError(400, err instanceof Error ? err.message : String(err));
          return;
        }
        const plan = generatePrTestPlan(run, { baseUrl: body?.baseUrl });
        await replyJson(200, plan);
        return;
      }

      // ── POST /api/runs/:runId/verify-runtime ───────────────────────────
      const verifyRuntimeMatch = pathname.match(/^\/api\/runs\/([^/]+)\/verify-runtime$/);
      if (method === 'POST' && verifyRuntimeMatch) {
        const runId = decodeURIComponent(verifyRuntimeMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        let body: RunPrVerificationRequest;
        try {
          body = await readJsonBody<RunPrVerificationRequest>(req);
        } catch (err) {
          await replyError(400, err instanceof Error ? err.message : String(err));
          return;
        }
        const plan = generatePrTestPlan(run, { baseUrl: body?.baseUrl });
        const result = await runPrRuntimeVerification(run, plan, body);
        await replyJson(200, result);
        return;
      }

      // ── POST /api/runs/:runId/self-healing/apply ───────────────────────
      // MUST be checked BEFORE /api/runs/:runId/self-healing
      const selfHealApplyMatch = pathname.match(/^\/api\/runs\/([^/]+)\/self-healing\/apply$/);
      if (method === 'POST' && selfHealApplyMatch) {
        const runId = decodeURIComponent(selfHealApplyMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        let body: Partial<ApplySelfHealingRequest>;
        try {
          body = await readJsonBody<Partial<ApplySelfHealingRequest>>(req);
        } catch (err) {
          await replyError(400, err instanceof Error ? err.message : String(err));
          return;
        }
        if (!body?.proposal) {
          await replyError(400, 'proposal is required');
          return;
        }
        try {
          const patch = await applySelfHealingProposal(run.repoPath, body.proposal);
          const resp: ApplySelfHealingResponse = {
            patch,
            proposalId: body.proposal.id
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
        const runId = decodeURIComponent(selfHealMatch[1]);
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
        const runId = decodeURIComponent(visualDiffMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          await replyError(404, `Run ${runId} not found`);
          return;
        }
        let body: VisualRegressionRequest;
        try {
          body = await readJsonBody<VisualRegressionRequest>(req);
        } catch (err) {
          await replyError(400, err instanceof Error ? err.message : String(err));
          return;
        }
        const report = await runVisualRegressionDiff(run, body);
        await replyJson(200, report);
        return;
      }

      // ── GET /api/runs/:runId & DELETE /api/runs/:runId ─────────────────
      const runDetailMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (runDetailMatch) {
        const runId = decodeURIComponent(runDetailMatch[1]);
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
          if (pipeline.isRunning(runId)) {
            pipeline.cancelRun(runId);
          }
          const deleted = db.deleteRun(runId);
          await replyJson(200, { deleted });
          return;
        }
      }

      await replyError(404, `Route not found: ${method} ${pathname}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        await replyError(500, msg);
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  serverWatchCleanups.set(server, activeWatchCleanups);
  server.on('close', () => {
    for (const cleanup of [...activeWatchCleanups]) {
      cleanup();
    }
  });

  return { server, pipeline };
}

export async function startServer(
  port: number = Number(process.env.PRISM_PORT || DEFAULT_ENGINE_PORT),
  db: PrismDatabase = getDb()
): Promise<PrismServerHandle> {
  const recoveredRuns = db.recoverOrphanRunningRuns();
  if (recoveredRuns > 0) {
    console.log(
      `[PrismReview Engine] Recovered ${recoveredRuns} stale running session(s) from previous shutdown.`
    );
  }
  const { server, pipeline } = createPrismServer(db);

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
    close: () =>
      new Promise<void>((resolve, reject) => {
        const cleanups = serverWatchCleanups.get(server);
        if (cleanups) {
          for (const cleanup of [...cleanups]) {
            cleanup();
          }
        }
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}

// Start server automatically when executed directly
const isDirectExecution = (() => {
  try {
    const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
    const current = path.resolve(fileURLToPath(import.meta.url));
    return entry === current;
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  startServer().catch((err) => {
    console.error('[PrismReview Engine] Failed to start server:', err);
    process.exitCode = 1;
  });
}
