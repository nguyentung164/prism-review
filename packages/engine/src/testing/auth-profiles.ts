import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from 'playwright-core';
import type {
  CaptureAuthProfileRequest,
  DetectedDevServer,
  VerificationAuthProfile,
} from '@prism/shared';
import {
  detectLocalChromiumExecutable,
  ensureWritableTmpDir,
} from './playwright-runner.js';

// ============================================================================
// Types & Constants
// ============================================================================

export interface PlaywrightStorageState {
  cookies: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    expires?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: 'Strict' | 'Lax' | 'None';
  }>;
  origins: Array<{
    origin: string;
    localStorage: Array<{ name: string; value: string }>;
  }>;
}

export interface AuthProfileStoreOptions {
  storageDir?: string;
}

interface EncryptedStoragePayload {
  iv: string;
  authTag: string;
  ciphertext: string;
}

interface StoredAuthProfileFile {
  version: 1;
  algorithm: 'aes-256-gcm';
  profile: VerificationAuthProfile;
  encrypted: EncryptedStoragePayload;
}

const DEFAULT_STORAGE_DIR = path.join(os.homedir(), '.prism-review', 'auth-profiles');
const MASTER_KEY_FILENAME = 'master.key';
const MASTER_KEY_BYTES = 32;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_AUTH_TAG_BYTES = 16;
const SAFE_PROFILE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const DEFAULT_DEV_SERVER_PORTS = [
  4200, 3000, 5173, 5174, 4201, 8080, 8000, 4000, 3001,
] as const;
const DEV_SERVER_PROBE_TIMEOUT_MS = 500;
const MAX_PROBE_BODY_BYTES = 65_536;

const CAPTURE_POLL_INTERVAL_MS = 750;
const CAPTURE_SETTLE_DELAY_MS = 800;

// ============================================================================
// Internal Storage & Cryptography Helpers
// ============================================================================

function resolveStorageDir(opts?: AuthProfileStoreOptions): string {
  const custom = opts?.storageDir?.trim();
  return custom ? path.resolve(custom) : DEFAULT_STORAGE_DIR;
}

function isValidProfileId(profileId: string): boolean {
  if (!profileId || profileId.includes('..')) return false;
  return SAFE_PROFILE_ID_RE.test(profileId);
}

function resolveProfileFilePath(storageDir: string, profileId: string): string {
  const resolvedDir = path.resolve(storageDir);
  const filePath = path.resolve(resolvedDir, `${profileId}.json`);
  if (!filePath.startsWith(resolvedDir + path.sep)) {
    throw new Error(`Invalid auth profile id: "${profileId}"`);
  }
  return filePath;
}

function normalizeRepoPath(repoPath: string): string {
  const trimmed = repoPath.trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(/[\\/]+$/, '');
  return stripped || trimmed;
}

