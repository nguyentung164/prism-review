import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismDatabase, startServer, type PrismServerHandle } from '../index.js';

describe('Local Engine Security — Per-Session Token & Strict Origin Hardening', () => {
  const TOKEN = 'a9f1d0c8e7b642310f9a8e7d6c5b4a39281706f5e4d3c2b1a0987654321fedcb';
  let tmpDir: string;
  let db: PrismDatabase;
  let server: PrismServerHandle;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-sec-test-'));
    db = new PrismDatabase(path.join(tmpDir, 'prism.db'));
    server = await startServer(0, db, { authToken: TOKEN });
  });

  afterAll(async () => {
    await server?.close();
    try {
      db?.close();
    } catch {
      // ignore
    }
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('allows unauthenticated GET /api/ping and advertises authRequired: true', async () => {
    const res = await fetch(`${server.url}/api/ping`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; authRequired: boolean; ts: number };
    expect(body.ok).toBe(true);
    expect(body.authRequired).toBe(true);
    expect(typeof body.ts).toBe('number');
  });

  it('rejects API calls missing or mismatching X-Prism-Token with 401', async () => {
    const noToken = await fetch(`${server.url}/api/runs`);
    expect(noToken.status).toBe(401);

    const shortToken = await fetch(`${server.url}/api/runs`, {
      headers: { 'X-Prism-Token': 'short' }
    });
    expect(shortToken.status).toBe(401);

    const wrongSameLength = await fetch(`${server.url}/api/runs`, {
      headers: { 'X-Prism-Token': '0'.repeat(TOKEN.length) }
    });
    expect(wrongSameLength.status).toBe(401);
  });

  it('accepts valid X-Prism-Token header, rejects ?token= on REST, and accepts ?token= on SSE streams', async () => {
    const viaHeader = await fetch(`${server.url}/api/runs`, {
      headers: { 'X-Prism-Token': TOKEN }
    });
    expect(viaHeader.status).toBe(200);
    expect(Array.isArray(await viaHeader.json())).toBe(true);

    // Query ?token= must be rejected on standard REST routes to prevent URL/log token leakage
    const viaQueryRest = await fetch(`${server.url}/api/runs?token=${encodeURIComponent(TOKEN)}`);
    expect(viaQueryRest.status).toBe(401);

    // Query ?token= remains accepted on EventSource SSE stream routes (passes auth -> 404 for unknown run, not 401)
    const viaQuerySse = await fetch(`${server.url}/api/runs/missing-run/stream?token=${encodeURIComponent(TOKEN)}`);
    expect(viaQuerySse.status).not.toBe(401);
  });

  it('rejects untrusted cross-origin requests with 403 even when token is valid', async () => {
    const res = await fetch(`${server.url}/api/runs`, {
      headers: {
        Origin: 'https://evil.example',
        'X-Prism-Token': TOKEN
      }
    });
    expect(res.status).toBe(403);
  });

  it('allows tauri://localhost CORS preflight with X-Prism-Token header and blocks untrusted preflight', async () => {
    const allowedPreflight = await fetch(`${server.url}/api/runs`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'tauri://localhost',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'X-Prism-Token'
      }
    });
    expect(allowedPreflight.status).toBe(204);
    expect(allowedPreflight.headers.get('access-control-allow-origin')).toBe('tauri://localhost');
    expect(allowedPreflight.headers.get('access-control-allow-headers')).toContain('X-Prism-Token');

    const blockedPreflight = await fetch(`${server.url}/api/runs`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://attacker.test',
        'Access-Control-Request-Method': 'POST'
      }
    });
    expect(blockedPreflight.status).toBe(403);
  });
});
