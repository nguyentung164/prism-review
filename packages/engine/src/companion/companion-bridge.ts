import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import {
  DEFAULT_COMPANION_PORT,
  type CompanionDevicePlatform,
  type CompanionNetworkAddress,
  type CompanionPairedDevice,
  type CompanionPairingOffer,
  type CompanionPairRequest,
  type CompanionPairResponse,
  type CompanionPermissionMode,
  type CompanionMobileSyncEvent,
  type CompanionRealtimeEvent,
  type CompanionStatusResponse,
  type FindingDecision
} from '@prism/shared';

interface StoredCompanionDevice extends CompanionPairedDevice {
  tokenHash: string;
}

interface PersistedCompanionState {
  enabled: boolean;
  port: number;
  permissionMode: CompanionPermissionMode;
  devices: StoredCompanionDevice[];
}

interface ActivePairingInternal {
  offer: CompanionPairingOffer;
  expiresAtMs: number;
  failedAttempts: number;
}

const MAX_PAIRING_ATTEMPTS = 5;
const DEFAULT_PAIRING_TTL_SECS = 300;
const ENGINE_VERSION = '0.1.10';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8'
};

function hashToken(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function timingSafeEqualsStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isTailscaleIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return false;
  // Tailscale CGNAT range: 100.64.0.0/10 (100.64.x.x - 100.127.x.x)
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isPrivateLanIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return false;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

export function discoverHostAddresses(port: number): CompanionNetworkAddress[] {
  const ifaces = os.networkInterfaces();
  const tailscale: CompanionNetworkAddress[] = [];
  const lan: CompanionNetworkAddress[] = [];
  const seen = new Set<string>();

  for (const [ifaceName, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal || entry.family !== 'IPv4') continue;
      const ip = entry.address;
      if (!ip || seen.has(ip)) continue;
      seen.add(ip);

      const url = `http://${ip}:${port}`;
      const deepLinkBase = `prismcompanion://pair?host=${encodeURIComponent(url)}`;
      if (isTailscaleIpv4(ip) || ifaceName.toLowerCase().includes('tailscale')) {
        tailscale.push({
          label: `Tailscale (${ifaceName})`,
          ip,
          kind: 'tailscale',
          url,
          deepLinkBase
        });
      } else if (isPrivateLanIpv4(ip)) {
        lan.push({
          label: `Wi-Fi / LAN (${ifaceName})`,
          ip,
          kind: 'lan',
          url,
          deepLinkBase
        });
      }
    }
  }

  const loopbackUrl = `http://127.0.0.1:${port}`;
  const loopback: CompanionNetworkAddress = {
    label: 'Localhost (Cùng máy)',
    ip: '127.0.0.1',
    kind: 'loopback',
    url: loopbackUrl,
    deepLinkBase: `prismcompanion://pair?host=${encodeURIComponent(loopbackUrl)}`
  };

  return [...tailscale, ...lan, loopback];
}

export function resolveCompanionDistDir(): string | null {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.PRISM_COMPANION_DIST_DIR,
    // Packaged self-contained bundle: resources/engine/dist/companion/ -> resources/engine/companion-dist
    path.resolve(thisDir, '../../companion-dist'),
    // Monorepo dev/build: packages/engine/dist/companion -> apps/companion/dist
    path.resolve(thisDir, '../../../../apps/companion/dist'),
    // Monorepo tsx/src: packages/engine/src/companion -> apps/companion/dist
    path.resolve(thisDir, '../../../apps/companion/dist')
  ].filter((c): c is string => Boolean(c));

  for (const candidate of candidates) {
    if (fsSync.existsSync(path.join(candidate, 'index.html'))) {
      return candidate;
    }
  }
  return null;
}

const STATIC_COMPANION_ORIGINS = new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
  'capacitor://localhost',
  'ionic://localhost'
]);