function repoPathsMatch(a: string, b: string): boolean {
  const na = normalizeRepoPath(a);
  const nb = normalizeRepoPath(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  return path.resolve(na) === path.resolve(nb);
}

function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    // Redact embedded credentials, query string secrets, and fragments BEFORE persisting to disk
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    const cleanedPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanedPath}`;
  } catch {
    return trimmed
      .replace(/[?#].*$/, '')
      .replace(/^(https?:\/\/)[^/@\s]+@/i, '$1')
      .replace(/\/+$/, '');
  }
}

function normalizeStorageState(raw: unknown): PlaywrightStorageState {
  if (!raw || typeof raw !== 'object') {
    return { cookies: [], origins: [] };
  }
  const obj = raw as { cookies?: unknown; origins?: unknown };

  const cookies: PlaywrightStorageState['cookies'] = Array.isArray(obj.cookies)
    ? obj.cookies
        .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
        .map((c) => {
          const entry: PlaywrightStorageState['cookies'][number] = {
            name: String(c.name ?? ''),
            value: String(c.value ?? ''),
            domain: String(c.domain ?? ''),
            path: String(c.path ?? '/'),
          };
          if (typeof c.expires === 'number' && Number.isFinite(c.expires)) {
            entry.expires = c.expires;
          }
          if (typeof c.httpOnly === 'boolean') {
            entry.httpOnly = c.httpOnly;
          }
          if (typeof c.secure === 'boolean') {
            entry.secure = c.secure;
          }
          if (c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None') {
            entry.sameSite = c.sameSite;
          }
          return entry;
        })
    : [];

  const origins: PlaywrightStorageState['origins'] = Array.isArray(obj.origins)
    ? obj.origins
        .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
        .map((o) => ({
          origin: String(o.origin ?? ''),
          localStorage: Array.isArray(o.localStorage)
            ? o.localStorage
                .filter((item): item is Record<string, unknown> =>
                  Boolean(item && typeof item === 'object'),
                )
                .map((item) => ({
                  name: String(item.name ?? ''),
                  value: String(item.value ?? ''),
                }))
            : [],
        }))
    : [];

  return { cookies, origins };
}

async function ensureStorageDir(storageDir: string): Promise<void> {
  await fs.mkdir(storageDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await fs.chmod(storageDir, 0o700).catch(() => {});
  }
}

function parseMasterKeyBuffer(raw: Buffer): Buffer {
  if (raw.length === MASTER_KEY_BYTES) {
    return raw;
  }
  const trimmed = raw.toString('utf8').trim();
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  if (raw.length === 0) {
    throw new Error('Auth profile master key file is empty');
  }
  return crypto.createHash('sha256').update(raw).digest();
}

async function readMasterKey(storageDir: string): Promise<Buffer> {
  const keyPath = path.join(storageDir, MASTER_KEY_FILENAME);
  const raw = await fs.readFile(keyPath);
  return parseMasterKeyBuffer(raw);
}

async function getOrCreateMasterKey(storageDir: string): Promise<Buffer> {
  await ensureStorageDir(storageDir);
  const keyPath = path.join(storageDir, MASTER_KEY_FILENAME);

  try {
    const existing = await fs.readFile(keyPath);
    if (process.platform !== 'win32') {
      await fs.chmod(keyPath, 0o600).catch(() => {});
    }
    return parseMasterKeyBuffer(existing);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  // Derive a 32-byte local key using random entropy + HKDF-SHA256
  const seed = crypto.randomBytes(MASTER_KEY_BYTES);
  const salt = crypto.randomBytes(16);
  const derivedKey = Buffer.from(
    crypto.hkdfSync('sha256', seed, salt, 'prism-review-auth-profiles-v1', MASTER_KEY_BYTES),
  );

  try {
    await fs.writeFile(keyPath, derivedKey, { flag: 'wx', mode: 0o600 });
    if (process.platform !== 'win32') {
      await fs.chmod(keyPath, 0o600).catch(() => {});
    }
    return derivedKey;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      // Another concurrent call created master.key first — use it
      return readMasterKey(storageDir);
    }
    throw err;
  }
}

function encryptStorageState(
  storageState: PlaywrightStorageState,
  masterKey: Buffer,
  profileId: string,
): EncryptedStoragePayload {
  const iv = crypto.randomBytes(AES_GCM_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv, {
    authTagLength: AES_GCM_AUTH_TAG_BYTES,
  });
  cipher.setAAD(Buffer.from(profileId, 'utf8'));

  const plaintext = Buffer.from(JSON.stringify(storageState), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function decryptStorageState(
  encrypted: EncryptedStoragePayload,
  masterKey: Buffer,
  profileId: string,
): PlaywrightStorageState {
  const iv = Buffer.from(encrypted.iv, 'base64');
  const authTag = Buffer.from(encrypted.authTag, 'base64');
  const ciphertext = Buffer.from(encrypted.ciphertext, 'base64');

  if (iv.length !== AES_GCM_IV_BYTES) {
    throw new Error(`Invalid AES-256-GCM IV length (${iv.length} bytes)`);
  }
  if (authTag.length !== AES_GCM_AUTH_TAG_BYTES) {
    throw new Error(`Invalid AES-256-GCM authTag length (${authTag.length} bytes)`);
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, iv, {
    authTagLength: AES_GCM_AUTH_TAG_BYTES,
  });
  decipher.setAAD(Buffer.from(profileId, 'utf8'));
  decipher.setAuthTag(authTag);

  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return normalizeStorageState(JSON.parse(plaintext) as unknown);
}

async function writeFileAtomicSecure(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  const tmpName = `.${path.basename(filePath)}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);

  try {
    await fs.writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      await fs.chmod(tmpPath, 0o600).catch(() => {});
    }
    await fs.rename(tmpPath, filePath);
    if (process.platform !== 'win32') {
      await fs.chmod(filePath, 0o600).catch(() => {});
    }
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function isStoredAuthProfileFile(value: unknown): value is StoredAuthProfileFile {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<StoredAuthProfileFile>;
  if (record.version !== 1 || record.algorithm !== 'aes-256-gcm') return false;
  if (!record.profile || typeof record.profile !== 'object') return false;
  if (typeof record.profile.id !== 'string' || !record.profile.id) return false;
  if (typeof record.profile.repoPath !== 'string') return false;
  if (typeof record.profile.name !== 'string') return false;
  if (typeof record.profile.role !== 'string') return false;
  if (typeof record.profile.baseUrl !== 'string') return false;
  if (!record.encrypted || typeof record.encrypted !== 'object') return false;
  if (
    typeof record.encrypted.iv !== 'string' ||
    typeof record.encrypted.authTag !== 'string' ||
    typeof record.encrypted.ciphertext !== 'string'
  ) {
    return false;
  }
  return true;
}

