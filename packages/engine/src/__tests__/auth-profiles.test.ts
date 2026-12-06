import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  captureAuthProfileInteractive,
  deleteAuthProfile,
  detectRunningDevServers,
  listAuthProfiles,
  loadAuthStorageState,
  saveAuthProfile,
  type PlaywrightStorageState,
} from '../testing/auth-profiles.js';

interface EphemeralServer {
  server: http.Server;
  port: number;
  close: () => Promise<void>;
}

async function startEphemeralHttpServer(
  handler: http.RequestListener,
): Promise<EphemeralServer> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    server,
    port: addr.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe('Encrypted Playwright Auth Profiles Store', () => {
  let tmpStorageDir: string;

  beforeEach(async () => {
    tmpStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-auth-profiles-test-'));
  });

  afterEach(async () => {
    if (tmpStorageDir) {
      await fs.rm(tmpStorageDir, { recursive: true, force: true });
    }
  });

  it('encrypts with AES-256-GCM and supports full save/list/load/update/delete round-trip', async () => {
    const secretCookieValue = 'super-secret-session-cookie-9f8e7d6c5b4a';
    const secretLocalToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.very-secret-payload';

    const storageState: PlaywrightStorageState = {
      cookies: [
        {
          name: 'prism_session',
          value: secretCookieValue,
          domain: '127.0.0.1',
          path: '/',
          httpOnly: true,
          secure: false,
          sameSite: 'Lax',
        },
        {
          name: 'csrf_token',
          value: 'csrf-token-value-123',
          domain: '127.0.0.1',
          path: '/',
        },
      ],
      origins: [
        {
          origin: 'http://127.0.0.1:4200',
          localStorage: [
            { name: 'access_token', value: secretLocalToken },
            { name: 'theme', value: 'dark' },
          ],
        },
      ],
    };

    const saved = await saveAuthProfile(
      {
        repoPath: '/workspace/angular-portal',
        name: 'Admin Session',
        role: 'admin',
        baseUrl: 'http://127.0.0.1:4200/',
        storageState,
      },
      { storageDir: tmpStorageDir },
    );

    expect(saved.id).toMatch(/^auth-/);
    expect(saved.repoPath).toBe('/workspace/angular-portal');
    expect(saved.name).toBe('Admin Session');
    expect(saved.role).toBe('admin');
    expect(saved.baseUrl).toBe('http://127.0.0.1:4200');
    expect(saved.cookieCount).toBe(2);
    expect(saved.originCount).toBe(1);
    expect(saved.createdAt).toBeTruthy();
    expect(saved.updatedAt).toBe(saved.createdAt);

    // Verify master.key exists, is 32 bytes, and has 0o600 permissions on POSIX
    const keyPath = path.join(tmpStorageDir, 'master.key');
    const keyBuf = await fs.readFile(keyPath);
    expect(keyBuf.length).toBe(32);

    const profilePath = path.join(tmpStorageDir, `${saved.id}.json`);
    if (process.platform !== 'win32') {
      const keyStat = await fs.stat(keyPath);
      expect(keyStat.mode & 0o777).toBe(0o600);
      const profileStat = await fs.stat(profilePath);
      expect(profileStat.mode & 0o777).toBe(0o600);
    }

    // Verify raw file on disk does NOT contain plaintext secrets and uses AES-256-GCM
    const rawDiskText = await fs.readFile(profilePath, 'utf8');
    expect(rawDiskText).not.toContain(secretCookieValue);
    expect(rawDiskText).not.toContain(secretLocalToken);
    expect(rawDiskText).not.toContain('prism_session');

    const rawRecord = JSON.parse(rawDiskText) as {
      version: number;
      algorithm: string;
      encrypted: { iv: string; authTag: string; ciphertext: string };
    };
    expect(rawRecord.version).toBe(1);
    expect(rawRecord.algorithm).toBe('aes-256-gcm');
    expect(Buffer.from(rawRecord.encrypted.iv, 'base64').length).toBe(12);
    expect(Buffer.from(rawRecord.encrypted.authTag, 'base64').length).toBe(16);
    expect(Buffer.from(rawRecord.encrypted.ciphertext, 'base64').length).toBeGreaterThan(0);

    // List profiles returns metadata
    const listed = await listAuthProfiles(undefined, { storageDir: tmpStorageDir });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toEqual(saved);

    // Load decrypts full PlaywrightStorageState accurately
    const loaded = await loadAuthStorageState(saved.id, { storageDir: tmpStorageDir });
    expect(loaded).not.toBeNull();
    expect(loaded?.profile).toEqual(saved);
    expect(loaded?.storageState).toEqual(storageState);

    // Re-saving same ID preserves createdAt and rotates random 12-byte IV
    const updated = await saveAuthProfile(
      {
        id: saved.id,
        repoPath: '/workspace/angular-portal',
        name: 'Admin Session (Refreshed)',
        role: 'admin',
        baseUrl: 'http://127.0.0.1:4200',
        storageState: {
          cookies: [storageState.cookies[0]],
          origins: storageState.origins,
        },
      },
      { storageDir: tmpStorageDir },
    );
    expect(updated.id).toBe(saved.id);
    expect(updated.createdAt).toBe(saved.createdAt);
    expect(updated.cookieCount).toBe(1);

    const updatedRaw = JSON.parse(await fs.readFile(profilePath, 'utf8')) as {
      encrypted: { iv: string };
    };
    expect(updatedRaw.encrypted.iv).not.toBe(rawRecord.encrypted.iv);

    // Delete removes profile cleanly
    expect(await deleteAuthProfile(saved.id, { storageDir: tmpStorageDir })).toBe(true);
    expect(await deleteAuthProfile(saved.id, { storageDir: tmpStorageDir })).toBe(false);
    expect(await loadAuthStorageState(saved.id, { storageDir: tmpStorageDir })).toBeNull();
    expect(await listAuthProfiles(undefined, { storageDir: tmpStorageDir })).toEqual([]);
  });

  it('detects ciphertext tampering via AES-256-GCM authTag verification', async () => {
    const saved = await saveAuthProfile(
      {
        repoPath: '/workspace/app',
        name: 'Tamper Check',
        baseUrl: 'http://127.0.0.1:3000',
        storageState: {
          cookies: [{ name: 'sid', value: 'secret-value', domain: '127.0.0.1', path: '/' }],
          origins: [],
        },
      },
      { storageDir: tmpStorageDir },
    );

    const profilePath = path.join(tmpStorageDir, `${saved.id}.json`);
    const record = JSON.parse(await fs.readFile(profilePath, 'utf8')) as {
      encrypted: { ciphertext: string };
    };
    const buf = Buffer.from(record.encrypted.ciphertext, 'base64');
    buf[0] ^= 0xff;
    record.encrypted.ciphertext = buf.toString('base64');
    await fs.writeFile(profilePath, JSON.stringify(record), 'utf8');

    await expect(
      loadAuthStorageState(saved.id, { storageDir: tmpStorageDir }),
    ).rejects.toThrow();
  });

  it('filters profiles by repoPath (including trailing-slash normalization) and handles missing storageDir', async () => {
    const emptyState: PlaywrightStorageState = { cookies: [], origins: [] };

    // Non-existent storage dir returns empty list cleanly
    const missingDir = path.join(tmpStorageDir, 'does-not-exist');
    expect(await listAuthProfiles(undefined, { storageDir: missingDir })).toEqual([]);

    const p1 = await saveAuthProfile(
      {
        repoPath: '/repos/portal-app',
        name: 'Portal Admin',
        role: 'admin',
        baseUrl: 'http://127.0.0.1:4200',
        storageState: emptyState,
      },
      { storageDir: tmpStorageDir },
    );
    const p2 = await saveAuthProfile(
      {
        repoPath: '/repos/portal-app/',
        name: 'Portal Viewer',
        role: 'viewer',
        baseUrl: 'http://127.0.0.1:4200',
        storageState: emptyState,
      },
      { storageDir: tmpStorageDir },
    );
    const p3 = await saveAuthProfile(
      {
        repoPath: '/repos/billing-service',
        name: 'Billing Operator',
        baseUrl: 'http://127.0.0.1:3000',
        storageState: emptyState,
      },
      { storageDir: tmpStorageDir },
    );

    const all = await listAuthProfiles(undefined, { storageDir: tmpStorageDir });
    expect(all.map((p) => p.id).sort()).toEqual([p1.id, p2.id, p3.id].sort());

    const portalOnly = await listAuthProfiles('/repos/portal-app', { storageDir: tmpStorageDir });
    expect(portalOnly.map((p) => p.id).sort()).toEqual([p1.id, p2.id].sort());

    const portalWithSlash = await listAuthProfiles('/repos/portal-app/', {
      storageDir: tmpStorageDir,
    });
    expect(portalWithSlash.map((p) => p.id).sort()).toEqual([p1.id, p2.id].sort());

    const billingOnly = await listAuthProfiles('/repos/billing-service', {
      storageDir: tmpStorageDir,
    });
    expect(billingOnly.map((p) => p.id)).toEqual([p3.id]);
    expect(billingOnly[0].role).toBe('user');

    const unknownRepo = await listAuthProfiles('/repos/other', { storageDir: tmpStorageDir });
    expect(unknownRepo).toEqual([]);
  });

  it('rejects path-traversal profile IDs and unsafe non-local login URLs', async () => {
    await expect(
      saveAuthProfile(
        {
          id: '../escape',
          repoPath: '/repos/app',
          name: 'Bad ID',
          baseUrl: 'http://127.0.0.1:3000',
          storageState: { cookies: [], origins: [] },
        },
        { storageDir: tmpStorageDir },
      ),
    ).rejects.toThrow(/Invalid auth profile id/i);

    expect(await loadAuthStorageState('../master.key', { storageDir: tmpStorageDir })).toBeNull();
    expect(await deleteAuthProfile('../master.key', { storageDir: tmpStorageDir })).toBe(false);

    // Interactive capture safety checks (rejected before launching any browser)
    const unsafeUrls = [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'ftp://127.0.0.1/login',
      'https://example.com/login',
      'http://8.8.8.8:8080/login',
      'http://169.254.169.254/latest/meta-data',
      'http://[::ffff:8.8.8.8]:3000/login',
    ];

    for (const loginUrl of unsafeUrls) {
      await expect(
        captureAuthProfileInteractive(
          {
            repoPath: '/repos/app',
            name: 'Unsafe Test',
            loginUrl,
          },
          { storageDir: tmpStorageDir },
        ),
      ).rejects.toThrow();
    }
  });
});

