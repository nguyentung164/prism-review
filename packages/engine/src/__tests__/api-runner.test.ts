import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ReviewRun } from '@prism/shared';
import { parseUnifiedDiff } from '../git/diff-parser.js';
import { groupIntoAngularUnits } from '../analyzer/triplet-grouper.js';
import {
  discoverApiEndpoints,
  isAllowedApiBaseUrl,
  materializeEndpointPath,
  runBackendApiVerification,
} from '../testing/api-runner.js';

function makeAddedFileDiff(filePath: string, code: string): string {
  const lines = code.split('\n');
  return [
    `diff --git a/${filePath} b/${filePath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${filePath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join('\n');
}

function buildReviewRunFromDiff(rawDiff: string, overrides: Partial<ReviewRun> = {}): ReviewRun {
  const now = new Date().toISOString();
  const id = overrides.id ?? 'run-api-runner-test';
  const files = rawDiff.trim() ? parseUnifiedDiff(rawDiff) : [];
  const { units, clusters } = groupIntoAngularUnits(files);

  return {
    id,
    repoPath: overrides.repoPath ?? '/tmp/mock-prism-api-repo',
    repoName: overrides.repoName ?? 'mock-prism-api-repo',
    pr: overrides.pr ?? {
      id: `pr-${id}`,
      source: 'local-branch',
      title: 'Orders & Admin Backend API Changes',
      author: 'dev',
      baseRef: 'main',
      headRef: 'feat/orders-api',
      additions: files.reduce((s, f) => s + f.additions, 0),
      deletions: files.reduce((s, f) => s + f.deletions, 0),
      changedFiles: files.length,
      updatedAt: now,
    },
    provider: overrides.provider ?? 'ast-only',
    status: overrides.status ?? 'completed',
    startedAt: now,
    completedAt: now,
    summary: overrides.summary ?? {
      totalFiles: files.length,
      noiseFilesCollapsed: 0,
      logicalUnits: units.length,
      highRiskUnits: 0,
      totalAdditions: files.reduce((s, f) => s + f.additions, 0),
      totalDeletions: files.reduce((s, f) => s + f.deletions, 0),
      healthScore: 85,
      countsByCategory: {
        duplicate: 0,
        structure: 0,
        consistency: 0,
        ast: 0,
        'ai-logic': 0,
        security: 0,
      },
      countsBySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
      countsByDecision: { pending: 0, accepted: 0, dismissed: 0, 'false-positive': 0 },
    },
    units: overrides.units ?? units,
    clusters: overrides.clusters ?? clusters,
    findings: overrides.findings ?? [],
    consistencyMetrics: overrides.consistencyMetrics ?? [],
    duplicates: overrides.duplicates ?? [],
    checkpoints: overrides.checkpoints ?? [],
    ...overrides,
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

describe('Backend API Functional & Security Runner (api-runner)', () => {
  const VALID_BEARER = 'prism-test-bearer-token-1234567890';
  const VALID_COOKIE = 'session_id=prism-valid-cookie-98765';

  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const authHeader = req.headers.authorization ?? '';
      const cookieHeader = req.headers.cookie ?? '';
      const hasBearer = authHeader === `Bearer ${VALID_BEARER}`;
      const hasCookie = cookieHeader.includes(VALID_COOKIE);

      const sendJson = (status: number, body: unknown): void => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      };

      // 1. GET /api/orders -> 200 JSON { id, total } when Bearer present, 401 without
      if (method === 'GET' && pathname === '/api/orders') {
        if (!hasBearer) {
          sendJson(401, { error: 'Unauthorized' });
          return;
        }
        sendJson(200, { id: 'ord-101', total: 249.5 });
        return;
      }

      // 2. GET /api/admin/secrets -> BUGGY: returns 200 WITHOUT auth!
      if (method === 'GET' && pathname === '/api/admin/secrets') {
        sendJson(200, { apiKey: 'sk-live-leaked-secret', environment: 'prod' });
        return;
      }

      // 3. POST /api/orders -> checks auth (401 without), BUGGY: crashes with 500 on empty `{}` payload!
      if (method === 'POST' && pathname === '/api/orders') {
        if (!hasBearer) {
          sendJson(401, { error: 'Unauthorized' });
          return;
        }
        const raw = await readBody(req);
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        if (!parsed.items) {
          sendJson(500, {
            error: 'Internal Server Error',
            message: "TypeError: Cannot read properties of undefined (reading 'length')",
          });
          return;
        }
        sendJson(201, { id: 'ord-102', total: 10 });
        return;
      }

      // 4. GET /api/orders/summary -> schema drift (missing `currency`) + huge body for preview truncation
      if (method === 'GET' && pathname === '/api/orders/summary') {
        if (!hasBearer) {
          sendJson(401, { error: 'Unauthorized' });
          return;
        }
        sendJson(200, {
          id: 'sum-1',
          total: 500,
          notes: 'A'.repeat(400),
        });
        return;
      }

      // 5. GET /api/catalog/broken-json -> declares application/json but sends corrupt body
      if (method === 'GET' && pathname === '/api/catalog/broken-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"id": 1, broken');
        return;
      }

      // 6. GET /api/products/1 -> 404 (no seed data for materialized :id)
      if (method === 'GET' && pathname === '/api/products/1') {
        sendJson(404, { error: 'Product 1 not found' });
        return;
      }

      // 7. GET /api/articles/test-item -> 500 crash on materialized :slug
      if (method === 'GET' && pathname === '/api/articles/test-item') {
        sendJson(500, { error: 'Database query failed for slug test-item' });
        return;
      }

      // 8. POST /api/payments -> properly protected (cookie or bearer) & validates empty payload with 422
      if (method === 'POST' && pathname === '/api/payments') {
        if (!hasBearer && !hasCookie) {
          sendJson(401, { error: 'Authentication required' });
          return;
        }
        const raw = await readBody(req);
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        if (!parsed.amount) {
          sendJson(422, { error: 'Validation failed', fields: ['amount'] });
          return;
        }
        sendJson(201, { paymentId: 'pay-1' });
        return;
      }

      // 9. GET /api/profile -> cookie-authenticated happy path
      if (method === 'GET' && pathname === '/api/profile') {
        if (!hasCookie) {
          sendJson(401, { error: 'Cookie session required' });
          return;
        }
        sendJson(200, { id: 'usr-1', email: 'qa@prism.local' });
        return;
      }

      // 10. DELETE /api/orders/1 -> requires auth (401 without); should NEVER be called with auth
      if (method === 'DELETE' && pathname === '/api/orders/1') {
        if (!hasBearer) {
          sendJson(401, { error: 'Unauthorized' });
          return;
        }
        sendJson(200, { deleted: true });
        return;
      }

      // 11. GET /api/redirect-out -> tries 302 redirect to public host (must NOT be followed)
      if (method === 'GET' && pathname === '/api/redirect-out') {
        res.writeHead(302, { Location: 'https://example.com/ssrf-target' });
        res.end();
        return;
      }

      sendJson(404, { error: `No handler for ${method} ${pathname}` });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('verifies happy-path, missing-auth security bug, bad-payload 500 crash, and compressed agentFeedbackPrompt', async () => {
    const rawDiff = [
      makeAddedFileDiff(
        'apps/api/src/orders.router.ts',
        [
          `import express from 'express';`,
          `const router = express.Router();`,
          `router.get('/api/orders', requireAuth, (req, res) => {`,
          `  res.json({ id: 'ord-101', total: 249.5 });`,
          `});`,
          `router.post('/api/orders', requireAuth, (req, res) => {`,
          `  res.status(201).json({ id: 'ord-102', total: req.body.items.length });`,
          `});`,
          `export default router;`,
        ].join('\n'),
      ),
      makeAddedFileDiff(
        'apps/api/src/admin.controller.ts',
        [
          `import { Controller, Get } from '@nestjs/common';`,
          `@Controller('api/admin')`,
          `export class AdminController {`,
          `  @Get('secrets')`,
          `  getSecrets() {`,
          `    return { apiKey: 'sk-live-leaked-secret', environment: 'prod' };`,
          `  }`,
          `}`,
        ].join('\n'),
      ),
    ].join('\n');

    const run = buildReviewRunFromDiff(rawDiff);
    const report = await runBackendApiVerification(run, {
      apiBaseUrl: baseUrl,
      bearerToken: VALID_BEARER,
    });

    expect(report.runId).toBe(run.id);
    expect(report.apiBaseUrl).toBe(baseUrl);
    expect(report.status).toBe('failed');
    expect(report.totals.total).toBe(report.results.length);
    expect(report.totals.passed + report.totals.failed + report.totals.skipped).toBe(
      report.totals.total,
    );

    // 1. GET /api/orders -> happy-path PASS, schema-contract PASS, missing-auth PASS
    const ordersHappy = report.results.find(
      (r) => r.method === 'GET' && r.endpoint === '/api/orders' && r.kind === 'happy-path',
    );
    expect(ordersHappy).toBeDefined();
    expect(ordersHappy?.status).toBe('passed');
    expect(ordersHappy?.actualStatus).toBe(200);
    expect(ordersHappy?.probableFilePath).toBe('apps/api/src/orders.router.ts');

    const ordersSchema = report.results.find(
      (r) => r.method === 'GET' && r.endpoint === '/api/orders' && r.kind === 'schema-contract',
    );
    expect(ordersSchema).toBeDefined();
    expect(ordersSchema?.status).toBe('passed');
    expect(ordersSchema?.schemaViolations).toEqual([]);

    const ordersMissingAuth = report.results.find(
      (r) => r.method === 'GET' && r.endpoint === '/api/orders' && r.kind === 'missing-auth',
    );
    expect(ordersMissingAuth).toBeDefined();
    expect(ordersMissingAuth?.status).toBe('passed');
    expect(ordersMissingAuth?.actualStatus).toBe(401);

    // 2. GET /api/admin/secrets -> missing-auth FAILS (returns 200 without auth!)
    const adminMissingAuth = report.results.find(
      (r) => r.method === 'GET' && r.endpoint === '/api/admin/secrets' && r.kind === 'missing-auth',
    );
    expect(adminMissingAuth).toBeDefined();
    expect(adminMissingAuth?.status).toBe('failed');
    expect(adminMissingAuth?.actualStatus).toBe(200);
    expect(adminMissingAuth?.expectedStatus).toEqual([401, 403]);
    expect(adminMissingAuth?.error).toMatch(/SECURITY VULNERABILITY/i);
    expect(adminMissingAuth?.probableFilePath).toBe('apps/api/src/admin.controller.ts');

    // 3. POST /api/orders -> missing-auth PASSES (401), bad-payload FAILS (500 crash!)
    const postOrdersAuth = report.results.find(
      (r) => r.method === 'POST' && r.endpoint === '/api/orders' && r.kind === 'missing-auth',
    );
    expect(postOrdersAuth).toBeDefined();
    expect(postOrdersAuth?.status).toBe('passed');
    expect(postOrdersAuth?.actualStatus).toBe(401);

    const postOrdersBadPayload = report.results.find(
      (r) => r.method === 'POST' && r.endpoint === '/api/orders' && r.kind === 'bad-payload',
    );
    expect(postOrdersBadPayload).toBeDefined();
    expect(postOrdersBadPayload?.status).toBe('failed');
    expect(postOrdersBadPayload?.actualStatus).toBe(500);
    expect(postOrdersBadPayload?.expectedStatus).toEqual([400, 422, 401, 403]);
    expect(postOrdersBadPayload?.error).toMatch(/500|crash/i);
    expect(postOrdersBadPayload?.probableFilePath).toBe('apps/api/src/orders.router.ts');

    // 4. Compressed agentFeedbackPrompt lists ONLY failed test cases with full metadata
    expect(report.agentFeedbackPrompt).toContain('GET /api/admin/secrets');
    expect(report.agentFeedbackPrompt).toContain('missing-auth');
    expect(report.agentFeedbackPrompt).toContain('SECURITY VULNERABILITY');
    expect(report.agentFeedbackPrompt).toContain('apps/api/src/admin.controller.ts');
    expect(report.agentFeedbackPrompt).toContain('POST /api/orders');
    expect(report.agentFeedbackPrompt).toContain('bad-payload');
    expect(report.agentFeedbackPrompt).toContain('apps/api/src/orders.router.ts');
    // Passing test cases must NOT be included as failure entries in the prompt
    expect(report.agentFeedbackPrompt).not.toContain('GET /api/orders');
    expect(report.agentFeedbackPrompt).not.toContain('[happy-path]');
  });

  it('catches schema-contract DTO violations, invalid JSON bodies, and truncates responsePreview to <= 240 chars', async () => {
    const rawDiff = [
      makeAddedFileDiff(
        'apps/web/src/app/orders/order.service.ts',
        [
          `import { Injectable } from '@angular/core';`,
          `import { HttpClient } from '@angular/common/http';`,
          `export interface OrderSummaryDto {`,
          `  id: string;`,
          `  total: number;`,
          `  currency: string;`,
          `}`,
          `@Injectable({ providedIn: 'root' })`,
          `export class OrderService {`,
          `  constructor(private http: HttpClient) {}`,
          `  getSummary() {`,
          `    return this.http.get<OrderSummaryDto>('/api/orders/summary');`,
          `  }`,
          `  getBrokenCatalog() {`,
          `    return this.http.get('/api/catalog/broken-json');`,
          `  }`,
          `}`,
        ].join('\n'),
      ),
    ].join('\n');

    const run = buildReviewRunFromDiff(rawDiff);
    const report = await runBackendApiVerification(run, {
      apiBaseUrl: baseUrl,
      bearerToken: VALID_BEARER,
    });

    const summarySchema = report.results.find(
      (r) =>
        r.method === 'GET' &&
        r.endpoint === '/api/orders/summary' &&
        r.kind === 'schema-contract',
    );
    expect(summarySchema).toBeDefined();
    expect(summarySchema?.status).toBe('failed');
    expect(summarySchema?.schemaViolations.some((v) => v.includes('currency'))).toBe(true);
    expect((summarySchema?.responsePreview ?? '').length).toBeLessThanOrEqual(240);
    expect((summarySchema?.responsePreview ?? '').length).toBeGreaterThan(200);

    const brokenJsonHappy = report.results.find(
      (r) =>
        r.method === 'GET' &&
        r.endpoint === '/api/catalog/broken-json' &&
        r.kind === 'happy-path',
    );
    expect(brokenJsonHappy).toBeDefined();
    expect(brokenJsonHappy?.status).toBe('failed');
    expect(brokenJsonHappy?.schemaViolations.length).toBeGreaterThan(0);

    expect(report.agentFeedbackPrompt).toContain('schema-contract');
    expect(report.agentFeedbackPrompt).toContain('currency');
  });

  it('materializes dynamic path params (:id -> 1, :slug -> test-item), allows 404 on GET :id, and fails 500 hard', async () => {
    expect(materializeEndpointPath('/api/products/:id')).toEqual({
      materializedPath: '/api/products/1',
      hasDynamicParams: true,
    });
    expect(materializeEndpointPath('/api/articles/:slug')).toEqual({
      materializedPath: '/api/articles/test-item',
      hasDynamicParams: true,
    });
    expect(materializeEndpointPath('/api/users/{userId}/items/${itemSlug}')).toEqual({
      materializedPath: '/api/users/1/items/test-item',
      hasDynamicParams: true,
    });

    const rawDiff = makeAddedFileDiff(
      'apps/api/src/catalog.routes.ts',
      [
        `export function registerRoutes(fastify: any) {`,
        `  fastify.get('/api/products/:id', async () => ({ id: '1' }));`,
        `  fastify.get('/api/articles/:slug', async () => ({ slug: 'test-item' }));`,
        `}`,
      ].join('\n'),
    );

    const run = buildReviewRunFromDiff(rawDiff);
    const report = await runBackendApiVerification(run, {
      apiBaseUrl: baseUrl,
    });

    const productGet = report.results.find(
      (r) => r.endpoint === '/api/products/1' && r.kind === 'happy-path',
    );
    expect(productGet).toBeDefined();
    expect(productGet?.actualStatus).toBe(404);
    expect(productGet?.status).toBe('passed');

    const articleGet = report.results.find(
      (r) => r.endpoint === '/api/articles/test-item' && r.kind === 'happy-path',
    );
    expect(articleGet).toBeDefined();
    expect(articleGet?.actualStatus).toBe(500);
    expect(articleGet?.status).toBe('failed');
  });

  it('supports Cookie auth and passes all checks when routes enforce auth and validate payloads cleanly', async () => {
    const rawDiff = makeAddedFileDiff(
      'apps/api/src/payments.router.ts',
      [
        `import express from 'express';`,
        `const router = express.Router();`,
        `router.get('/api/profile', requireSession, (_req, res) => {`,
        `  res.json({ id: 'usr-1', email: 'qa@prism.local' });`,
        `});`,
        `router.post('/api/payments', requireSession, (_req, res) => {`,
        `  res.status(201).json({ paymentId: 'pay-1' });`,
        `});`,
      ].join('\n'),
    );

    const run = buildReviewRunFromDiff(rawDiff);
    const report = await runBackendApiVerification(run, {
      apiBaseUrl: baseUrl,
      cookieHeader: VALID_COOKIE,
    });

    expect(report.status).toBe('passed');
    expect(report.totals.failed).toBe(0);
    expect(report.totals.passed).toBeGreaterThanOrEqual(4);
    expect(report.agentFeedbackPrompt).toContain('Passed');
  });

  it('dedupes discovered endpoints by (method, normalizedPath), respects maxEndpoints, and skips when none found', async () => {
    const rawDiff = makeAddedFileDiff(
      'apps/api/src/many.routes.ts',
      [
        `router.get('/api/items/:id', handler);`,
        `router.get('/api/items/:itemId', handler);`, // duplicate of GET /items/:param
        `router.get('/api/a', handler);`,
        `router.get('/api/b', handler);`,
        `router.get('/api/c', handler);`,
        `router.get('/api/d', handler);`,
      ].join('\n'),
    );

    const run = buildReviewRunFromDiff(rawDiff);
    const allDiscovered = discoverApiEndpoints(run, 20);
    expect(allDiscovered.length).toBe(5); // 6 lines, 1 duplicate collapsed

    const capped = discoverApiEndpoints(run, 3);
    expect(capped.length).toBe(3);

    const emptyRun = buildReviewRunFromDiff(
      makeAddedFileDiff('README.md', '# Documentation update\nNo routes here.'),
    );
    const skippedReport = await runBackendApiVerification(emptyRun, {
      apiBaseUrl: baseUrl,
    });
    expect(skippedReport.status).toBe('skipped');
    expect(skippedReport.totals).toEqual({ total: 0, passed: 0, failed: 0, skipped: 0 });
    expect(skippedReport.results).toEqual([]);
  });

  it('rejects non-local public URLs, metadata IPs, and non-http protocols safely (SSRF guard)', async () => {
    const run = buildReviewRunFromDiff(
      makeAddedFileDiff('apps/api/src/orders.ts', `router.get('/api/orders', handler);`),
    );

    const blockedUrls = [
      'https://example.com',
      'https://api.github.com',
      'http://8.8.8.8:8080',
      'http://169.254.169.254/latest/meta-data',
      'http://172.15.0.1:3000',
      'http://172.32.0.1:3000',
      'http://100.63.255.254:3000',
      'http://100.128.0.1:3000',
      'http://192.169.1.1:3000',
      'http://0.0.0.0:3000',
      'http://localhost@evil.com',
      'http://127.0.0.1.evil.com',
      'http://user:pass@127.0.0.1:3000',
      'file:///etc/passwd',
      'ftp://127.0.0.1:21',
      'not-a-valid-url',
      '',
    ];

    for (const badUrl of blockedUrls) {
      expect(isAllowedApiBaseUrl(badUrl)).toBe(false);
      await expect(
        runBackendApiVerification(run, { apiBaseUrl: badUrl }),
      ).rejects.toThrow(/Blocked apiBaseUrl|Invalid apiBaseUrl|apiBaseUrl is required/);
    }

    const allowedUrls = [
      'http://localhost:3000',
      'https://localhost:8443',
      'http://127.0.0.1:4000',
      'http://[::1]:4000',
      'http://192.168.1.42:8080',
      'http://10.0.0.12:3000',
      'http://172.16.0.5:3000',
      'http://172.31.255.254:3000',
      'http://100.64.0.1:3000',
      'http://100.100.100.100:3000',
      'http://100.127.255.254:3000',
    ];

    for (const okUrl of allowedUrls) {
      expect(isAllowedApiBaseUrl(okUrl)).toBe(true);
    }
  });

  it('consumes precomputed run.fullstackReport.bridges, keeps DELETE non-destructive, and does not follow 302 redirects', async () => {
    const run = buildReviewRunFromDiff('', {
      fullstackReport: {
        detectedStacks: ['angular', 'nestjs'],
        isMonorepo: true,
        stackFileCounts: { angular: 1, nestjs: 1 },
        endpoints: [
          {
            id: 'ep-del-1',
            method: 'DELETE',
            normalizedPath: '/orders/:param',
            rawPath: '/api/orders/:id',
            framework: 'nestjs',
            controllerName: 'OrdersController',
            handlerName: 'remove',
            filePath: 'apps/api/src/orders.controller.ts',
            line: 42,
            requestFields: [],
            responseFields: [],
            hasAuthGuard: true,
          },
          {
            id: 'ep-redir-1',
            method: 'GET',
            normalizedPath: '/redirect-out',
            rawPath: '/api/redirect-out',
            framework: 'express',
            controllerName: 'router',
            handlerName: 'GET /api/redirect-out',
            filePath: 'apps/api/src/redirect.router.ts',
            line: 5,
            requestFields: [],
            responseFields: [],
            hasAuthGuard: false,
          },
        ],
        frontendCalls: [
          {
            id: 'call-1',
            method: 'GET',
            normalizedPath: '/orders',
            rawPath: '/api/orders',
            framework: 'angular',
            callerName: 'OrdersService.list',
            filePath: 'apps/web/src/app/orders.service.ts',
            line: 12,
            expectedType: 'OrderDto',
            expectedFields: ['id', 'total'],
          },
        ],
        bridges: [
          {
            id: 'bridge-1',
            method: 'GET',
            path: '/orders',
            frontendCall: {
              id: 'call-1',
              method: 'GET',
              normalizedPath: '/orders',
              rawPath: '/api/orders',
              framework: 'angular',
              callerName: 'OrdersService.list',
              filePath: 'apps/web/src/app/orders.service.ts',
              line: 12,
              expectedType: 'OrderDto',
              expectedFields: ['id', 'total'],
            },
            backendEndpoint: {
              id: 'ep-1',
              method: 'GET',
              normalizedPath: '/orders',
              rawPath: '/orders',
              framework: 'nestjs',
              controllerName: 'OrdersController',
              handlerName: 'list',
              filePath: 'apps/api/src/orders.controller.ts',
              line: 18,
              responseDto: 'OrderDto',
              requestFields: [],
              responseFields: ['id', 'total'],
              hasAuthGuard: true,
            },
            status: 'matched',
            driftDetails: [],
            severity: 'info',
          },
        ],
        contractDriftCount: 0,
        summary: '1 bridge',
      },
    });

    const report = await runBackendApiVerification(run, {
      apiBaseUrl: baseUrl,
      bearerToken: VALID_BEARER,
    });

    // Bridge preserved /api/orders from FE rawPath and backend probableFilePath
    const bridgeHappy = report.results.find(
      (r) => r.method === 'GET' && r.endpoint === '/api/orders' && r.kind === 'happy-path',
    );
    expect(bridgeHappy?.status).toBe('passed');
    expect(bridgeHappy?.probableFilePath).toBe('apps/api/src/orders.controller.ts');

    const bridgeSchema = report.results.find(
      (r) => r.method === 'GET' && r.endpoint === '/api/orders' && r.kind === 'schema-contract',
    );
    expect(bridgeSchema?.status).toBe('passed');

    // DELETE runs ONLY missing-auth (never happy-path or bad-payload with auth!)
    const deleteCases = report.results.filter((r) => r.method === 'DELETE');
    expect(deleteCases.map((c) => c.kind)).toEqual(['missing-auth']);
    expect(deleteCases[0].status).toBe('passed');
    expect(deleteCases[0].actualStatus).toBe(401);

    // 302 redirect to external host is NOT followed (actualStatus stays 302)
    const redirectCase = report.results.find((r) => r.endpoint === '/api/redirect-out');
    expect(redirectCase).toBeDefined();
    expect(redirectCase?.actualStatus).toBe(302);
    expect(redirectCase?.status).toBe('failed');
  });
});