// ============================================================================
// 1. Encrypted Playwright storageState Profile Store
// ============================================================================

export async function listAuthProfiles(
  repoPath?: string,
  opts?: AuthProfileStoreOptions,
): Promise<VerificationAuthProfile[]> {
  const storageDir = resolveStorageDir(opts);

  let entries: string[];
  try {
    entries = await fs.readdir(storageDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }

  const profiles: VerificationAuthProfile[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json') || entry.startsWith('.')) continue;
    const filePath = path.join(storageDir, entry);
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!isStoredAuthProfileFile(parsed)) continue;
      if (repoPath && repoPath.trim() && !repoPathsMatch(parsed.profile.repoPath, repoPath)) {
        continue;
      }
      profiles.push(parsed.profile);
    } catch {
      // Skip corrupted or partially unrelated JSON files gracefully
    }
  }

  profiles.sort((a, b) => {
    const timeDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return a.name.localeCompare(b.name);
  });

  return profiles;
}

export async function saveAuthProfile(
  input: {
    repoPath: string;
    name: string;
    role?: string;
    baseUrl: string;
    storageState: PlaywrightStorageState;
    id?: string;
  },
  opts?: AuthProfileStoreOptions,
): Promise<VerificationAuthProfile> {
  const repoPath = normalizeRepoPath(input.repoPath);
  if (!repoPath) {
    throw new Error('repoPath is required to save an auth profile');
  }
  const name = input.name.trim();
  if (!name) {
    throw new Error('name is required to save an auth profile');
  }

  const id = input.id?.trim() || `auth-${crypto.randomUUID()}`;
  if (!isValidProfileId(id)) {
    throw new Error(
      `Invalid auth profile id "${id}": must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/ without ".."`,
    );
  }

  const storageDir = resolveStorageDir(opts);
  const masterKey = await getOrCreateMasterKey(storageDir);
  const filePath = resolveProfileFilePath(storageDir, id);

  const now = new Date().toISOString();
  let createdAt = now;
  try {
    const existingRaw = await fs.readFile(filePath, 'utf8');
    const existing = JSON.parse(existingRaw) as unknown;
    if (isStoredAuthProfileFile(existing) && existing.profile.createdAt) {
      createdAt = existing.profile.createdAt;
    }
  } catch {
    // New profile or unreadable prior record
  }

  const normalizedState = normalizeStorageState(input.storageState);
  const profile: VerificationAuthProfile = {
    id,
    repoPath,
    name,
    role: input.role?.trim() || 'user',
    baseUrl: normalizeBaseUrl(input.baseUrl),
    cookieCount: normalizedState.cookies.length,
    originCount: normalizedState.origins.length,
    createdAt,
    updatedAt: now,
  };

  const encrypted = encryptStorageState(normalizedState, masterKey, profile.id);
  const record: StoredAuthProfileFile = {
    version: 1,
    algorithm: 'aes-256-gcm',
    profile,
    encrypted,
  };

  await writeFileAtomicSecure(filePath, `${JSON.stringify(record, null, 2)}\n`);
  return profile;
}