describe('Smart Local Dev-Server Auto-Detector', () => {
  const runningServers: EphemeralServer[] = [];

  afterAll(async () => {
    await Promise.all(runningServers.map((s) => s.close()));
  });

  it('detects a real local ephemeral Angular dev server with title and statusCode 200', async () => {
    const angularServer = await startEphemeralHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head><title>Angular Portal</title></head><body><app-root ng-version="19.0.0"></app-root></body></html>',
      );
    });
    runningServers.push(angularServer);

    const servers = await detectRunningDevServers([angularServer.port]);
    const match = servers.find((s) => s.port === angularServer.port);

    expect(match).toBeDefined();
    expect(match?.url).toBe(`http://127.0.0.1:${angularServer.port}`);
    expect(match?.port).toBe(angularServer.port);
    expect(match?.framework).toBe('angular');
    expect(match?.title).toBe('Angular Portal');
    expect(match?.statusCode).toBe(200);
    expect(typeof match?.responsiveMs).toBe('number');
    expect(match!.responsiveMs).toBeGreaterThanOrEqual(0);
  });

  it('classifies Vite, Next, React, Vue, Node JSON, and Generic servers and preserves port preference ordering', async () => {
    const viteSrv = await startEphemeralHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        '<html><head><title>Vite Studio</title><script type="module" src="/@vite/client"></script></head><body><div id="root"></div></body></html>',
      );
    });
    const nextSrv = await startEphemeralHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        '<html><head><title>Next Commerce</title></head><body><div id="__next"></div><script id="__NEXT_DATA__" type="application/json">{"page":"/"}</script></body></html>',
      );
    });
    const reactSrv = await startEphemeralHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        '<html><head><title>React Console</title></head><body><div id="root" data-reactroot=""></div></body></html>',
      );
    });
    const vueSrv = await startEphemeralHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        '<html><head><title>Vue Dashboard</title></head><body><div id="app" data-v-7ba5bd90></div></body></html>',
      );
    });
    const nodeSrv = await startEphemeralHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'prism-api' }));
    });
    const genericSrv = await startEphemeralHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><head><title>Docs &amp; Guides</title></head><body><h1>Welcome</h1></body></html>');
    });

    runningServers.push(viteSrv, nextSrv, reactSrv, vueSrv, nodeSrv, genericSrv);

    const requestedOrder = [
      vueSrv.port,
      nextSrv.port,
      viteSrv.port,
      reactSrv.port,
      nodeSrv.port,
      genericSrv.port,
    ];

    // Pass duplicate port intentionally to verify deduplication
    const detected = await detectRunningDevServers([...requestedOrder, vueSrv.port]);
    const subset = detected.filter((s) => requestedOrder.includes(s.port));

    expect(subset.map((s) => s.port)).toEqual(requestedOrder);
    expect(subset.find((s) => s.port === viteSrv.port)).toMatchObject({
      framework: 'vite',
      title: 'Vite Studio',
      statusCode: 200,
    });
    expect(subset.find((s) => s.port === nextSrv.port)).toMatchObject({
      framework: 'next',
      title: 'Next Commerce',
      statusCode: 200,
    });
    expect(subset.find((s) => s.port === reactSrv.port)).toMatchObject({
      framework: 'react',
      title: 'React Console',
      statusCode: 200,
    });
    expect(subset.find((s) => s.port === vueSrv.port)).toMatchObject({
      framework: 'vue',
      title: 'Vue Dashboard',
      statusCode: 200,
    });
    expect(subset.find((s) => s.port === nodeSrv.port)).toMatchObject({
      framework: 'node',
      statusCode: 200,
    });
    expect(subset.find((s) => s.port === genericSrv.port)).toMatchObject({
      framework: 'generic',
      title: 'Docs & Guides',
      statusCode: 200,
    });
  });
});
