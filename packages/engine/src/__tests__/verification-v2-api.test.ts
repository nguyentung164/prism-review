import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  ExportPlaywrightSpecResponse,
  PrTestPlan,
  ReviewRun
} from '@prism/shared';
import { PrismDatabase, startServer, type PrismServerHandle } from '../index.js';
import { handleMcpJsonRpcRequest, PRISM_MCP_TOOLS } from '../mcp/mcp-server.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

async function createTempVerificationRepo(): Promise<{ repoPath: string; baseRef: string; headRef: string }> {
  const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-v2-api-repo-'));
  git(repoPath, ['init', '-b', 'main']);
  git(repoPath, ['config', 'user.name', 'PrismTest']);
  git(repoPath, ['config', 'user.email', 'test@prism.local']);

  await fs.mkdir(path.join(repoPath, 'src/app/orders'), { recursive: true });
  await fs.writeFile(path.join(repoPath, 'README.md'), '# Verification v2 Repo\n', 'utf8');
  git(repoPath, ['add', '.']);
  git(repoPath, ['commit', '--no-verify', '-m', 'chore: init']);

  git(repoPath, ['checkout', '-b', 'feat/orders-verify']);
  await fs.writeFile(
    path.join(repoPath, 'src/app/orders/orders.component.ts'),
    [
      `import { Component, inject } from '@angular/core';`,
      `import { HttpClient } from '@angular/common/http';`,
      ``,
      `@Component({ selector: 'app-orders', standalone: true, template: '<button data-testid="submit-order">Submit</button>' })`,
      `export class OrdersComponent {`,
      `  private readonly http = inject(HttpClient);`,
      `  submit(body: { sku: string }) {`,
      `    return this.http.post('/api/orders', body);`,
      `  }`,
      `}`,
      ``
    ].join('\n'),
    'utf8'
  );
  git(repoPath, ['add', '.']);
  git(repoPath, ['commit', '--no-verify', '-m', 'feat: add orders component']);

  return { repoPath, baseRef: 'main', headRef: 'feat/orders-verify' };
}

describe('Verification Engine v2 — REST API & MCP 9-Tool Integration', () => {
  let db: PrismDatabase;
  let server: PrismServerHandle;
  let apiMock: http.Server;
  let apiMockBaseUrl = '';
  let tmpDbDir = '';
  let repoPath = '';
  let runId = '';

  beforeAll(async () => {
    tmpDbDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-v2-api-db-'));
    const repo = await createTempVerificationRepo();
    repoPath = repo.repoPath;

    // Spin up ephemeral local mock backend API for POST /api/orders
    apiMock = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/orders' && req.method === 'POST') {
          if (!req.headers.authorization && !req.headers.cookie) {
            res.statusCode = 401;
            res.end(JSON.stringify({ error: 'Unauthorized' }));
            return;
          }
          try {
            const parsed = JSON.parse(body || '{}');
            if (!parsed.sku || typeof parsed.sku !== 'string') {
              res.statusCode = 400;
              res.end(JSON.stringify({ error: 'sku is required' }));
              return;
            }
            res.statusCode = 200;
            res.end(JSON.stringify({ id: 'ord-1', sku: parsed.sku, status: 'created' }));
          } catch {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'Invalid JSON' }));
          }
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'Not found' }));
      });
    });

    await new Promise<void>((resolve) => {
      apiMock.listen(0, '127.0.0.1', () => {
        const addr = apiMock.address();
        if (addr && typeof addr === 'object') {
          apiMockBaseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    db = new PrismDatabase(path.join(tmpDbDir, 'prism.db'));
    server = await startServer(0, db);

    const completed: ReviewRun = await server.pipeline.runReviewAndWait({
      repoPath,
      baseRef: repo.baseRef,
      headRef: repo.headRef,
      provider: 'ast-only',
      smartScope: true
    });
    expect(completed.status).toBe('completed');
    runId = completed.id;
  }, 30_000);

  afterAll(async () => {
    await server?.close();
    db?.close();
    await new Promise<void>((resolve) => apiMock?.close(() => resolve()));
    await fs.rm(tmpDbDir, { recursive: true, force: true });
    await fs.rm(repoPath, { recursive: true, force: true });
  });

  const authHeaders = () => ({
    'Content-Type': 'application/json'
  });

  it('exposes all 8 lean MCP tools including prism_run_e2e_verify and prism_export_playwright_spec', async () => {
    expect(PRISM_MCP_TOOLS).toHaveLength(8);
    const names = PRISM_MCP_TOOLS.map((t) => t.name);
    expect(names).toContain('prism_run_e2e_verify');
    expect(names).toContain('prism_export_playwright_spec');

    const rpc = await handleMcpJsonRpcRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { db }
    );
    expect(rpc).toBeTruthy();
    const tools = (rpc as { result?: { tools?: Array<{ name: string }> } }).result?.tools ?? [];
    expect(tools).toHaveLength(8);
  });

  it('serves /api/verification/dev-servers and /api/verification/auth-profiles', async () => {
    const dsRes = await fetch(`http://127.0.0.1:${server.port}/api/verification/dev-servers`, {
      headers: authHeaders()
    });
    expect(dsRes.status).toBe(200);
    const dsData = (await dsRes.json()) as { servers: unknown[] };
    expect(Array.isArray(dsData.servers)).toBe(true);

    const apRes = await fetch(`http://127.0.0.1:${server.port}/api/verification/auth-profiles`, {
      headers: authHeaders()
    });
    expect(apRes.status).toBe(200);
  });

  it('generates PR test plan and exports Playwright .spec.ts over HTTP & MCP', async () => {
    // 1. PR Test Plan over HTTP
    const planRes = await fetch(`http://127.0.0.1:${server.port}/api/runs/${runId}/test-plan`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ baseUrl: apiMockBaseUrl })
    });
    expect(planRes.status).toBe(200);
    const plan = (await planRes.json()) as PrTestPlan;
    expect(plan.testCases.length).toBeGreaterThan(0);

    // 2. Export Playwright .spec.ts over HTTP
    const exportRes = await fetch(`http://127.0.0.1:${server.port}/api/runs/${runId}/export-spec`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        outputPath: 'e2e/prism-orders.spec.ts',
        overwrite: true,
        includeApiTests: false
      })
    });
    expect(exportRes.status).toBe(200);
    const exported = (await exportRes.json()) as ExportPlaywrightSpecResponse;
    expect(exported.ok).toBe(true);
    expect(exported.relativePath).toBe('e2e/prism-orders.spec.ts');
    expect(exported.testCount).toBeGreaterThan(0);
    const diskContent = await fs.readFile(exported.absolutePath, 'utf8');
    expect(diskContent).toContain('@playwright/test');
    expect(diskContent).toContain('test.describe');

    // 3. Verify MCP prism_export_playwright_spec tool via JSON-RPC 2.0
    const mcpExport = await handleMcpJsonRpcRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'prism_export_playwright_spec',
          arguments: {
            runId,
            outputPath: 'e2e/mcp-orders.spec.ts',
            overwrite: true,
            includeApiTests: true
          }
        }
      },
      { db }
    );
    expect(mcpExport).toBeTruthy();
    const mcpText =
      (mcpExport as { result?: { content?: Array<{ text?: string }> } }).result?.content?.[0]?.text ?? '';
    expect(mcpText).toContain('e2e/mcp-orders.spec.ts');
  });
});