export async function loadAuthStorageState(
  profileId: string,
  opts?: AuthProfileStoreOptions,
): Promise<{ profile: VerificationAuthProfile; storageState: PlaywrightStorageState } | null> {
  const trimmedId = profileId.trim();
  if (!isValidProfileId(trimmedId)) {
    return null;
  }

  const storageDir = resolveStorageDir(opts);
  const filePath = resolveProfileFilePath(storageDir, trimmedId);

  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }

  const parsed = JSON.parse(raw) as unknown;
  if (!isStoredAuthProfileFile(parsed)) {
    throw new Error(`Auth profile file "${trimmedId}" has an invalid format`);
  }

  const masterKey = await readMasterKey(storageDir);
  const storageState = decryptStorageState(parsed.encrypted, masterKey, parsed.profile.id);
  return {
    profile: parsed.profile,
    storageState,
  };
}

export async function deleteAuthProfile(
  profileId: string,
  opts?: AuthProfileStoreOptions,
): Promise<boolean> {
  const trimmedId = profileId.trim();
  if (!isValidProfileId(trimmedId)) {
    return false;
  }

  const storageDir = resolveStorageDir(opts);
  const filePath = resolveProfileFilePath(storageDir, trimmedId);

  try {
    await fs.unlink(filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

// ============================================================================
// 2. Local / Private LAN URL Safety Validation & Interactive Auth Capture
// ============================================================================

function isPrivateOrLoopbackIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
    nums.push(n);
  }
  const [a, b, c, d] = nums;
  // Loopback: 127.0.0.0/8
  if (a === 127) return true;
  // Private LAN (RFC 1918): 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  // Explicitly block Alibaba Cloud IMDS IP inside CGNAT range
  if (a === 100 && b === 100 && c === 100 && d === 200) return false;
  // Tailscale / CGNAT private range: 100.64.0.0/10
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function extractMappedIpv4FromIpv6(bareIpv6: string): string | null {
  const lower = bareIpv6.toLowerCase();
  if (!lower.startsWith('::ffff:')) return null;
  const tail = lower.slice('::ffff:'.length);
  if (tail.includes('.')) {
    return tail;
  }
  // Node URL canonicalizes ::ffff:127.0.0.1 -> ::ffff:7f00:1
  const hexParts = tail.split(':');
  if (hexParts.length !== 2) return null;
  if (!/^[0-9a-f]{1,4}$/.test(hexParts[0]) || !/^[0-9a-f]{1,4}$/.test(hexParts[1])) {
    return null;
  }
  const hi = Number.parseInt(hexParts[0], 16);
  const lo = Number.parseInt(hexParts[1], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isLoopbackOrPrivateLanHost(hostname: string): boolean {
  const bare = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!bare) return false;

  // Loopback hostnames
  if (bare === 'localhost' || bare.endsWith('.localhost')) {
    return true;
  }

  // mDNS local LAN hostnames (e.g. devbox.local)
  if (bare.endsWith('.local') && bare.length > '.local'.length) {
    return true;
  }

  // IPv4 loopback & private LAN ranges
  if (isPrivateOrLoopbackIpv4(bare)) {
    return true;
  }

  // IPv6 loopback (::1), IPv4-mapped IPv6, and ULA private LAN (fc00::/7)
  if (bare === '::1') {
    return true;
  }
  const mappedIpv4 = extractMappedIpv4FromIpv6(bare);
  if (mappedIpv4) {
    return isPrivateOrLoopbackIpv4(mappedIpv4);
  }
  if (bare.includes(':') && /^f[cd][0-9a-f]{0,2}:/i.test(bare)) {
    return true;
  }

  return false;
}

/**
 * Strictly loopback-only host check for self-signed local HTTPS dev servers.
 * NEVER matches RFC1918 LAN, mDNS `.local`, CGNAT, or public hosts.
 */
function isLoopbackOnlyHostname(hostname: string): boolean {
  const bare = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1' || bare === '0:0:0:0:0:0:0:1';
}

function validateLoginUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('loginUrl is required');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid loginUrl "${rawUrl}": must be a valid http(s) URL`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported loginUrl protocol "${parsed.protocol}": only http: and https: are allowed`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error(
      'Refusing loginUrl with embedded URL credentials; sign in interactively in the browser window instead',
    );
  }

  if (!isLoopbackOrPrivateLanHost(parsed.hostname)) {
    throw new Error(
      `Refusing to launch interactive auth capture for non-local host "${parsed.hostname}": only loopback and private LAN hosts are allowed`,
    );
  }

  return parsed;
}

function normalizeNavigationKey(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/';
    const cleanHash = parsed.hash ? parsed.hash.replace(/\/+$/, '') : '';
    return `${parsed.origin}${cleanPath}${cleanHash}`;
  } catch {
    return null;
  }
}