export function isAllowedCompanionOrigin(origin: string): boolean {
  const trimmed = origin.trim();
  if (!trimmed) return false;
  if (STATIC_COMPANION_ORIGINS.has(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) return false;
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
      return true;
    }
    if (isPrivateLanIpv4(host) || isTailscaleIpv4(host)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isCompanionSseRoute(method: string, normalizedPathname: string): boolean {
  if (method !== 'GET') return false;
  return (
    normalizedPathname === '/api/companion/live' ||
    normalizedPathname === '/api/watch/working-tree' ||
    /^\/api\/runs\/[^/]+\/stream$/.test(normalizedPathname)
  );
}

/**
 * Security boundary enforced on ALL requests arriving over the Remote Companion Bridge.
 * Desktop-only companion administration routes are NEVER exposed remotely.
 * In default `triage-only` mode, host filesystem mutations and local editor/CLI actions
 * are blocked with HTTP 403 while read/review/triage/walkthrough/GitHub-publish work seamlessly.
 */
export function isRouteAllowedForCompanion(
  method: string,
  pathname: string,
  permissionMode: CompanionPermissionMode
): boolean {
  const upper = method.toUpperCase();
  const normalizedPath = pathname.replace(/\/+$/, '') || '/';

  // Companion admin endpoints are strictly Desktop-loopback only
  if (
    normalizedPath === '/api/companion/status' ||
    normalizedPath === '/api/companion/stream' ||
    normalizedPath === '/api/companion/enable' ||
    normalizedPath === '/api/companion/disable' ||
    normalizedPath === '/api/companion/pairing-code' ||
    normalizedPath === '/api/companion/devices' ||
    normalizedPath.startsWith('/api/companion/devices/')
  ) {
    return false;
  }

  // Pairing & token check endpoints are always accessible on the bridge
  if (
    (upper === 'POST' && normalizedPath === '/api/companion/pair') ||
    (upper === 'GET' && normalizedPath === '/api/companion/verify') ||
    (upper === 'GET' && normalizedPath === '/api/companion/live') ||
    (upper === 'GET' && normalizedPath === '/api/ping')
  ) {
    return true;
  }

  if (permissionMode === 'full') {
    return true;
  }

  // Default `triage-only` allowlist
  if (upper === 'GET') {
    if (
      normalizedPath === '/api/health' ||
      normalizedPath === '/api/runs' ||
      normalizedPath === '/api/inbox' ||
      normalizedPath === '/api/repo/file-slice' ||
      normalizedPath === '/api/repo/dna' ||
      normalizedPath === '/api/autopilot/status' ||
      normalizedPath === '/api/ai/budget'
    ) {
      return true;
    }
    if (
      /^\/api\/runs\/[^/]+(\/(stream|architecture-graph|archify|walkthrough|slop-radar|fullstack|cross-exam))?$/.test(
        normalizedPath
      )
    ) {
      return true;
    }
    return false;
  }

  if (upper === 'PATCH') {
    // Finding triage decisions (Accept / Dismiss / False Positive / Edit note)
    return /^\/api\/runs\/[^/]+\/findings(\/batch|\/[^/]+)$/.test(normalizedPath);
  }

  if (upper === 'POST') {
    // Allow read-only generators, manual findings, GitHub draft review publish, fix prompt, and marking autopilot events read.
    // Explicitly block POST /cross-exam (runs local AI CLI) and POST /autopilot/poll (runs gh + background pre-scans) in triage-only.
    if (
      normalizedPath === '/api/autopilot/events/read-all' ||
      /^\/api\/autopilot\/events\/[^/]+\/read$/.test(normalizedPath) ||
      /^\/api\/runs\/[^/]+\/(publish-github|fix-prompt|findings)$/.test(normalizedPath)
    ) {
      return true;
    }
    return false;
  }

  return false;
}

export interface CompanionBridgeOptions {
  statePath?: string;
  initialPort?: number;
  apiHandler: (
    req: IncomingMessage,
    res: ServerResponse,
    companionDevice: CompanionPairedDevice | null
  ) => Promise<void>;
}

export type CompanionDeviceActivityAction =
  | 'finding_updated'
  | 'findings_batch_updated'
  | 'finding_created'
  | 'finding_deleted'
  | 'github_published'
  | 'run_started'
  | 'run_completed'
  | 'run_deleted'
  | 'run_cancelled'
  | 'cross_exam_completed';

export class CompanionBridgeManager {
  private readonly statePath: string;
  private readonly apiHandler: CompanionBridgeOptions['apiHandler'];
  private state: PersistedCompanionState;
  private activePairing: ActivePairingInternal | null = null;
  private server: http.Server | null = null;
  private actualPort: number;
  private readonly listeners = new Set<(event: CompanionRealtimeEvent) => void>();
  private readonly mobileListeners = new Set<(event: CompanionMobileSyncEvent) => void>();
  private readonly liveClients = new Map<ServerResponse, { deviceId: string; cleanup?: () => void }>();
  private lastSeenPersistAtMs = 0;

  constructor(options: CompanionBridgeOptions) {
    this.statePath =
      options.statePath || path.join(os.homedir(), '.prism-review', 'companion-state.json');
    this.apiHandler = options.apiHandler;
    this.state = this.loadState(options.initialPort ?? DEFAULT_COMPANION_PORT);
    this.actualPort = this.state.port;
  }

  private loadState(defaultPort: number): PersistedCompanionState {
    try {
      if (fsSync.existsSync(this.statePath)) {
        const parsed = JSON.parse(
          fsSync.readFileSync(this.statePath, 'utf8')
        ) as Partial<PersistedCompanionState>;
        const devices = Array.isArray(parsed.devices)
          ? parsed.devices.filter(
              (d): d is StoredCompanionDevice =>
                Boolean(d && typeof d.id === 'string' && typeof d.tokenHash === 'string')
            )
          : [];
        return {
          enabled: Boolean(parsed.enabled),
          port:
            typeof parsed.port === 'number' && parsed.port >= 0 && parsed.port <= 65535
              ? parsed.port
              : defaultPort,
          permissionMode: parsed.permissionMode === 'full' ? 'full' : 'triage-only',
          devices
        };
      }
    } catch {
      // Ignore corrupt companion state and start fresh
    }
    return {
      enabled: false,
      port: defaultPort,
      permissionMode: 'triage-only',
      devices: []
    };
  }

  private persistState(): void {
    try {
      fsSync.mkdirSync(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
      fsSync.writeFileSync(this.statePath, JSON.stringify(this.state, null, 2), {
        encoding: 'utf8',
        mode: 0o600
      });
      if (process.platform !== 'win32') {
        fsSync.chmodSync(this.statePath, 0o600);
      }
    } catch {
      // Non-fatal persistence error
    }
  }

  private stripHashes(devices: StoredCompanionDevice[]): CompanionPairedDevice[] {
    return devices.map(({ tokenHash: _hash, ...pub }) => pub);
  }

  private pruneExpiredPairing(): void {
    if (this.activePairing && Date.now() >= this.activePairing.expiresAtMs) {
      this.activePairing = null;
    }
  }

  public subscribe(listener: (event: CompanionRealtimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public subscribeMobileSync(listener: (event: CompanionMobileSyncEvent) => void): () => void {
    this.mobileListeners.add(listener);
    return () => {
      this.mobileListeners.delete(listener);
    };
  }

  public broadcastToMobile(event: CompanionMobileSyncEvent): void {
    for (const listener of this.mobileListeners) {
      try {
        listener(event);
      } catch {
        // Isolate individual mobile listener errors
      }
    }
  }

  private emit(event: CompanionRealtimeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate individual listener errors
      }
    }
  }

  private emitStatusChanged(): void {
    this.emit({ type: 'status_changed', status: this.getStatus() });
  }

  private disconnectDeviceStreams(deviceId?: string): void {
    for (const [res, meta] of [...this.liveClients.entries()]) {
      if (deviceId !== undefined && meta.deviceId !== deviceId) continue;
      this.liveClients.delete(res);
      try {
        meta.cleanup?.();
      } catch {
        // Ignore cleanup errors
      }
      try {
        if (!res.writableEnded) {
          res.end();
        }
      } catch {
        // Ignore stream end errors
      }
      try {
        if (!res.destroyed) {
          res.destroy();
        }
      } catch {
        // Ignore socket destroy errors
      }
    }
  }

  public getEffectivePermissionMode(device: CompanionPairedDevice): CompanionPermissionMode {
    return this.state.permissionMode === 'triage-only' || device.permissionMode === 'triage-only'
      ? 'triage-only'
      : 'full';
  }

  public notifyDeviceActivity(
    device: CompanionPairedDevice,
    action: CompanionDeviceActivityAction,
    meta?: { runId?: string; findingId?: string; decision?: FindingDecision; count?: number }
  ): void {
    const now = new Date().toISOString();
    const stored = this.state.devices.find((d) => d.id === device.id);
    if (stored) {
      stored.lastSeenAt = now;
      this.persistState();
    }
    this.emit({
      type: 'device_activity',
      device: { ...device, lastSeenAt: now },
      action: action as Extract<CompanionRealtimeEvent, { type: 'device_activity' }>['action'],
      runId: meta?.runId,
      findingId: meta?.findingId,
      decision: meta?.decision,
      count: meta?.count,
      status: this.getStatus()
    });
  }

  public isRunning(): boolean {
    return Boolean(this.server && this.server.listening);
  }

  public getPort(): number {
    return this.actualPort;
  }

  public getStatus(): CompanionStatusResponse {
    this.pruneExpiredPairing();
    const port = this.isRunning() ? this.actualPort : this.state.port;
    return {
      enabled: this.state.enabled,
      running: this.isRunning(),
      port,
      permissionMode: this.state.permissionMode,
      hostName: os.hostname(),
      addresses: discoverHostAddresses(port),
      devices: this.stripHashes(this.state.devices),
      activePairing: this.activePairing ? this.activePairing.offer : null,
      pwaAssetsAvailable: resolveCompanionDistDir() !== null
    };
  }

  public async enable(opts?: {
    port?: number;
    permissionMode?: CompanionPermissionMode;
  }): Promise<CompanionStatusResponse> {
    if (opts?.permissionMode === 'triage-only' || opts?.permissionMode === 'full') {
      this.state.permissionMode = opts.permissionMode;
    }
    const targetPort =
      typeof opts?.port === 'number' && Number.isInteger(opts.port) && opts.port >= 0 && opts.port <= 65535
        ? opts.port
        : this.state.port;

    if (this.server && this.server.listening && targetPort === this.actualPort) {
      this.state.enabled = true;
      this.persistState();
      const next = this.getStatus();
      this.emit({ type: 'status_changed', status: next });
      return next;
    }

    if (this.server) {
      await this.stopServerOnly();
    }

    const companionServer = http.createServer((req, res) => {
      void this.handleBridgeRequest(req, res).catch((err) => {
        if (!res.headersSent && !res.writableEnded) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(
            JSON.stringify({
              error: err instanceof Error ? err.message : 'Internal Companion Bridge Error'
            })
          );
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      companionServer.once('error', reject);
      companionServer.listen(targetPort, '0.0.0.0', () => {
        companionServer.off('error', reject);
        resolve();
      });
    });

    const addr = companionServer.address();
    this.actualPort = typeof addr === 'object' && addr ? addr.port : targetPort;
    this.server = companionServer;
    this.state.enabled = true;
    this.state.port = targetPort === 0 ? this.actualPort : targetPort;
    this.persistState();

    console.log(
      `[PrismReview Companion] Remote bridge listening on 0.0.0.0:${this.actualPort} (mode=${this.state.permissionMode})`
    );
    const next = this.getStatus();
    this.emit({ type: 'status_changed', status: next });
    return next;
  }

  public async disable(): Promise<CompanionStatusResponse> {
    this.activePairing = null;
    this.state.enabled = false;
    await this.stopServerOnly();
    this.persistState();
    const next = this.getStatus();
    this.emit({ type: 'status_changed', status: next });
    return next;
  }

  public async close(): Promise<void> {
    this.activePairing = null;
    await this.stopServerOnly();
  }

  private async stopServerOnly(): Promise<void> {
    this.disconnectDeviceStreams();
    const srv = this.server;
    this.server = null;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      srv.close(done);
      srv.closeIdleConnections?.();
      srv.closeAllConnections?.();
    });
  }

  public async createPairingOffer(opts?: {
    permissionMode?: CompanionPermissionMode;
    ttlSeconds?: number;
  }): Promise<CompanionPairingOffer> {
    if (!this.isRunning()) {
      await this.enable({ permissionMode: opts?.permissionMode });
    } else if (opts?.permissionMode === 'triage-only' || opts?.permissionMode === 'full') {
      this.state.permissionMode = opts.permissionMode;
      this.persistState();
    }

    const ttlSecs = Math.max(
      60,
      Math.min(900, Math.round(opts?.ttlSeconds ?? DEFAULT_PAIRING_TTL_SECS))
    );
    const nonce = crypto.randomBytes(24).toString('hex');
    const code = String(crypto.randomInt(100_000, 1_000_000));
    const expiresAtMs = Date.now() + ttlSecs * 1000;
    const addresses = discoverHostAddresses(this.actualPort);
    const primaryAddr = addresses[0];
    const primaryUrl = `${primaryAddr.url}/?pair=${encodeURIComponent(nonce)}&code=${encodeURIComponent(code)}`;
    const primaryDeepLink = `${primaryAddr.deepLinkBase}&nonce=${encodeURIComponent(nonce)}&code=${encodeURIComponent(code)}`;

    const qrSvg = await QRCode.toString(primaryUrl, {
      type: 'svg',
      margin: 1,
      width: 220,
      color: {
        dark: '#0f172a',
        light: '#ffffff'
      }
    });

    const offer: CompanionPairingOffer = {
      nonce,
      code,
      expiresAt: new Date(expiresAtMs).toISOString(),
      permissionMode: this.state.permissionMode,
      primaryUrl,
      primaryDeepLink,
      qrSvg,
      addresses
    };

    this.activePairing = {
      offer,
      expiresAtMs,
      failedAttempts: 0
    };

    this.emit({ type: 'status_changed', status: this.getStatus() });
    return offer;
  }

  public redeemPairingOffer(
    body: CompanionPairRequest,
    remoteIp?: string
  ): { ok: true; response: CompanionPairResponse } | { ok: false; status: number; error: string } {
    this.pruneExpiredPairing();
    if (!this.activePairing) {
      return {
        ok: false,
        status: 401,
        error: 'Mã ghép đôi không tồn tại hoặc đã hết hạn. Hãy tạo mã QR mới trên PrismReview Desktop.'
      };
    }

    const submittedCode = String(body.code ?? '').replace(/\s+/g, '').trim();
    const submittedNonce = String(body.nonce ?? '').trim();

    // Allow either full QR (nonce + code) OR manual 6-digit code entry when nonce is omitted
    const codeMatch = timingSafeEqualsStr(submittedCode, this.activePairing.offer.code);
    const nonceMatch =
      submittedNonce.length === 0 ||
      timingSafeEqualsStr(submittedNonce, this.activePairing.offer.nonce);

    if (!codeMatch || !nonceMatch) {
      this.activePairing.failedAttempts += 1;
      if (this.activePairing.failedAttempts >= MAX_PAIRING_ATTEMPTS) {
        this.activePairing = null;
        this.emitStatusChanged();
        return {
          ok: false,
          status: 429,
          error: 'Nhập sai mã quá nhiều lần. Mã ghép đôi đã tự hủy — hãy tạo mã QR mới trên Desktop.'
        };
      }
      return {
        ok: false,
        status: 401,
        error: 'Mã ghép đôi 6 số không đúng.'
      };
    }

    // Valid! Consume single-use offer immediately
    const permissionMode = this.activePairing.offer.permissionMode;
    this.activePairing = null;

    const rawToken = crypto.randomBytes(32).toString('hex');
    const now = new Date().toISOString();
    const allowedPlatforms = new Set<CompanionDevicePlatform>([
      'ios',
      'ipados',
      'android',
      'web',
      'unknown'
    ]);
    const platform: CompanionDevicePlatform =
      body.platform && allowedPlatforms.has(body.platform) ? body.platform : 'unknown';
    const cleanName =
      typeof body.deviceName === 'string' && body.deviceName.trim().length > 0
        ? body.deviceName.trim().slice(0, 64)
        : platform === 'ios'
          ? 'iPhone Companion'
          : platform === 'ipados'
            ? 'iPad Companion'
            : platform === 'android'
              ? 'Android Companion'
              : 'Mobile Browser';

    const stored: StoredCompanionDevice = {
      id: `dev-${crypto.randomBytes(8).toString('hex')}`,
      deviceName: cleanName,
      platform,
      permissionMode,
      pairedAt: now,
      lastSeenAt: now,
      remoteIp: remoteIp?.replace(/^::ffff:/, ''),
      tokenHash: hashToken(rawToken)
    };

    this.state.devices.unshift(stored);
    if (this.state.devices.length > 20) {
      const evicted = this.state.devices.slice(20);
      this.state.devices = this.state.devices.slice(0, 20);
      for (const oldDev of evicted) {
        this.disconnectDeviceStreams(oldDev.id);
      }
    }
    this.persistState();

    const { tokenHash: _hash, ...publicDevice } = stored;
    this.emit({
      type: 'device_paired',
      device: publicDevice,
      status: this.getStatus()
    });
    return {
      ok: true,
      response: {
        ok: true,
        token: rawToken,
        device: publicDevice,
        hostName: os.hostname(),
        engineVersion: ENGINE_VERSION
      }
    };
  }

  public verifyDeviceToken(
    rawToken: string | undefined,
    remoteIp?: string
  ): CompanionPairedDevice | null {
    if (!rawToken || rawToken.trim().length < 32) return null;
    const candidateHash = hashToken(rawToken.trim());
    for (const dev of this.state.devices) {
      if (timingSafeEqualsStr(candidateHash, dev.tokenHash)) {
        const nowMs = Date.now();
        const prevSeenMs = Date.parse(dev.lastSeenAt) || 0;
        const cleanIp = remoteIp?.replace(/^::ffff:/, '');
        const ipChanged = Boolean(cleanIp && cleanIp !== dev.remoteIp);
        if (cleanIp) dev.remoteIp = cleanIp;
        dev.lastSeenAt = new Date(nowMs).toISOString();
        if (ipChanged || nowMs - this.lastSeenPersistAtMs > 15_000) {
          this.lastSeenPersistAtMs = nowMs;
          this.persistState();
        }
        const { tokenHash: _hash, ...publicDevice } = dev;
        if (ipChanged || nowMs - prevSeenMs > 10_000) {
          this.emit({ type: 'status_changed', status: this.getStatus() });
        }
        return publicDevice;
      }
    }
    return null;
  }

  public revokeDevice(deviceId: string): boolean {
    const before = this.state.devices.length;
    this.state.devices = this.state.devices.filter((d) => d.id !== deviceId);
    this.disconnectDeviceStreams(deviceId);
    if (this.state.devices.length !== before) {
      this.persistState();
      this.emit({
        type: 'device_revoked',
        deviceId,
        revokedCount: 1,
        status: this.getStatus()
      });
      return true;
    }
    return false;
  }

  public revokeAllDevices(): number {
    const count = this.state.devices.length;
    this.state.devices = [];
    this.activePairing = null;
    this.disconnectDeviceStreams();
    this.persistState();
    this.emit({
      type: 'device_revoked',
      revokedCount: count,
      status: this.getStatus()
    });
    return count;
  }

  private setCompanionCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (origin) {
      res.setHeader('Vary', 'Origin');
      if (isAllowedCompanionOrigin(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Content-Type, Authorization, X-Prism-Companion-Token'
        );
      }
    }
  }

  private sendCompanionJson(
    req: IncomingMessage,
    res: ServerResponse,
    statusCode: number,
    payload: unknown
  ): void {
    this.setCompanionCorsHeaders(req, res);
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(payload));
  }

  private async servePwaStatic(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string
  ): Promise<void> {
    const distDir = resolveCompanionDistDir();
    if (!distDir) {
      res.statusCode = 503;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        '<!doctype html><html><body style="font-family:system-ui;background:#090a0e;color:#f1f5f9;padding:32px"><h2>PrismReview Companion PWA chưa được build</h2><p>Chạy <code>pnpm --filter @prism/companion build</code> trên máy chủ Desktop rồi tải lại trang.</p></body></html>'
      );
      return;
    }

    const safeRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const normalized = path.normalize(safeRel).replace(/^(\.\.[/\\])+/, '');
    let targetPath = path.join(distDir, normalized);

    // Prevent path traversal outside distDir
    const relToDist = path.relative(distDir, targetPath);
    if (relToDist === '..' || relToDist.startsWith(`..${path.sep}`) || path.isAbsolute(relToDist)) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }

    if (!fsSync.existsSync(targetPath) || fsSync.statSync(targetPath).isDirectory()) {
      // SPA fallback to index.html for client-side routes
      targetPath = path.join(distDir, 'index.html');
    }

    try {
      const data = await fs.readFile(targetPath);
      const ext = path.extname(targetPath).toLowerCase();
      res.statusCode = 200;
      res.setHeader('Content-Type', MIME_TYPES[ext] ?? 'application/octet-stream');
      res.setHeader(
        'Cache-Control',
        ext === '.html' || ext === '.webmanifest' ? 'no-cache' : 'public, max-age=86400'
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.end(data);
    } catch {
      res.statusCode = 404;
      res.end('Not Found');
    }
  }

  private async handleBridgeRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : undefined;
    if (rawOrigin !== undefined && !isAllowedCompanionOrigin(rawOrigin)) {
      res.statusCode = 403;
      res.setHeader('Vary', 'Origin');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'Forbidden: Origin not allowed on Companion Bridge' }));
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://127.0.0.1:${this.actualPort}`);
    } catch {
      this.sendCompanionJson(req, res, 400, { error: 'Invalid request URL' });
      return;
    }
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    if (method === 'OPTIONS') {
      this.setCompanionCorsHeaders(req, res);
      res.statusCode = 204;
      res.end();
      return;
    }

    // Serve Companion PWA static assets for non-API routes
    if (!pathname.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        this.sendCompanionJson(req, res, 405, { error: 'Method Not Allowed' });
        return;
      }
      await this.servePwaStatic(req, res, pathname);
      return;
    }

    // Public liveness ping on bridge
    if (method === 'GET' && pathname === '/api/ping') {
      this.sendCompanionJson(req, res, 200, {
        ok: true,
        ts: Date.now(),
        companionBridge: true,
        hostName: os.hostname()
      });
      return;
    }

    // Public single-use pairing redemption endpoint
    if (method === 'POST' && pathname === '/api/companion/pair') {
      try {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of req) {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          total += buf.length;
          if (total > 16 * 1024) {
            this.sendCompanionJson(req, res, 413, { error: 'Payload too large' });
            return;
          }
          chunks.push(buf);
        }
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        const body = (raw ? JSON.parse(raw) : {}) as CompanionPairRequest;
        const result = this.redeemPairingOffer(body, req.socket.remoteAddress);
        if (!result.ok) {
          this.sendCompanionJson(req, res, result.status, { error: result.error });
          return;
        }
        this.sendCompanionJson(req, res, 200, result.response);
      } catch {
        this.sendCompanionJson(req, res, 400, { error: 'Invalid JSON pairing request' });
      }
      return;
    }

    // All other /api/* requests require a valid per-device Companion token
    const headerRaw = req.headers['x-prism-companion-token'];
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : undefined;
    // Only accept ?companionToken= on SSE GET routes (EventSource cannot set custom headers)
    const queryToken = isCompanionSseRoute(method, pathname)
      ? url.searchParams.get('companionToken') ?? undefined
      : undefined;
    const rawToken =
      (Array.isArray(headerRaw) ? headerRaw[0] : headerRaw) ??
      bearerToken ??
      queryToken ??
      undefined;

    const device = this.verifyDeviceToken(rawToken, req.socket.remoteAddress);
    if (!device) {
      this.sendCompanionJson(req, res, 401, {
        error: 'Thiếu hoặc sai token thiết bị Companion. Hãy quét lại mã QR trên PrismReview Desktop.'
      });
      return;
    }

    const effectiveMode = this.getEffectivePermissionMode(device);
    const effectiveDevice: CompanionPairedDevice = {
      ...device,
      permissionMode: effectiveMode
    };

    if (method === 'GET' && pathname === '/api/companion/verify') {
      this.sendCompanionJson(req, res, 200, {
        ok: true,
        hostName: os.hostname(),
        device: effectiveDevice,
        engineVersion: ENGINE_VERSION
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/companion/live') {
      this.setCompanionCorsHeaders(req, res);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const send = (ev: CompanionMobileSyncEvent) => {
        if (res.writableEnded || res.destroyed) return;
        res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      };
      send({ type: 'connected', ts: Date.now(), hostName: os.hostname() });
      const unsub = this.subscribeMobileSync(send);
      let cleaned = false;
      const ping = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          cleanupLive();
          return;
        }
        res.write(': ping\n\n');
      }, 25_000);
      ping.unref?.();
      const cleanupLive = () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(ping);
        unsub();
        this.liveClients.delete(res);
      };
      this.liveClients.set(res, { deviceId: effectiveDevice.id, cleanup: cleanupLive });
      req.on('close', cleanupLive);
      res.on('close', cleanupLive);
      return;
    }

    if (!isRouteAllowedForCompanion(method, pathname, effectiveMode)) {
      this.sendCompanionJson(req, res, 403, {
        error: `Hành động này (${method} ${pathname}) bị chặn ở chế độ Companion "${effectiveMode}".`
      });
      return;
    }

    // Track delegated SSE streams so revokeDevice / disable terminates them immediately too
    if (isCompanionSseRoute(method, pathname)) {
      const untrack = () => {
        this.liveClients.delete(res);
      };
      this.liveClients.set(res, { deviceId: effectiveDevice.id, cleanup: untrack });
      req.on('close', untrack);
      res.on('close', untrack);
    }

    // Delegate into the core Engine API handler with Companion CORS headers
    this.setCompanionCorsHeaders(req, res);
    await this.apiHandler(req, res, effectiveDevice);
  }
}
