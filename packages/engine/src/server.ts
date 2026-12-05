import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ENGINE_PORT,
  type CompileRuleRequest,
  type EnvironmentStatus,
  type FalsePositiveSuppression,
  type FindingDecision,
  type FixPromptOptions,
  type GitHubPublishRequest,
  type ReviewProvider,
  type ReviewRule,
  type StartReviewRequest
} from '@prism/shared';
import { generateFixPrompt } from './ai/fix-prompt.js';
import { compileNaturalLanguageRule } from './ai/rule-compiler.js';
import { scanRepoDNA } from './analyzer/index.js';
import { detectEnvironment, getRepoInfo, publishGitHubReview } from './git/index.js';
import { ReviewPipelineManager } from './pipeline.js';
import {
  deleteRule,
  deleteSuppression,
  loadEffectiveRules,
  loadSuppressions,
  saveRule,
  saveSuppression
} from './rules/loader.js';
import { getDb, type PrismDatabase } from './storage/db.js';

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

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  setCorsHeaders(res);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

function sendError(res: ServerResponse, statusCode: number, message: string): void {
  sendJson(res, statusCode, { error: message });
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

export function createPrismServer(db: PrismDatabase = getDb()): {
  server: http.Server;
  pipeline: ReviewPipelineManager;
} {
  const pipeline = new ReviewPipelineManager(db);
  let cachedEnv: { status: EnvironmentStatus; at: number } | null = null;

  const server = http.createServer(async (req, res) => {
    setCorsHeaders(res);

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
      // ── GET /api/health ────────────────────────────────────────────────
      if (method === 'GET' && pathname === '/api/health') {
        const refresh = url.searchParams.get('refresh') === '1';
        if (!refresh && cachedEnv && Date.now() - cachedEnv.at < 15_000) {
          sendJson(res, 200, cachedEnv.status);
          return;
        }
        const status = await detectEnvironment();
        cachedEnv = { status, at: Date.now() };
        sendJson(res, 200, status);
        return;
      }

      // ── GET /api/repo/info?repoPath=... ────────────────────────────────
      if (method === 'GET' && pathname === '/api/repo/info') {
        const repoPath = url.searchParams.get('repoPath');
        if (!repoPath) {
          sendError(res, 400, 'Query parameter repoPath is required');
          return;
        }
        const info = await getRepoInfo(repoPath);
        const hasDna = db.getRepoDNA(repoPath) !== null;
        sendJson(res, 200, { ...info, hasDna });
        return;
      }

      // ── GET /api/repo/dna?repoPath=... ─────────────────────────────────
      if (method === 'GET' && pathname === '/api/repo/dna') {
        const repoPath = url.searchParams.get('repoPath');
        if (!repoPath) {
          sendError(res, 400, 'Query parameter repoPath is required');
          return;
        }
        const dna = db.getRepoDNA(repoPath);
        sendJson(res, 200, dna);
        return;
      }

      // ── POST /api/repo/dna { repoPath, force? } ────────────────────────
      if (method === 'POST' && pathname === '/api/repo/dna') {
        const body = await readJsonBody<{ repoPath?: string; force?: boolean }>(req);
        if (!body.repoPath) {
          sendError(res, 400, 'repoPath is required');
          return;
        }
        if (!body.force) {
          const cached = db.getRepoDNA(body.repoPath);
          if (cached) {
            sendJson(res, 200, cached);
            return;
          }
        }
        const dna = await scanRepoDNA(body.repoPath);
        db.saveRepoDNA(dna);
        sendJson(res, 200, dna);
        return;
      }

      // ── GET /api/rules?repoPath=... ────────────────────────────────────
      if (method === 'GET' && pathname === '/api/rules') {
        const repoPath = url.searchParams.get('repoPath');
        if (!repoPath) {
          sendError(res, 400, 'Query parameter repoPath is required');
          return;
        }
        const rules = loadEffectiveRules(repoPath);
        const suppressions = loadSuppressions(repoPath);
        sendJson(res, 200, { rules, suppressions });
        return;
      }

      // ── POST /api/rules { repoPath, rule } ─────────────────────────────
      if (method === 'POST' && pathname === '/api/rules') {
        const body = await readJsonBody<{ repoPath?: string; rule?: ReviewRule }>(req);
        if (!body.repoPath || !body.rule) {
          sendError(res, 400, 'repoPath and rule are required');
          return;
        }
        const rules = saveRule(body.repoPath, body.rule);
        sendJson(res, 200, { rules });
        return;
      }

      // ── POST /api/rules/compile ────────────────────────────────────────
      if (method === 'POST' && pathname === '/api/rules/compile') {
        const body = await readJsonBody<CompileRuleRequest>(req);
        if (!body.naturalLanguage) {
          sendError(res, 400, 'naturalLanguage is required');
          return;
        }
        const compiled = await compileNaturalLanguageRule({
          repoPath: body.repoPath || process.cwd(),
          naturalLanguage: body.naturalLanguage,
          sampleCode: body.sampleCode,
          provider: body.provider ?? 'heuristic'
        });
        sendJson(res, 200, compiled);
        return;
      }

      // ── DELETE /api/rules/:ruleId?repoPath=... ─────────────────────────
      const deleteRuleMatch = pathname.match(/^\/api\/rules\/([^/]+)$/);
      if (method === 'DELETE' && deleteRuleMatch) {
        const ruleId = decodeURIComponent(deleteRuleMatch[1]);
        const repoPath = url.searchParams.get('repoPath');
        if (!repoPath) {
          sendError(res, 400, 'Query parameter repoPath is required');
          return;
        }
        const rules = deleteRule(repoPath, ruleId);
        sendJson(res, 200, { rules });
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
          sendError(res, 400, 'repoPath and suppression are required');
          return;
        }
        const suppressions = saveSuppression(body.repoPath, body.suppression);
        sendJson(res, 200, { suppressions });
        return;
      }

      // ── DELETE /api/suppressions/:id?repoPath=... ──────────────────────
      const deleteSupMatch = pathname.match(/^\/api\/suppressions\/([^/]+)$/);
      if (method === 'DELETE' && deleteSupMatch) {
        const supId = decodeURIComponent(deleteSupMatch[1]);
        const repoPath = url.searchParams.get('repoPath');
        if (!repoPath) {
          sendError(res, 400, 'Query parameter repoPath is required');
          return;
        }
        const suppressions = deleteSuppression(repoPath, supId);
        sendJson(res, 200, { suppressions });
        return;
      }

      // ── GET /api/runs ──────────────────────────────────────────────────
      if (method === 'GET' && pathname === '/api/runs') {
        const repoPath = url.searchParams.get('repoPath') || undefined;
        const runs = db.listRuns(repoPath);
        sendJson(res, 200, runs);
        return;
      }

      // ── POST /api/runs/start ───────────────────────────────────────────
      if (method === 'POST' && pathname === '/api/runs/start') {
        const body = await readJsonBody<StartReviewRequest>(req);
        if (!body.repoPath && !body.resumeRunId) {
          sendError(res, 400, 'repoPath (or resumeRunId) is required');
          return;
        }
        const effectiveRepoPath =
          body.repoPath || (body.resumeRunId ? db.getRun(body.resumeRunId)?.repoPath : undefined);
        if (!effectiveRepoPath) {
          sendError(res, 404, `Run ${body.resumeRunId} not found`);
          return;
        }
        const result = await pipeline.startReview({
          ...body,
          repoPath: effectiveRepoPath,
          provider: body.provider ?? 'ast-only'
        });
        sendJson(res, 200, result);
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
          sendError(res, 503, err instanceof Error ? err.message : String(err));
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
        sendJson(res, 200, { runId, repoPath: demo.repoPath });
        return;
      }

      // ── GET /api/runs/:runId/stream (SSE) ──────────────────────────────
      const streamMatch = pathname.match(/^\/api\/runs\/([^/]+)\/stream$/);
      if (method === 'GET' && streamMatch) {
        const runId = decodeURIComponent(streamMatch[1]);
        const existingRun = db.getRun(runId);
        if (!existingRun) {
          sendError(res, 404, `Run ${runId} not found`);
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

        // If already terminal, immediately emit run-updated and close cleanly
        if (existingRun.status !== 'running') {
          sendEvent('run-updated', existingRun);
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
            sendEvent('run-updated', updatedRun);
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
        const ok = pipeline.cancelRun(runId);
        sendJson(res, 200, { ok });
        return;
      }

      // ── PATCH /api/runs/:runId/findings/:findingId ─────────────────────
      const findingMatch = pathname.match(/^\/api\/runs\/([^/]+)\/findings\/([^/]+)$/);
      if (method === 'PATCH' && findingMatch) {
        const runId = decodeURIComponent(findingMatch[1]);
        const findingId = decodeURIComponent(findingMatch[2]);
        const body = await readJsonBody<{
          decision?: FindingDecision;
          editedMessage?: string;
          falsePositiveReason?: string;
        }>(req);

        const updated = db.updateFindingDecision(runId, findingId, {
          decision: body.decision,
          editedMessage: body.editedMessage
        });

        if (!updated) {
          sendError(res, 404, `Finding ${findingId} in run ${runId} not found`);
          return;
        }

        // Auto-learn false positive suppression into .review-rules/suppressions.json
        if (body.decision === 'false-positive') {
          const run = db.getRun(runId);
          if (run) {
            saveSuppression(run.repoPath, {
              ruleId: updated.ruleId,
              filePattern: updated.filePath,
              symbolOrSnippet:
                updated.duplicateMatch?.newSymbol ??
                updated.codeSnippet?.trim().slice(0, 80) ??
                undefined,
              reason: body.falsePositiveReason?.trim() || 'Marked as false positive during review'
            });
          }
        }

        sendJson(res, 200, updated);
        return;
      }

      // ── POST /api/runs/:runId/publish-github ───────────────────────────
      const publishMatch = pathname.match(/^\/api\/runs\/([^/]+)\/publish-github$/);
      if (method === 'POST' && publishMatch) {
        const runId = decodeURIComponent(publishMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          sendError(res, 404, `Run ${runId} not found`);
          return;
        }

        const body = await readJsonBody<Partial<GitHubPublishRequest>>(req);
        if (!run.pr.number) {
          sendJson(res, 200, {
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
            : run.findings.filter((f) => f.decision === 'accepted');

        const summaryBody =
          body.summaryBody?.trim() ||
          [
            `## PrismReview Summary — Health Score: ${run.summary.healthScore}/100`,
            '',
            `- **Logical Angular Units:** ${run.summary.logicalUnits} (${run.summary.highRiskUnits} high-risk)`,
            `- **Published Comments:** ${targetFindings.length}`,
            `- **Duplicates:** ${run.summary.countsByCategory.duplicate} | **Structure:** ${run.summary.countsByCategory.structure} | **Consistency:** ${run.summary.countsByCategory.consistency} | **AST:** ${run.summary.countsByCategory.ast} | **AI/Security:** ${run.summary.countsByCategory['ai-logic'] + run.summary.countsByCategory.security}`
          ].join('\n');

        const comments = targetFindings.map((f) => {
          const text = f.editedMessage?.trim() || f.message;
          const suggestionBlock = f.suggestion ? `\n\n**Suggestion:**\n${f.suggestion}` : '';
          return {
            path: f.filePath,
            line: f.line,
            side: f.side,
            body: `**[${f.severity.toUpperCase()}] ${f.title}** (\`${f.ruleId}\`)\n\n${text}${suggestionBlock}`
          };
        });

        const publishResult = await publishGitHubReview(run.repoPath, run.pr.number, {
          mode: body.mode ?? 'pending-draft',
          summaryBody,
          comments
        });

        sendJson(res, 200, publishResult);
        return;
      }

      // ── POST /api/runs/:runId/fix-prompt ───────────────────────────────
      const fixPromptMatch = pathname.match(/^\/api\/runs\/([^/]+)\/fix-prompt$/);
      if (method === 'POST' && fixPromptMatch) {
        const runId = decodeURIComponent(fixPromptMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          sendError(res, 404, `Run ${runId} not found`);
          return;
        }
        const body = await readJsonBody<Partial<FixPromptOptions>>(req);
        const result = generateFixPrompt(run, {
          runId,
          findingIds: body.findingIds,
          language: body.language ?? 'vi',
          includeRepoBlueprint: body.includeRepoBlueprint ?? true
        });
        sendJson(res, 200, result);
        return;
      }

      // ── GET /api/runs/:runId ───────────────────────────────────────────
      const runDetailMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (method === 'GET' && runDetailMatch) {
        const runId = decodeURIComponent(runDetailMatch[1]);
        const run = db.getRun(runId);
        if (!run) {
          sendError(res, 404, `Run ${runId} not found`);
          return;
        }
        sendJson(res, 200, run);
        return;
      }

      sendError(res, 404, `Route not found: ${method} ${pathname}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        sendError(res, 500, msg);
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return { server, pipeline };
}

export async function startServer(
  port: number = Number(process.env.PRISM_PORT || DEFAULT_ENGINE_PORT),
  db: PrismDatabase = getDb()
): Promise<PrismServerHandle> {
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