function hasCapturedAuthMaterial(state: PlaywrightStorageState): boolean {
  if (state.cookies.length > 0) return true;
  return state.origins.some((origin) => origin.localStorage.length > 0);
}

function looksLikeAuthRoute(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const combined = `${parsed.pathname}${parsed.hash}`.toLowerCase();
    return /\/(?:login|log-in|signin|sign-in|auth|oauth|sso|authenticate)\b/.test(combined);
  } catch {
    return false;
  }
}

export async function captureAuthProfileInteractive(
  req: CaptureAuthProfileRequest,
  opts?: AuthProfileStoreOptions,
): Promise<VerificationAuthProfile> {
  const repoPath = normalizeRepoPath(req.repoPath);
  if (!repoPath) {
    throw new Error('repoPath is required for interactive auth capture');
  }
  const name = req.name.trim();
  if (!name) {
    throw new Error('name is required for interactive auth capture');
  }

  const parsedLoginUrl = validateLoginUrl(req.loginUrl);
  const rawTimeout =
    typeof req.timeoutSeconds === 'number' && Number.isFinite(req.timeoutSeconds)
      ? req.timeoutSeconds
      : 120;
  const timeoutSeconds = Math.min(300, Math.max(15, rawTimeout));
  const timeoutMs = timeoutSeconds * 1000;

  const safeTmpDir = ensureWritableTmpDir();
  const detectedBrowser = await detectLocalChromiumExecutable();

  let browser: Browser | null = null;

  try {
    browser = await chromium.launch({
      headless: false,
      ...(detectedBrowser.executablePath
        ? { executablePath: detectedBrowser.executablePath }
        : {}),
      env: { ...process.env, TMPDIR: safeTmpDir },
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });

    const allowLoopbackSelfSigned =
      parsedLoginUrl.protocol === 'https:' && isLoopbackOnlyHostname(parsedLoginUrl.hostname);
    const context: BrowserContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      ...(allowLoopbackSelfSigned ? { ignoreHTTPSErrors: true } : {}),
    });
    const page: Page = await context.newPage();

    let latestState: PlaywrightStorageState = { cookies: [], origins: [] };
    let snapshotInFlight: Promise<PlaywrightStorageState> | null = null;
    let isContextClosed = false;

    const captureSnapshot = async (): Promise<PlaywrightStorageState> => {
      if (isContextClosed) return latestState;
      if (snapshotInFlight) return snapshotInFlight;
      snapshotInFlight = (async () => {
        try {
          const rawState = await context.storageState();
          const normalized = normalizeStorageState(rawState);
          // Avoid overwriting a previously captured non-empty session with an empty one if closing
          if (hasCapturedAuthMaterial(normalized) || !hasCapturedAuthMaterial(latestState)) {
            latestState = normalized;
          }
        } catch {
          // Context/page may have already started closing; preserve latest snapshot
        } finally {
          snapshotInFlight = null;
        }
        return latestState;
      })();
      return snapshotInFlight;
    };

    const loginKeys = new Set<string>();
    const initialLoginKey = normalizeNavigationKey(parsedLoginUrl.toString());
    if (initialLoginKey) {
      loginKeys.add(initialLoginKey);
    }

    await page.goto(parsedLoginUrl.toString(), {
      waitUntil: 'domcontentloaded',
      timeout: Math.min(30_000, timeoutMs),
    });

    // Record immediate redirect to an auth page (e.g. "/" -> "/login") as still on login URL
    const postGotoUrl = page.url();
    const postGotoKey = normalizeNavigationKey(postGotoUrl);
    if (postGotoKey && (postGotoKey === initialLoginKey || looksLikeAuthRoute(postGotoUrl))) {
      loginKeys.add(postGotoKey);
    }

    await captureSnapshot();

    const captureOutcome = await new Promise<'navigated-with-auth' | 'closed' | 'timeout'>(
      (resolve) => {
        let settled = false;
        let pollTimer: ReturnType<typeof setInterval> | null = null;
        let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
        let settleTimer: ReturnType<typeof setTimeout> | null = null;

        const finish = (reason: 'navigated-with-auth' | 'closed' | 'timeout'): void => {
          if (settled) return;
          settled = true;
          if (pollTimer) clearInterval(pollTimer);
          if (timeoutTimer) clearTimeout(timeoutTimer);
          if (settleTimer) clearTimeout(settleTimer);
          resolve(reason);
        };

        const evaluateProgress = async (): Promise<void> => {
          if (settled || isContextClosed) return;
          const state = await captureSnapshot();
          if (settled || isContextClosed) return;

          const currentUrl = page.isClosed() ? '' : page.url();
          const currentKey = normalizeNavigationKey(currentUrl);
          const navigatedAway = Boolean(currentKey && !loginKeys.has(currentKey));

          if (navigatedAway && hasCapturedAuthMaterial(state)) {
            if (!settleTimer) {
              settleTimer = setTimeout(() => {
                void captureSnapshot().finally(() => finish('navigated-with-auth'));
              }, CAPTURE_SETTLE_DELAY_MS);
            }
          }
        };

        const handleClose = (): void => {
          void captureSnapshot().finally(() => {
            isContextClosed = true;
            finish('closed');
          });
        };

        page.on('framenavigated', (frame) => {
          if (frame === page.mainFrame()) {
            void evaluateProgress();
          }
        });
        page.on('load', () => {
          void evaluateProgress();
        });
        context.on('page', (popupPage) => {
          popupPage.on('load', () => {
            void captureSnapshot();
          });
          popupPage.on('close', () => {
            void evaluateProgress();
          });
        });

        page.on('close', handleClose);
        context.on('close', handleClose);
        browser?.on('disconnected', () => {
          isContextClosed = true;
          finish('closed');
        });

        pollTimer = setInterval(() => {
          void evaluateProgress();
        }, CAPTURE_POLL_INTERVAL_MS);

        timeoutTimer = setTimeout(() => {
          void captureSnapshot().finally(() => finish('timeout'));
        }, timeoutMs);
      },
    );

    if (captureOutcome === 'timeout' && !hasCapturedAuthMaterial(latestState)) {
      throw new Error(
        `Interactive auth capture timed out after ${timeoutSeconds}s without capturing cookies or localStorage`,
      );
    }

    return await saveAuthProfile(
      {
        repoPath,
        name,
        role: req.role,
        baseUrl: parsedLoginUrl.origin,
        storageState: latestState,
      },
      opts,
    );
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

