import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  CompanionPairingOffer,
  CompanionPairResponse,
  CompanionStatusResponse,
  CompanionVerifyResponse
} from '@prism/shared';
import { isRouteAllowedForCompanion } from '../companion/companion-bridge.js';
import { PrismDatabase, startServer, type PrismServerHandle } from '../index.js';

describe('Remote Companion Bridge — QR Pairing, Per-Device Tokens & Triage-Only Boundary', () => {
  const DESKTOP_TOKEN = 'desktop-session-token-0123456789abcdef0123456789abcdef01234567';
  let tmpDir: string;
  let db: PrismDatabase;
  let handle: PrismServerHandle;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-companion-test-'));
    db = new PrismDatabase(path.join(tmpDir, 'prism.db'));
    handle = await startServer(0, db, {
      authToken: DESKTOP_TOKEN,
      companionStatePath: path.join(tmpDir, 'companion-state.json'),
      companionPort: 0
    });
  });

  afterAll(async () => {
    await handle?.close();
    try {
      db?.close();
    } catch {
      // ignore
    }
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('starts disabled by default (zero LAN exposure until user opts in)', async () => {
    const res = await fetch(`${handle.url}/api/companion/status`, {
      headers: { 'X-Prism-Token': DESKTOP_TOKEN }
    });
    expect(res.status).toBe(200);
    const status = (await res.json()) as CompanionStatusResponse;
    expect(status.enabled).toBe(false);
    expect(status.running).toBe(false);
    expect(status.devices).toHaveLength(0);
    expect(status.permissionMode).toBe('triage-only');
  });

  it('enables bridge, generates local QR pairing offer, pairs device once, enforces triage-only, and revokes cleanly', async () => {
    // 1. Enable bridge on ephemeral port 0
    const enableRes = await fetch(`${handle.url}/api/companion/enable`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Prism-Token': DESKTOP_TOKEN
      },
      body: JSON.stringify({ port: 0, permissionMode: 'triage-only' })
    });
    expect(enableRes.status).toBe(200);
    const enabledStatus = (await enableRes.json()) as CompanionStatusResponse;
    expect(enabledStatus.enabled).toBe(true);
    expect(enabledStatus.running).toBe(true);
    expect(enabledStatus.port).toBeGreaterThan(0);

    const bridgeUrl = `http://127.0.0.1:${enabledStatus.port}`;

    // 2. Public bridge ping works, unauthenticated /api/runs returns 401
    const pingRes = await fetch(`${bridgeUrl}/api/ping`);
    expect(pingRes.status).toBe(200);
    const pingJson = (await pingRes.json()) as { ok: boolean; companionBridge: boolean };
    expect(pingJson.ok).toBe(true);
    expect(pingJson.companionBridge).toBe(true);

    const unauthRuns = await fetch(`${bridgeUrl}/api/runs`);
    expect(unauthRuns.status).toBe(401);

    // 3. Desktop generates QR pairing offer (100% local SVG)
    const offerRes = await fetch(`${handle.url}/api/companion/pairing-code`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Prism-Token': DESKTOP_TOKEN
      },
      body: JSON.stringify({ permissionMode: 'triage-only' })
    });
    expect(offerRes.status).toBe(200);
    const offer = (await offerRes.json()) as CompanionPairingOffer;
    expect(offer.code).toMatch(/^\d{6}$/);
    expect(offer.nonce.length).toBeGreaterThanOrEqual(32);
    expect(offer.qrSvg).toContain('<svg');
    expect(offer.primaryDeepLink).toContain('prismcompanion://pair');

    // 4. Wrong PIN is rejected with 401
    const wrongPair = await fetch(`${bridgeUrl}/api/companion/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: offer.nonce, code: '000000', deviceName: 'Evil Phone' })
    });
    expect(wrongPair.status).toBe(401);

    // 5. Valid pairing succeeds and returns per-device token
    const pairRes = await fetch(`${bridgeUrl}/api/companion/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nonce: offer.nonce,
        code: offer.code,
        deviceName: 'Tung iPhone 16 Pro',
        platform: 'ios'
      })
    });
    expect(pairRes.status).toBe(200);
    const paired = (await pairRes.json()) as CompanionPairResponse;
    expect(paired.ok).toBe(true);
    expect(paired.token.length).toBe(64);
    expect(paired.device.deviceName).toBe('Tung iPhone 16 Pro');
    expect(paired.device.platform).toBe('ios');
    expect(paired.device.permissionMode).toBe('triage-only');

    // 6. Reusing the same single-use pairing code fails immediately
    const replayRes = await fetch(`${bridgeUrl}/api/companion/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: offer.nonce, code: offer.code, deviceName: 'Replay Phone' })
    });
    expect(replayRes.status).toBe(401);

    // 7. Paired device verifies & accesses allowed read routes
    const verifyRes = await fetch(`${bridgeUrl}/api/companion/verify`, {
      headers: { 'X-Prism-Companion-Token': paired.token }
    });
    expect(verifyRes.status).toBe(200);
    const verified = (await verifyRes.json()) as CompanionVerifyResponse;
    expect(verified.device.id).toBe(paired.device.id);

    const allowedRuns = await fetch(`${bridgeUrl}/api/runs`, {
      headers: { 'X-Prism-Companion-Token': paired.token }
    });
    expect(allowedRuns.status).toBe(200);
    expect(Array.isArray(await allowedRuns.json())).toBe(true);

    // 8. Companion admin endpoints & host-mutating routes are strictly BLOCKED (403)
    const blockedAdmin = await fetch(`${bridgeUrl}/api/companion/status`, {
      headers: { 'X-Prism-Companion-Token': paired.token }
    });
    expect(blockedAdmin.status).toBe(403);

    const blockedEditor = await fetch(`${bridgeUrl}/api/open-in-editor`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Prism-Companion-Token': paired.token
      },
      body: JSON.stringify({ repoPath: '/tmp', filePath: 'a.ts', line: 1 })
    });
    expect(blockedEditor.status).toBe(403);

    const blockedDelete = await fetch(`${bridgeUrl}/api/runs/fake-run-id`, {
      method: 'DELETE',
      headers: { 'X-Prism-Companion-Token': paired.token }
    });
    expect(blockedDelete.status).toBe(403);

    // 9. Desktop revokes device -> mobile token immediately fails with 401
    const revokeRes = await fetch(
      `${handle.url}/api/companion/devices/${encodeURIComponent(paired.device.id)}`,
      {
        method: 'DELETE',
        headers: { 'X-Prism-Token': DESKTOP_TOKEN }
      }
    );
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await fetch(`${bridgeUrl}/api/runs`, {
      headers: { 'X-Prism-Companion-Token': paired.token }
    });
    expect(afterRevoke.status).toBe(401);

    // 10. Disable bridge cleanly
    const disableRes = await fetch(`${handle.url}/api/companion/disable`, {
      method: 'POST',
      headers: { 'X-Prism-Token': DESKTOP_TOKEN }
    });
    expect(disableRes.status).toBe(200);
    const disabledStatus = (await disableRes.json()) as CompanionStatusResponse;
    expect(disabledStatus.running).toBe(false);
    expect(disabledStatus.enabled).toBe(false);
  });

  it('streams real-time device_paired & device_revoked events over /api/companion/stream SSE and blocks stream remotely', async () => {
    expect(isRouteAllowedForCompanion('GET', '/api/companion/stream', 'full')).toBe(false);

    const enableRes = await fetch(`${handle.url}/api/companion/enable`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Prism-Token': DESKTOP_TOKEN
      },
      body: JSON.stringify({ port: 0, permissionMode: 'triage-only' })
    });
    expect(enableRes.status).toBe(200);
    const enabled = (await enableRes.json()) as CompanionStatusResponse;
    const bridgeUrl = `http://127.0.0.1:${enabled.port}`;

    const ac = new AbortController();
    const sseRes = await fetch(
      `${handle.url}/api/companion/stream?token=${encodeURIComponent(DESKTOP_TOKEN)}`,
      { signal: ac.signal }
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const readNextEvent = async (): Promise<{ type: string; [k: string]: unknown }> => {
      while (true) {
        const sep = buf.indexOf('\n\n');
        if (sep !== -1) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          const dataLine = block
            .split('\n')
            .find((l) => l.startsWith('data: '));
          if (dataLine) {
            return JSON.parse(dataLine.slice(6)) as { type: string; [k: string]: unknown };
          }
          continue;
        }
        const chunk = await reader.read();
        if (chunk.done) throw new Error('SSE stream ended prematurely');
        buf += decoder.decode(chunk.value, { stream: true });
      }
    };

    try {
      const snap = await readNextEvent();
      expect(snap.type).toBe('snapshot');

      // Generate QR offer -> emits status_changed
      const offerRes = await fetch(`${handle.url}/api/companion/pairing-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Prism-Token': DESKTOP_TOKEN
        },
        body: JSON.stringify({ permissionMode: 'triage-only' })
      });
      const offer = (await offerRes.json()) as CompanionPairingOffer;
      const statusEv = await readNextEvent();
      expect(statusEv.type).toBe('status_changed');

      // Pair from mobile -> must IMMEDIATELY emit device_paired with consumed activePairing=null
      const pairRes = await fetch(`${bridgeUrl}/api/companion/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nonce: offer.nonce,
          code: offer.code,
          deviceName: 'iPhone Realtime SSE',
          platform: 'ios'
        })
      });
      expect(pairRes.status).toBe(200);
      const paired = (await pairRes.json()) as CompanionPairResponse;

      const pairedEv = await readNextEvent();
      expect(pairedEv.type).toBe('device_paired');
      const pairedStatus = pairedEv.status as CompanionStatusResponse;
      expect(pairedStatus.activePairing).toBeNull();
      expect(pairedStatus.devices.some((d) => d.id === paired.device.id)).toBe(true);

      // Remote companion must be blocked (403) from Desktop-only SSE stream
      const remoteStream = await fetch(`${bridgeUrl}/api/companion/stream`, {
        headers: { 'X-Prism-Companion-Token': paired.token }
      });
      expect(remoteStream.status).toBe(403);

      // Revoke device -> emits device_revoked
      await fetch(
        `${handle.url}/api/companion/devices/${encodeURIComponent(paired.device.id)}`,
        {
          method: 'DELETE',
          headers: { 'X-Prism-Token': DESKTOP_TOKEN }
        }
      );
      const revokedEv = await readNextEvent();
      expect(revokedEv.type).toBe('device_revoked');
      expect((revokedEv.status as CompanionStatusResponse).devices.length).toBe(0);
    } finally {
      ac.abort();
      await reader.cancel().catch(() => {});
    }
  });
});