// ============================================================================
// 3. Smart Local Dev-Server Auto-Detector
// ============================================================================

function decodeBasicHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;|&#x27;/gi, "'");
}

function extractHtmlTitle(body: string): string | undefined {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body);
  if (!match) return undefined;
  const cleaned = decodeBasicHtmlEntities(match[1]).replace(/\s+/g, ' ').trim();
  return cleaned || undefined;
}

function isJsonText(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed) return false;
  const first = trimmed[0];
  if (first !== '{' && first !== '[') return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

function detectFrameworkFromResponse(
  body: string,
  contentType: string,
  poweredBy: string,
): NonNullable<DetectedDevServer['framework']> {
  const lowerContentType = contentType.toLowerCase();

  if (lowerContentType.includes('application/json') || lowerContentType.includes('+json')) {
    return 'node';
  }

  if (/\bng-version\b/i.test(body) || /\bapp-root\b/i.test(body)) {
    return 'angular';
  }

  if (
    /__NEXT_DATA__/.test(body) ||
    /\/_next\/static\//.test(body) ||
    /next\.js/i.test(poweredBy)
  ) {
    return 'next';
  }

  if (/\/@vite\/client/i.test(body)) {
    return 'vite';
  }

  if (
    /\bdata-reactroot\b/i.test(body) ||
    /\bid\s*=\s*["']root["']/i.test(body) ||
    /#root\b/i.test(body)
  ) {
    return 'react';
  }

  if (/\bdata-v-[a-z0-9_-]*/i.test(body)) {
    return 'vue';
  }

  if (isJsonText(body)) {
    return 'node';
  }

  if (/\b(?:express|nestjs|fastify|koa)\b/i.test(poweredBy)) {
    return 'node';
  }

  return 'generic';
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return '';
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - totalBytes;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        totalBytes += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } catch {
    // Ignore abort/stream errors after partial read
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) return '';
  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

function isPlainHttpToHttpsPortError(status: number, body: string): boolean {
  if (status !== 400) return false;
  return /plain\s+http.*https|sent\s+to\s+https\s+port|http\s+request.*https\s+port|use\s+https/i.test(
    body,
  );
}

function isConnectionRefusedError(err: unknown): boolean {
  const record = err as { code?: unknown; cause?: { code?: unknown } } | null | undefined;
  const code =
    typeof record?.cause?.code === 'string'
      ? record.cause.code
      : typeof record?.code === 'string'
        ? record.code
        : '';
  return code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH';
}

/**
 * Probes a self-signed HTTPS dev server strictly on loopback `127.0.0.1:<port>`.
 * Uses Node `https.request` with `rejectUnauthorized: false` scoped solely to loopback `127.0.0.1`
 * and never follows redirects (`https.request` does not auto-follow 3xx).
 */
async function probeLoopbackSelfSignedHttpsDevServer(
  port: number,
  timeoutMs: number,
): Promise<DetectedDevServer | null> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const effectiveTimeout = Math.max(150, timeoutMs);
  const url = `https://127.0.0.1:${port}`;
  const startedAt = performance.now();

  return new Promise<DetectedDevServer | null>((resolve) => {
    let settled = false;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (val: DetectedDevServer | null): void => {
      if (settled) return;
      settled = true;
      if (hardTimer) clearTimeout(hardTimer);
      resolve(val);
    };

    const req = https.request(
      {
        protocol: 'https:',
        hostname: '127.0.0.1',
        port,
        path: '/',
        method: 'GET',
        rejectUnauthorized: false,
        agent: false,
        timeout: effectiveTimeout,
        headers: {
          Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
          Connection: 'close',
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode < 100 || statusCode >= 600) {
          res.resume();
          finish(null);
          return;
        }
        const rawContentType = res.headers['content-type'];
        const contentType = Array.isArray(rawContentType)
          ? rawContentType.join(', ')
          : (rawContentType ?? '');
        const rawPoweredBy = res.headers['x-powered-by'];
        const poweredBy = Array.isArray(rawPoweredBy)
          ? rawPoweredBy.join(', ')
          : (rawPoweredBy ?? '');

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let finalized = false;

        const completeFromChunks = (): void => {
          if (finalized) return;
          finalized = true;
          const body = chunks.length > 0 ? Buffer.concat(chunks, totalBytes).toString('utf8') : '';
          const responsiveMs = Math.max(0, Math.round(performance.now() - startedAt));
          const framework = detectFrameworkFromResponse(body, contentType, poweredBy);
          const title = extractHtmlTitle(body);
          finish({
            url,
            port,
            framework,
            statusCode,
            ...(title ? { title } : {}),
            responsiveMs,
          });
        };

        res.on('data', (chunk: Buffer | string) => {
          if (finalized) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const remaining = MAX_PROBE_BODY_BYTES - totalBytes;
          if (remaining <= 0) {
            res.destroy();
            completeFromChunks();
            return;
          }
          if (buf.byteLength >= remaining) {
            chunks.push(buf.subarray(0, remaining));
            totalBytes += remaining;
            res.destroy();
            completeFromChunks();
            return;
          }
          chunks.push(buf);
          totalBytes += buf.byteLength;
        });

        res.on('end', completeFromChunks);
        res.on('close', completeFromChunks);
        res.on('error', () => finish(null));
      },
    );

    hardTimer = setTimeout(() => {
      req.destroy();
      finish(null);
    }, effectiveTimeout);

    req.on('timeout', () => {
      req.destroy();
      finish(null);
    });
    req.on('error', () => {
      finish(null);
    });
    req.end();
  });
}

async function probeDevServerPort(port: number): Promise<DetectedDevServer | null> {
  const url = `http://127.0.0.1:${port}`;
  const startedAt = performance.now();

  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(DEV_SERVER_PROBE_TIMEOUT_MS),
      headers: {
        Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
      },
    });

    const contentType = response.headers.get('content-type') ?? '';
    const poweredBy = response.headers.get('x-powered-by') ?? '';
    const body = await readBoundedResponseText(response, MAX_PROBE_BODY_BYTES);
    const responsiveMs = Math.max(0, Math.round(performance.now() - startedAt));

    if (isPlainHttpToHttpsPortError(response.status, body)) {
      const remainingMs = Math.max(250, DEV_SERVER_PROBE_TIMEOUT_MS - responsiveMs);
      const httpsDetected = await probeLoopbackSelfSignedHttpsDevServer(port, remainingMs);
      if (httpsDetected) return httpsDetected;
    }

    const framework = detectFrameworkFromResponse(body, contentType, poweredBy);
    const title = extractHtmlTitle(body);

    return {
      url,
      port,
      framework,
      statusCode: response.status,
      ...(title ? { title } : {}),
      responsiveMs,
    };
  } catch (err) {
    // Nothing is listening on this port — return immediately without an HTTPS retry
    if (isConnectionRefusedError(err)) {
      return null;
    }
    // Plain HTTP probe against a local self-signed HTTPS dev server (e.g. `ng serve --ssl`,
    // `vite --https`) typically closes/resets the socket — retry via loopback-only HTTPS probe.
    const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
    const remainingMs = Math.max(250, DEV_SERVER_PROBE_TIMEOUT_MS - elapsedMs);
    return probeLoopbackSelfSignedHttpsDevServer(port, remainingMs);
  }
}

export async function detectRunningDevServers(
  extraPorts?: number[],
): Promise<DetectedDevServer[]> {
  const candidatePorts: number[] = [];
  const preferenceIndex = new Map<number, number>();

  for (const rawPort of [...DEFAULT_DEV_SERVER_PORTS, ...(extraPorts ?? [])]) {
    if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) continue;
    if (preferenceIndex.has(rawPort)) continue;
    preferenceIndex.set(rawPort, candidatePorts.length);
    candidatePorts.push(rawPort);
  }

  const results = await Promise.all(candidatePorts.map((port) => probeDevServerPort(port)));
  const detected = results.filter((item): item is DetectedDevServer => item !== null);

  detected.sort((a, b) => {
    const idxA = preferenceIndex.get(a.port) ?? Number.MAX_SAFE_INTEGER;
    const idxB = preferenceIndex.get(b.port) ?? Number.MAX_SAFE_INTEGER;
    return idxA - idxB;
  });

  return detected;
}
