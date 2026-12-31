import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync, { constants as fsConstants } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type ConsoleMessage,
  type Page,
  type Request,
  type Response,
  type Route,
} from 'playwright-core';
import type {
  AngularUnit,
  BlastRadiusCaller,
  Finding,
  ParsedFileDiff,
  PrRuntimeVerificationRun,
  PrTestCase,
  PrTestCaseAssertion,
  PrTestCaseResult,
  PrTestCaseStep,
  PrTestPlan,
  ReviewRun,
  RunPrVerificationRequest,
  RuntimeDiagnosticEvent,
  RuntimeStepTrace,
  SelfHealingProposal,
  SelfHealingStrategy,
} from '@prism/shared';
import { isCompilerTestFile } from '../analyzer/compiler-check.js';
import { API_ROUTE_PATTERN, STATIC_ASSET_PATTERN } from './api-observation.js';
import { loadAuthStorageState } from './auth-profiles.js';
import { findSpecFileMatchForSelector, hasSemanticActionConflict } from './self-healer.js';

function isAllowedApiHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) {
    return true;
  }
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

// ============================================================================
// Constants & Internal Types
// ============================================================================

const MAX_TEST_CASES = 10;
const LIVE_PROBE_TIMEOUT_MS = 1500;
const LIVE_STEP_TIMEOUT_MS = 15000;
const SANDBOX_STEP_TIMEOUT_MS = 220;
const SANDBOX_CONCURRENCY = 4;
const LIVE_CONCURRENCY = 2;
const DEFAULT_VIEWPORT = { width: 1280, height: 760 };

export interface DetectedChromiumExecutable {
  name: string;
  executablePath?: string;
}

interface CandidateBrowserPath {
  name: string;
  executablePath: string;
}

interface RenamedTestIdHint {
  oldId: string;
  newId: string;
  attrName: 'data-testid' | 'data-test' | 'data-cy';
  filePath: string;
  line: number;
}

interface DomCandidate {
  tag: string;
  testId: string;
  testIdAttr: string;
  ariaLabel: string;
  role: string;
  text: string;
  id: string;
  name: string;
  placeholder: string;
  className: string;
  inputType: string;
  isFillable: boolean;
  isClickable: boolean;
}

interface ExtractedControl {
  kind: 'button' | 'input' | 'select' | 'textarea' | 'link' | 'heading' | 'region';
  label: string;
  testId?: string;
  testIdAttr?: 'data-testid' | 'data-test' | 'data-cy';
  ariaLabel?: string;
  id?: string;
  name?: string;
  placeholder?: string;
  inputType?: string;
  className?: string;
  href?: string;
  renamedFrom?: string;
}

interface RuntimeHazard {
  kind: 'console-error' | 'page-error' | 'network-error';
  code?: string;
  message: string;
  filePath?: string;
  line?: number;
  statusCode?: number;
  url?: string;
}

type RootCauseLayer = NonNullable<PrTestCaseResult['rootCause']>['layer'];

// ============================================================================
// 1. Zero-Download Local Browser Auto-Detection & Writable TMPDIR Guard
// ============================================================================

function isWritableDirectorySync(dirPath: string): boolean {
  if (!dirPath || !dirPath.trim()) return false;
  try {
    const stat = fsSync.statSync(dirPath);
    if (!stat.isDirectory()) return false;
    const mode =
      process.platform === 'win32'
        ? fsConstants.R_OK | fsConstants.W_OK
        : fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK;
    fsSync.accessSync(dirPath, mode);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ensures `process.env.TMPDIR` / `os.tmpdir()` points to an existing, writable directory
 * before calling `chromium.launch(...)`. Long-lived daemons on macOS/Linux frequently inherit
 * a session `TMPDIR` that was deleted after the parent shell exited, causing Playwright to
 * crash with `ENOENT: mkdtemp '.../playwright-artifacts-...'`.
 */
export function ensureWritableTmpDir(): string {
  const currentTmp = process.env.TMPDIR?.trim() || os.tmpdir();
  if (isWritableDirectorySync(currentTmp)) {
    return currentTmp;
  }

  // Try recreating the configured temp directory if possible
  if (currentTmp) {
    try {
      fsSync.mkdirSync(currentTmp, { recursive: true });
      if (isWritableDirectorySync(currentTmp)) {
        process.env.TMPDIR = currentTmp;
        return currentTmp;
      }
    } catch {
      // Fall through to system /tmp or user-owned fallback
    }
  }

  if (process.platform !== 'win32' && isWritableDirectorySync('/tmp')) {
    process.env.TMPDIR = '/tmp';
    return '/tmp';
  }

  const homeFallback = path.join(os.homedir(), '.prism-review', 'tmp');
  try {
    fsSync.mkdirSync(homeFallback, { recursive: true });
    if (isWritableDirectorySync(homeFallback)) {
      process.env.TMPDIR = homeFallback;
      return homeFallback;
    }
  } catch {
    // Ignore and return os.tmpdir()
  }

  const finalDir = process.platform !== 'win32' ? '/tmp' : os.tmpdir();
  process.env.TMPDIR = finalDir;
  return finalDir;
}

async function isExecutableAccessible(filePath: string): Promise<boolean> {
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  try {
    const mode = process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK;
    await fs.access(trimmed, mode);
    const stat = await fs.stat(trimmed);
    return stat.isFile();
  } catch {
    return false;
  }
}

function inferBrowserNameFromPath(executablePath: string): string {
  const lower = executablePath.toLowerCase();
  if (lower.includes('brave')) return 'Brave Browser';
  if (lower.includes('edge') || lower.includes('msedge')) return 'Microsoft Edge';
  if (lower.includes('chromium')) return 'Chromium';
  if (lower.includes('chrome')) return 'Google Chrome';
  return `Chromium (${path.basename(executablePath)})`;
}

function buildBrowserSearchCandidates(): CandidateBrowserPath[] {
  const candidates: CandidateBrowserPath[] = [];

  for (const envPath of [
    process.env.PRISM_CHROME_PATH?.trim(),
    process.env.CHROME_PATH?.trim(),
    process.env.CHROMIUM_PATH?.trim(),
  ]) {
    if (envPath) {
      candidates.push({
        name: inferBrowserNameFromPath(envPath),
        executablePath: envPath,
      });
    }
  }

  // macOS standard locations
  candidates.push(
    {
      name: 'Google Chrome',
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    },
    {
      name: 'Chromium',
      executablePath: '/Applications/Chromium.app/Contents/MacOS/Chromium',
    },
    {
      name: 'Brave Browser',
      executablePath: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    },
    {
      name: 'Microsoft Edge',
      executablePath: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    },
  );

  // Linux standard locations
  candidates.push(
    { name: 'Google Chrome', executablePath: '/usr/bin/google-chrome' },
    { name: 'Google Chrome', executablePath: '/usr/bin/google-chrome-stable' },
    { name: 'Chromium', executablePath: '/usr/bin/chromium' },
    { name: 'Chromium', executablePath: '/usr/bin/chromium-browser' },
    { name: 'Brave Browser', executablePath: '/usr/bin/brave-browser' },
    { name: 'Microsoft Edge', executablePath: '/usr/bin/microsoft-edge' },
  );

  // Windows standard locations
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim();
    candidates.push(
      {
        name: 'Google Chrome',
        executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      },
      {
        name: 'Google Chrome',
        executablePath: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      },
    );
    if (localAppData) {
      candidates.push({
        name: 'Google Chrome',
        executablePath: path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      });
    }
    candidates.push(
      {
        name: 'Microsoft Edge',
        executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      },
      {
        name: 'Microsoft Edge',
        executablePath: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      },
      {
        name: 'Brave Browser',
        executablePath: 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
      },
    );
  }

  return candidates;
}

export async function detectLocalChromiumExecutable(): Promise<DetectedChromiumExecutable> {
  const candidates = buildBrowserSearchCandidates();
  for (const candidate of candidates) {
    if (await isExecutableAccessible(candidate.executablePath)) {
      return {
        name: candidate.name,
        executablePath: candidate.executablePath,
      };
    }
  }
  // Fallback to Playwright's bundled Chromium (if installed via `npx playwright install chromium`)
  return { name: 'Playwright Chromium' };
}

// ============================================================================
// 2. Live Server Reachability Probe (1500ms budget)
// ============================================================================

function validateLiveHttpBaseUrl(raw?: string): {
  ok: true;
  url: string;
} | {
  ok: false;
  error: string;
  ssrfBlocked: boolean;
} {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return { ok: false, error: 'baseUrl is empty.', ssrfBlocked: false };
  }

  let candidate = trimmed;
  const hasExplicitScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate);
  if (!hasExplicitScheme) {
    // Reject dangerous or non-HTTP schemes like javascript:, data:, file:, mailto:
    if (/^(?:javascript|data|file|mailto|blob|ftp|ws|wss):/i.test(candidate)) {
      return {
        ok: false,
        error: `Blocked baseUrl "${trimmed}": only http: and https: protocols are allowed for Chromium verification.`,
        ssrfBlocked: true,
      };
    }
    // Auto-prepend http:// for bare host[:port][/path] inputs like "localhost:4200" or "127.0.0.1:3000"
    if (
      /^(?:[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*|\[[0-9a-fA-F:]+\])(?::\d{1,5})?(?:\/[^\s]*)?$/.test(
        candidate,
      )
    ) {
      candidate = `http://${candidate}`;
    } else {
      return {
        ok: false,
        error: `Invalid baseUrl "${trimmed}": must be a valid local/private http(s) URL.`,
        ssrfBlocked: false,
      };
    }
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        ok: false,
        error: `Blocked baseUrl "${trimmed}": only http: and https: protocols are allowed (received "${parsed.protocol}").`,
        ssrfBlocked: true,
      };
    }
    if (parsed.username || parsed.password) {
      return {
        ok: false,
        error: `Blocked baseUrl "${trimmed}": embedded URL credentials are not allowed.`,
        ssrfBlocked: true,
      };
    }
    if (!parsed.hostname || !isAllowedApiHostname(parsed.hostname)) {
      return {
        ok: false,
        error: `Blocked baseUrl "${trimmed}": SSRF protection only permits loopback (localhost, 127.0.0.1, [::1]), RFC1918 private LAN (10.x, 172.16-31.x, 192.168.x), or Tailscale (100.64-127.x) hosts.`,
        ssrfBlocked: true,
      };
    }
    return { ok: true, url: parsed.toString().replace(/\/+$/, '') };
  } catch {
    return {
      ok: false,
      error: `Invalid baseUrl "${trimmed}": failed to parse URL.`,
      ssrfBlocked: false,
    };
  }
}

function isReachableHttpStatus(status?: number): boolean {
  if (typeof status !== 'number') return false;
  // Accept 2xx/3xx and auth-gated 401/403 roots; reject 404/5xx
  return (status >= 200 && status < 400) || status === 401 || status === 403;
}

function isLoopbackHostForSelfSignedHttps(hostname: string): boolean {
  const bare = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1' || bare === '0:0:0:0:0:0:0:1';
}

function isLoopbackHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && isLoopbackHostForSelfSignedHttps(parsed.hostname);
  } catch {
    return false;
  }
}

function isAllowedBrowserRequestUrl(
  rawUrl: string,
  mode: 'chromium-live' | 'chromium-sandbox',
): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'about:' || parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
      return true;
    }
    if (mode === 'chromium-sandbox') {
      // Offline PR Sandbox must NEVER send outbound HTTP/HTTPS/file/ws requests
      return parsed.protocol === 'sandbox:';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    return isAllowedApiHostname(parsed.hostname);
  } catch {
    return false;
  }
}

async function attachCdpSsrfGuard(
  context: BrowserContext,
  page: Page,
  mode: 'chromium-live' | 'chromium-sandbox',
): Promise<{ attached: boolean; detach: () => Promise<void> }> {
  let cdp: CDPSession | null = null;
  try {
    cdp = await context.newCDPSession(page);
    await cdp.send('Fetch.enable', {
      patterns: [{ urlPattern: '*', requestStage: 'Request' }],
    });
    cdp.on('Fetch.requestPaused', (ev: { requestId: string; request: { url: string } }) => {
      const allowed = isAllowedBrowserRequestUrl(ev.request?.url ?? '', mode);
      if (allowed) {
        void cdp?.send('Fetch.continueRequest', { requestId: ev.requestId }).catch(() => {});
      } else {
        void cdp
          ?.send('Fetch.failRequest', {
            requestId: ev.requestId,
            errorReason: 'BlockedByClient',
          })
          .catch(() => {});
      }
    });
    return {
      attached: true,
      detach: async () => {
        await cdp?.detach().catch(() => {});
      },
    };
  } catch {
    await cdp?.detach().catch(() => {});
    return {
      attached: false,
      detach: async () => {},
    };
  }
}

async function handleRouteWithManualRedirectGuard(
  route: Route,
  mode: 'chromium-live' | 'chromium-sandbox',
  cdpActive: boolean,
): Promise<void> {
  const reqUrl = route.request().url();
  if (!isAllowedBrowserRequestUrl(reqUrl, mode)) {
    await route.abort('blockedbyclient');
    return;
  }

  let parsed: URL;
  try {
    parsed = new URL(reqUrl);
  } catch {
    await route.abort('blockedbyclient');
    return;
  }

  if (
    parsed.protocol === 'about:' ||
    parsed.protocol === 'data:' ||
    parsed.protocol === 'blob:' ||
    parsed.protocol === 'sandbox:'
  ) {
    await route.continue();
    return;
  }

  // When CDP Fetch.enable is attached, CDP intercepts every server-side 3xx redirect hop
  // natively while preserving page.url() and cookie semantics.
  if (cdpActive) {
    await route.continue();
    return;
  }

  // Fallback defense-in-depth when CDP is unavailable: manually validate every 3xx Location hop
  try {
    let currentUrl = reqUrl;
    let resp = await route.fetch({ maxRedirects: 0 });
    let hops = 0;
    while (resp.status() >= 300 && resp.status() < 400 && hops < 10) {
      const loc = resp.headers()['location'];
      if (!loc) break;
      const nextUrl = new URL(loc, currentUrl).toString();
      if (!isAllowedBrowserRequestUrl(nextUrl, mode)) {
        await route.abort('blockedbyclient');
        return;
      }
      hops += 1;
      currentUrl = nextUrl;
      const nextMethod =
        resp.status() === 301 || resp.status() === 302 || resp.status() === 303
          ? 'GET'
          : route.request().method();
      resp = await route.fetch({
        url: nextUrl,
        method: nextMethod,
        maxRedirects: 0,
        ...(nextMethod === 'GET' ? { postData: undefined } : {}),
      });
    }
    if (resp.status() >= 300 && resp.status() < 400 && resp.headers()['location']) {
      await route.abort('blockedbyclient');
      return;
    }
    await route.fulfill({ response: resp });
  } catch {
    await route.abort('failed');
  }
}

async function probeLoopbackSelfSignedHttps(
  urlObj: URL,
  method: 'HEAD' | 'GET',
  timeoutMs: number,
): Promise<{ ok: boolean; status?: number; location?: string }> {
  // Defense-in-depth: NEVER disable TLS verification for non-loopback hosts or non-https protocols
  if (urlObj.protocol !== 'https:' || !isLoopbackHostForSelfSignedHttps(urlObj.hostname)) {
    return { ok: false };
  }
  const effectiveTimeout = Math.max(100, timeoutMs);
  return new Promise((resolve) => {
    let settled = false;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (val: { ok: boolean; status?: number; location?: string }) => {
      if (settled) return;
      settled = true;
      if (hardTimer) clearTimeout(hardTimer);
      resolve(val);
    };
    const req = https.request(
      {
        protocol: 'https:',
        hostname: urlObj.hostname.replace(/^\[|\]$/g, ''),
        port: urlObj.port || 443,
        path: `${urlObj.pathname || '/'}${urlObj.search || ''}`,
        method,
        rejectUnauthorized: false,
        agent: false,
        timeout: effectiveTimeout,
        headers: {
          Connection: 'close',
        },
      },
      (res) => {
        const loc = typeof res.headers.location === 'string' ? res.headers.location : undefined;
        res.resume();
        finish({ ok: true, status: res.statusCode, location: loc });
      },
    );
    hardTimer = setTimeout(() => {
      req.destroy();
      finish({ ok: false });
    }, effectiveTimeout);
    req.on('timeout', () => {
      req.destroy();
      finish({ ok: false });
    });
    req.on('error', () => {
      finish({ ok: false });
    });
    req.end();
  });
}

async function probeLiveBaseUrl(baseUrl: string): Promise<boolean> {
  const started = Date.now();

  const tryMethod = async (
    method: 'HEAD' | 'GET',
    timeoutMs: number,
  ): Promise<{ ok: boolean; status?: number }> => {
    if (timeoutMs <= 50) return { ok: false };
    const parsedBase = new URL(baseUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let status: number | undefined;
    let locationHeader: string | null = null;
    try {
      const response = await fetch(baseUrl, {
        method,
        redirect: 'manual',
        signal: controller.signal,
      });
      status = response.status;
      locationHeader = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
    } catch {
      clearTimeout(timer);
      // Allow self-signed TLS certificates strictly on validated loopback HTTPS dev servers
      if (parsedBase.protocol === 'https:' && isLoopbackHostForSelfSignedHttps(parsedBase.hostname)) {
        const fallbackRes = await probeLoopbackSelfSignedHttps(parsedBase, method, timeoutMs);
        if (!fallbackRes.ok) return { ok: false };
        status = fallbackRes.status;
        locationHeader = fallbackRes.location ?? null;
      } else {
        return { ok: false };
      }
    } finally {
      clearTimeout(timer);
    }

    // If the live server redirects to a disallowed host (SSRF pivot), reject it
    if (typeof status === 'number' && status >= 300 && status < 400 && locationHeader) {
      try {
        const target = new URL(locationHeader, baseUrl);
        if (
          (target.protocol !== 'http:' && target.protocol !== 'https:') ||
          target.username ||
          target.password ||
          !isAllowedApiHostname(target.hostname)
        ) {
          return { ok: false };
        }
      } catch {
        return { ok: false };
      }
    }

    return { ok: true, status };
  };

  const headRes = await tryMethod('HEAD', Math.min(950, LIVE_PROBE_TIMEOUT_MS));
  if (headRes.ok && headRes.status !== 405 && headRes.status !== 501) {
    return isReachableHttpStatus(headRes.status);
  }

  const remaining = LIVE_PROBE_TIMEOUT_MS - (Date.now() - started);
  const getRes = await tryMethod('GET', remaining);
  return getRes.ok && isReachableHttpStatus(getRes.status);
}

// ============================================================================
// 3. Tokenization, PR Diff Rename Detection & Autify-Style DOM Self-Healing
// ============================================================================

function escapeCssAttrValue(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function tokenizeIdentifier(input: string): string[] {
  const cleaned = input
    .replace(/\[(?:data-testid|data-test|data-cy|aria-label|name|placeholder|role)\s*[~|^$*]?=/gi, ' ')
    .replace(/:has-text\(/gi, ' ')
    .replace(/\b(?:button|input|textarea|select|div|span|form|section|header|main|nav|a|text)\b/gi, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .toLowerCase()
    .trim();

  if (!cleaned) return [];
  const stopWords = new Set(['the', 'and', 'for', 'with', 'click', 'fill', 'verify', 'assert', 'check', 'visible', 'element', 'selector']);
  return Array.from(new Set(cleaned.split(/\s+/).filter((t) => t.length >= 2 && !stopWords.has(t))));
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

function normalizedStringSimilarity(a: string, b: string): number {
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.includes(right) || right.includes(left)) {
    const shorter = Math.min(left.length, right.length);
    const longer = Math.max(left.length, right.length);
    return Math.max(0.65, shorter / longer);
  }
  const dist = levenshteinDistance(left, right);
  const maxLen = Math.max(left.length, right.length);
  return Math.max(0, 1 - dist / maxLen);
}

function tokenSimilarity(tokensA: string[], tokensB: string[]): number {
  if (tokensA.length === 0 || tokensB.length === 0) return 0;
  let matchedWeight = 0;
  for (const a of tokensA) {
    let best = 0;
    for (const b of tokensB) {
      if (a === b) {
        best = 1;
        break;
      }
      if (a.includes(b) || b.includes(a)) {
        best = Math.max(best, 0.8);
      } else {
        const sim = normalizedStringSimilarity(a, b);
        if (sim >= 0.72) {
          best = Math.max(best, sim * 0.85);
        }
      }
    }
    matchedWeight += best;
  }
  const recallA = matchedWeight / tokensA.length;
  const recallB = matchedWeight / tokensB.length;
  const unionSize = new Set([...tokensA, ...tokensB]).size;
  const jaccard = matchedWeight / Math.max(1, unionSize);
  return Math.min(1, recallA * 0.5 + recallB * 0.25 + jaccard * 0.25);
}

function extractTestIdFromSelector(selector: string): { attr: 'data-testid' | 'data-test' | 'data-cy'; value: string } | null {
  const match = selector.match(/\[(data-testid|data-test|data-cy)\s*=\s*["']([^"']+)["']\]/i);
  if (!match) return null;
  const attr = match[1].toLowerCase() as 'data-testid' | 'data-test' | 'data-cy';
  return { attr, value: match[2] };
}

function extractTextFromSelector(selector: string): string | null {
  const hasText = selector.match(/:has-text\(\s*["']([^"']+)["']\s*\)/i);
  if (hasText) return hasText[1];
  const textEngine = selector.match(/^text=(["']?)(.+)\1$/i);
  if (textEngine) return textEngine[2];
  const aria = selector.match(/\[aria-label\s*=\s*["']([^"']+)["']\]/i);
  if (aria) return aria[1];
  const placeholder = selector.match(/\[placeholder\s*=\s*["']([^"']+)["']\]/i);
  if (placeholder) return placeholder[1];
  return null;
}

function extractRenamedTestIds(run: ReviewRun): RenamedTestIdHint[] {
  const hints: RenamedTestIdHint[] = [];
  const seen = new Set<string>();
  const attrRegex = /\b(data-testid|data-test|data-cy)\s*=\s*["']([^"']+)["']/gi;

  for (const unit of run.units) {
    for (const file of unit.files) {
      for (const hunk of file.hunks) {
        const removed: Array<{ attr: 'data-testid' | 'data-test' | 'data-cy'; id: string; line: number }> = [];
        const added: Array<{ attr: 'data-testid' | 'data-test' | 'data-cy'; id: string; line: number }> = [];

        for (const line of hunk.lines) {
          if (line.type !== 'del' && line.type !== 'add') continue;
          attrRegex.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = attrRegex.exec(line.content)) !== null) {
            const entry = {
              attr: m[1].toLowerCase() as 'data-testid' | 'data-test' | 'data-cy',
              id: m[2],
              line: (line.type === 'add' ? line.newLineNumber : line.oldLineNumber) ?? hunk.newStart,
            };
            if (line.type === 'del') removed.push(entry);
            else added.push(entry);
          }
        }

        if (removed.length === 0 || added.length === 0) continue;

        const addedSet = new Set(added.map((a) => a.id));
        const removedSet = new Set(removed.map((r) => r.id));

        for (const oldItem of removed) {
          if (addedSet.has(oldItem.id)) continue;
          let bestMatch: (typeof added)[number] | null = null;
          let bestScore = 0;
          const oldTokens = tokenizeIdentifier(oldItem.id);

          for (const newItem of added) {
            if (removedSet.has(newItem.id)) continue;
            if (hasSemanticActionConflict(oldItem.id, newItem.id)) continue;
            const newTokens = tokenizeIdentifier(newItem.id);
            const score = Math.max(
              tokenSimilarity(oldTokens, newTokens),
              normalizedStringSimilarity(oldItem.id, newItem.id),
            );
            if (score > bestScore) {
              bestScore = score;
              bestMatch = newItem;
            }
          }

          if (bestMatch && bestScore >= 0.3) {
            const key = `${oldItem.id}->${bestMatch.id}`;
            if (!seen.has(key)) {
              seen.add(key);
              hints.push({
                oldId: oldItem.id,
                newId: bestMatch.id,
                attrName: bestMatch.attr,
                filePath: file.path,
                line: bestMatch.line,
              });
            }
          }
        }
      }
    }
  }

  return hints;
}

async function findSpecLocationForSelector(tc: PrTestCase, selector: string, run: ReviewRun): Promise<{
  specFilePath: string;
  specLine: number;
  beforeSpecLine: string;
  canAutoPatch: boolean;
}> {
  const parsedTestId = extractTestIdFromSelector(selector);
  const needleCandidates = [selector, ...(parsedTestId ? [parsedTestId.value] : [])].filter(Boolean);

  // 1. Check actual spec file in the PR unit (read real file on disk first for exact 1-based line numbers)
  const unit = run.units.find(
    (u) => u.id === tc.sourceUnitId || u.files.some((f) => f.path === tc.sourceFilePath),
  );
  const specFile = unit?.files.find((f) => f.role === 'spec' || /\.spec\.ts$|\.test\.tsx?$/i.test(f.path));

  if (specFile) {
    let diskContent: string | undefined;
    if (run.repoPath && run.repoPath.trim().length > 0) {
      try {
        diskContent = await fs.readFile(path.resolve(run.repoPath, specFile.path), 'utf8');
      } catch {
        diskContent = undefined;
      }
    }
    const fullContent = diskContent ?? (typeof specFile.newContent === 'string' ? specFile.newContent : undefined);
    if (fullContent !== undefined) {
      const lines = fullContent.split(/\r?\n/);
      for (const needle of needleCandidates) {
        const idx = lines.findIndex((l) => l.includes(needle));
        if (idx >= 0) {
          return {
            specFilePath: specFile.path,
            specLine: idx + 1,
            beforeSpecLine: lines[idx],
            canAutoPatch: true,
          };
        }
      }
    } else {
      // Only use real newLineNumber from non-deleted hunk lines; never fabricate idx + 1
      for (const hunk of specFile.hunks) {
        for (const line of hunk.lines) {
          if (line.type === 'del') continue;
          if (typeof line.newLineNumber !== 'number' || line.newLineNumber < 1) continue;
          if (needleCandidates.some((needle) => line.content.includes(needle))) {
            return {
              specFilePath: specFile.path,
              specLine: line.newLineNumber,
              beforeSpecLine: line.content,
              canAutoPatch: true,
            };
          }
        }
      }
    }
  }

  // 2. Scan repository spec files (e.g., e2e/*.e2e.spec.ts outside the PR diff)
  if (run.repoPath && run.repoPath.trim().length > 0) {
    for (const needle of needleCandidates) {
      const repoMatch = await findSpecFileMatchForSelector(run.repoPath, needle);
      if (repoMatch) {
        return {
          specFilePath: repoMatch.specFilePath,
          specLine: repoMatch.specLine,
          beforeSpecLine: repoMatch.beforeSpecLine,
          canAutoPatch: true,
        };
      }
    }
  }

  // 3. Fallback to generated synthetic playwrightCode — NEVER auto-patchable!
  const codeLines = (tc.playwrightCode || '').split('\n');
  const codeIdx = codeLines.findIndex((l) => needleCandidates.some((needle) => l.includes(needle)));
  if (codeIdx >= 0) {
    return {
      specFilePath: tc.sourceFilePath,
      specLine: codeIdx + 1,
      beforeSpecLine: codeLines[codeIdx].trim(),
      canAutoPatch: false,
    };
  }

  return {
    specFilePath: tc.sourceFilePath,
    specLine: 1,
    beforeSpecLine: `await page.locator('${selector}').first();`,
    canAutoPatch: false,
  };
}

function buildLocatorForCandidate(candidate: DomCandidate): string {
  if (candidate.testId) {
    const attr = candidate.testIdAttr || 'data-testid';
    return `[${attr}="${escapeCssAttrValue(candidate.testId)}"]`;
  }
  if (candidate.ariaLabel) {
    const tagPrefix = candidate.tag && candidate.tag !== 'div' && candidate.tag !== 'span' ? candidate.tag : '';
    return `${tagPrefix}[aria-label="${escapeCssAttrValue(candidate.ariaLabel)}"]`;
  }
  if (candidate.id && /^[a-zA-Z][\w-]*$/.test(candidate.id)) {
    return `#${candidate.id}`;
  }
  if (candidate.name && candidate.isFillable) {
    return `${candidate.tag}[name="${escapeCssAttrValue(candidate.name)}"]`;
  }
  if (candidate.placeholder && candidate.isFillable) {
    return `${candidate.tag}[placeholder="${escapeCssAttrValue(candidate.placeholder)}"]`;
  }
  if (candidate.text) {
    const shortText = candidate.text.replace(/\s+/g, ' ').trim().slice(0, 48);
    const tagPrefix = candidate.tag || 'button';
    return `${tagPrefix}:has-text("${escapeCssAttrValue(shortText)}")`;
  }
  return candidate.tag || 'button';
}

async function collectLiveDomCandidates(page: Page): Promise<DomCandidate[]> {
  try {
    return await page.evaluate(() => {
      const selector = [
        'button',
        'a',
        'input',
        'textarea',
        'select',
        '[role="button"]',
        '[role="link"]',
        '[role="tab"]',
        '[role="textbox"]',
        '[data-testid]',
        '[data-test]',
        '[data-cy]',
        '[aria-label]',
        'h1',
        'h2',
        'h3',
        'form',
      ].join(',');

      const nodes = Array.from(document.querySelectorAll(selector));
      const results: Array<{
        tag: string;
        testId: string;
        testIdAttr: string;
        ariaLabel: string;
        role: string;
        text: string;
        id: string;
        name: string;
        placeholder: string;
        className: string;
        inputType: string;
        isFillable: boolean;
        isClickable: boolean;
      }> = [];

      const seen = new Set<Element>();
      for (const el of nodes) {
        if (seen.has(el) || results.length >= 160) continue;
        seen.add(el);

        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 && rect.height <= 0) continue;

        const tag = el.tagName.toLowerCase();
        const dataTestId = el.getAttribute('data-testid') ?? '';
        const dataTest = el.getAttribute('data-test') ?? '';
        const dataCy = el.getAttribute('data-cy') ?? '';
        const testId = dataTestId || dataTest || dataCy;
        const testIdAttr = dataTestId ? 'data-testid' : dataTest ? 'data-test' : dataCy ? 'data-cy' : '';
        const ariaLabel = el.getAttribute('aria-label') ?? '';
        const role = el.getAttribute('role') ?? '';
        const inputEl = el as HTMLInputElement;
        const inputType = tag === 'input' ? (inputEl.type || 'text').toLowerCase() : '';
        const isFillable =
          (tag === 'input' && !['submit', 'button', 'reset', 'checkbox', 'radio', 'hidden'].includes(inputType)) ||
          tag === 'textarea' ||
          tag === 'select' ||
          el.getAttribute('contenteditable') === 'true' ||
          role === 'textbox';
        const isClickable =
          tag === 'button' ||
          tag === 'a' ||
          (tag === 'input' && ['submit', 'button', 'checkbox', 'radio'].includes(inputType)) ||
          ['button', 'link', 'tab', 'menuitem'].includes(role);
        const rawText = (el as HTMLElement).innerText || el.textContent || '';
        const text = rawText.replace(/\s+/g, ' ').trim().slice(0, 120);

        results.push({
          tag,
          testId,
          testIdAttr,
          ariaLabel,
          role,
          text,
          id: el.id || '',
          name: el.getAttribute('name') ?? '',
          placeholder: el.getAttribute('placeholder') ?? '',
          className: typeof el.className === 'string' ? el.className : '',
          inputType,
          isFillable,
          isClickable,
        });
      }

      return results;
    });
  } catch {
    return [];
  }
}

async function attemptDomSelfHeal(
  page: Page,
  originalSelector: string,
  stepLabel: string,
  actionKind: 'click' | 'fill' | 'wait' | 'assert',
  tc: PrTestCase,
  run: ReviewRun,
  renameHints: RenamedTestIdHint[],
): Promise<SelfHealingProposal | null> {
  const candidates = await collectLiveDomCandidates(page);
  if (candidates.length === 0) return null;

  const parsedTestId = extractTestIdFromSelector(originalSelector);
  const parsedText = extractTextFromSelector(originalSelector);
  const selectorTokens = tokenizeIdentifier(originalSelector);
  const labelTokens = tokenizeIdentifier(stepLabel);
  const combinedTokens = Array.from(new Set([...selectorTokens, ...labelTokens]));

  let bestCandidate: DomCandidate | null = null;
  let bestScore = 0;
  let bestStrategy: SelfHealingStrategy = 'data-testid';
  let bestReason = '';
  let matchedRenameHint: RenamedTestIdHint | undefined;

  for (const candidate of candidates) {
    if (actionKind === 'fill' && !candidate.isFillable) continue;

    // 1. Exact PR diff rename match (highest confidence)
    if (parsedTestId && candidate.testId) {
      const renameMatch = renameHints.find(
        (h) =>
          h.oldId.toLowerCase() === parsedTestId.value.toLowerCase() &&
          h.newId.toLowerCase() === candidate.testId.toLowerCase(),
      );
      if (renameMatch) {
        bestCandidate = candidate;
        bestScore = 0.96;
        bestStrategy = 'pr-diff-rename';
        bestReason = `PR diff renamed ${renameMatch.attrName} from "${renameMatch.oldId}" to "${renameMatch.newId}" in ${renameMatch.filePath}:${renameMatch.line}.`;
        matchedRenameHint = renameMatch;
        break;
      }
    }

    const actionBonus =
      (actionKind === 'click' && candidate.isClickable) || (actionKind === 'fill' && candidate.isFillable)
        ? 0.08
        : 0;

    // 2. Fuzzy data-testid token similarity (guarded against opposite action semantics)
    if (candidate.testId) {
      const candTokens = tokenizeIdentifier(candidate.testId);
      const targetStr = parsedTestId?.value ?? originalSelector;
      const semanticConflict =
        hasSemanticActionConflict(targetStr, candidate.testId) ||
        hasSemanticActionConflict(stepLabel, candidate.testId) ||
        (Boolean(candidate.text) && hasSemanticActionConflict(targetStr, candidate.text));
      if (!semanticConflict) {
        const targetTokens = parsedTestId ? tokenizeIdentifier(parsedTestId.value) : combinedTokens;
        const sim = Math.max(
          tokenSimilarity(targetTokens, candTokens),
          parsedTestId ? normalizedStringSimilarity(parsedTestId.value, candidate.testId) : 0,
          normalizedStringSimilarity(targetStr, candidate.testId) * 0.9,
        );
        const score = Math.min(0.93, sim + actionBonus);
        if (score > bestScore && sim >= 0.4) {
          bestScore = score;
          bestCandidate = candidate;
          bestStrategy = 'data-testid';
          bestReason = `Fuzzy ${candidate.testIdAttr || 'data-testid'} token match ("${candidate.testId}") found in live DOM.`;
          matchedRenameHint = undefined;
        }
      }
    }

    // 3. ARIA label / role similarity (guarded against opposite action semantics)
    if (
      candidate.ariaLabel &&
      !hasSemanticActionConflict(originalSelector, candidate.ariaLabel) &&
      !hasSemanticActionConflict(stepLabel, candidate.ariaLabel)
    ) {
      const ariaTokens = tokenizeIdentifier(candidate.ariaLabel);
      const sim = Math.max(
        tokenSimilarity(combinedTokens, ariaTokens),
        parsedText ? normalizedStringSimilarity(parsedText, candidate.ariaLabel) : 0,
      );
      const score = Math.min(0.89, sim + actionBonus);
      if (score > bestScore && sim >= 0.42) {
        bestScore = score;
        bestCandidate = candidate;
        bestStrategy = 'aria-role';
        bestReason = `Matched accessible aria-label "${candidate.ariaLabel}" (${candidate.role || candidate.tag}) in live DOM.`;
        matchedRenameHint = undefined;
      }
    }

    // 4. Button / input label / placeholder text similarity (guarded against opposite action semantics)
    const labelSurface = candidate.text || candidate.placeholder || candidate.name;
    if (
      labelSurface &&
      !hasSemanticActionConflict(originalSelector, labelSurface) &&
      !hasSemanticActionConflict(stepLabel, labelSurface)
    ) {
      const textTokens = tokenizeIdentifier(labelSurface);
      const sim = Math.max(
        tokenSimilarity(combinedTokens, textTokens),
        parsedText ? normalizedStringSimilarity(parsedText, labelSurface) : 0,
      );
      const score = Math.min(0.86, sim + actionBonus);
      if (score > bestScore && sim >= 0.45) {
        bestScore = score;
        bestCandidate = candidate;
        bestStrategy = 'label-text';
        bestReason = `Matched visible ${candidate.tag} label "${labelSurface.slice(0, 60)}" in live DOM.`;
        matchedRenameHint = undefined;
      }
    }

    // 5. CSS id / name / class similarity (guarded against opposite action semantics)
    const cssSurface = [candidate.id, candidate.name, candidate.className].filter(Boolean).join(' ');
    if (
      cssSurface &&
      !hasSemanticActionConflict(originalSelector, cssSurface) &&
      !hasSemanticActionConflict(stepLabel, cssSurface)
    ) {
      const cssTokens = tokenizeIdentifier(cssSurface);
      const sim = tokenSimilarity(selectorTokens.length > 0 ? selectorTokens : combinedTokens, cssTokens);
      const score = Math.min(0.8, sim + actionBonus * 0.5);
      if (score > bestScore && sim >= 0.48) {
        bestScore = score;
        bestCandidate = candidate;
        bestStrategy = 'css-similarity';
        bestReason = `Matched semantic DOM attributes (${candidate.id ? `#${candidate.id}` : candidate.tag}) in live DOM.`;
        matchedRenameHint = undefined;
      }
    }
  }

  if (!bestCandidate || bestScore < 0.45) {
    return null;
  }

  const healedSelector = buildLocatorForCandidate(bestCandidate);
  if (healedSelector === originalSelector) {
    return null;
  }

  // Verify healed locator actually resolves to a visible element in the live DOM
  try {
    const count = await page.locator(healedSelector).count();
    if (count === 0) return null;
  } catch {
    return null;
  }

  const specLoc = await findSpecLocationForSelector(tc, originalSelector, run);
  const afterSpecLine = specLoc.beforeSpecLine.includes(originalSelector)
    ? specLoc.beforeSpecLine.replace(originalSelector, healedSelector)
    : parsedTestId && specLoc.beforeSpecLine.includes(parsedTestId.value) && bestCandidate.testId
      ? specLoc.beforeSpecLine.replace(parsedTestId.value, bestCandidate.testId)
      : `await page.locator('${healedSelector}').first();`;

  const unitTemplateFile = run.units
    .find((u) => u.id === tc.sourceUnitId || u.files.some((f) => f.path === tc.sourceFilePath))
    ?.files.find((f) => f.role === 'component-html' || /\.(html|tsx|jsx)$/i.test(f.path));

  return {
    id: `heal-${crypto.randomBytes(4).toString('hex')}`,
    specFilePath: specLoc.specFilePath,
    specLine: specLoc.specLine,
    originalSelector,
    healedSelector,
    strategy: bestStrategy,
    confidence: Number(bestScore.toFixed(2)),
    reason: bestReason,
    sourceTemplateFile: matchedRenameHint?.filePath ?? unitTemplateFile?.path,
    sourceTemplateLine: matchedRenameHint?.line,
    beforeSpecLine: specLoc.beforeSpecLine,
    afterSpecLine,
    canAutoPatch: specLoc.canAutoPatch,
  };
}

// ============================================================================
// 4. Mode 2: Rich Realistic Interactive PR Chromium Sandbox Synthesizer
// ============================================================================

function getFileTextFromDiff(file: ParsedFileDiff): string {
  if (file.newContent && file.newContent.trim().length > 0) {
    return file.newContent;
  }
  return file.hunks
    .flatMap((h) => h.lines.filter((l) => l.type !== 'del').map((l) => l.content))
    .join('\n');
}

function findUnitForTestCase(run: ReviewRun, tc: PrTestCase): AngularUnit | undefined {
  if (tc.sourceUnitId) {
    const byId = run.units.find((u) => u.id === tc.sourceUnitId);
    if (byId) return byId;
  }
  if (tc.sourceFilePath) {
    const byFile = run.units.find((u) => u.files.some((f) => f.path === tc.sourceFilePath));
    if (byFile) return byFile;
  }
  const routeTokens = tokenizeIdentifier(tc.routePath);
  if (routeTokens.length > 0) {
    return run.units.find((u) => {
      const unitTokens = tokenizeIdentifier(`${u.name} ${u.featureCluster} ${u.basePath}`);
      return tokenSimilarity(routeTokens, unitTokens) >= 0.4;
    });
  }
  return run.units[0];
}

function parseAttrValue(tagAttrs: string, attrName: string): string | undefined {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = tagAttrs.match(re);
  if (!m) return undefined;
  return (m[1] ?? m[2] ?? '').trim() || undefined;
}

function stripEmptyBrackets(raw: string): string {
  return raw
    .replace(/\(\s*\)/g, '')
    .replace(/\[\s*\]/g, '')
    .replace(/\{\s*\}/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s·•—–|:/-]+|[\s·•—–|:/-]+$/g, '')
    .trim();
}

function cleanTemplateText(raw: string): string {
  return stripEmptyBrackets(
    raw
      .replace(/<[^>]+>/g, ' ')
      .replace(/\{\{[^}]*\}\}/g, '')
      .replace(/\{[^}]*\}/g, '')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

function extractControlsFromTemplates(files: ParsedFileDiff[]): {
  headings: string[];
  controls: ExtractedControl[];
  cssClasses: string[];
} {
  const headings: string[] = [];
  const controls: ExtractedControl[] = [];
  const cssClasses = new Set<string>();
  const seenKeys = new Set<string>();

  const templateFiles = files.filter(
    (f) => f.role === 'component-html' || /\.(html|tsx|jsx|vue)$/i.test(f.path),
  );

  for (const file of templateFiles) {
    const src = getFileTextFromDiff(file);
    if (!src) continue;

    // Extract headings
    const headingRegex = /<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/gi;
    let hm: RegExpExecArray | null;
    while ((hm = headingRegex.exec(src)) !== null) {
      const text = cleanTemplateText(hm[1]);
      if (text && text.length >= 2 && !headings.includes(text)) {
        headings.push(text.slice(0, 80));
      }
    }

    // Extract buttons & links
    const buttonRegex = /<(button|a)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
    let bm: RegExpExecArray | null;
    while ((bm = buttonRegex.exec(src)) !== null && controls.length < 18) {
      const tag = bm[1].toLowerCase();
      const attrs = bm[2];
      const text = cleanTemplateText(bm[3]);
      const dataTestId = parseAttrValue(attrs, 'data-testid');
      const dataTest = parseAttrValue(attrs, 'data-test');
      const dataCy = parseAttrValue(attrs, 'data-cy');
      const testId = dataTestId ?? dataTest ?? dataCy;
      const testIdAttr: ExtractedControl['testIdAttr'] = dataTestId
        ? 'data-testid'
        : dataTest
          ? 'data-test'
          : dataCy
            ? 'data-cy'
            : undefined;
      const ariaLabel = parseAttrValue(attrs, 'aria-label');
      const id = parseAttrValue(attrs, 'id');
      const className = parseAttrValue(attrs, 'class') ?? parseAttrValue(attrs, 'className');
      const href = parseAttrValue(attrs, 'href') ?? parseAttrValue(attrs, 'routerLink');

      if (className) {
        for (const cls of className.split(/\s+/).slice(0, 4)) {
          if (cls && !cls.includes('{')) cssClasses.add(cls);
        }
      }

      const label = text || ariaLabel || (testId ? testId.replace(/[-_]+/g, ' ') : tag === 'button' ? 'Action' : 'Navigate');
      const key = `${tag}:${testId ?? ''}:${label.toLowerCase()}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      controls.push({
        kind: tag === 'a' ? 'link' : 'button',
        label: label.slice(0, 52),
        testId,
        testIdAttr,
        ariaLabel,
        id,
        className,
        href,
      });
    }

    // Extract inputs, selects, textareas
    const inputRegex = /<(input|textarea|select)\b([^>]*?)\/?>/gi;
    let im: RegExpExecArray | null;
    while ((im = inputRegex.exec(src)) !== null && controls.length < 24) {
      const tag = im[1].toLowerCase() as 'input' | 'textarea' | 'select';
      const attrs = im[2];
      const inputType = parseAttrValue(attrs, 'type') ?? (tag === 'input' ? 'text' : undefined);
      if (inputType === 'hidden') continue;

      const dataTestId = parseAttrValue(attrs, 'data-testid');
      const dataTest = parseAttrValue(attrs, 'data-test');
      const dataCy = parseAttrValue(attrs, 'data-cy');
      const testId = dataTestId ?? dataTest ?? dataCy;
      const testIdAttr: ExtractedControl['testIdAttr'] = dataTestId
        ? 'data-testid'
        : dataTest
          ? 'data-test'
          : dataCy
            ? 'data-cy'
            : undefined;
      const ariaLabel = parseAttrValue(attrs, 'aria-label');
      const placeholder = parseAttrValue(attrs, 'placeholder');
      const name = parseAttrValue(attrs, 'name') ?? parseAttrValue(attrs, 'formControlName');
      const id = parseAttrValue(attrs, 'id');
      const className = parseAttrValue(attrs, 'class') ?? parseAttrValue(attrs, 'className');

      const label = ariaLabel || placeholder || name || (testId ? testId.replace(/[-_]+/g, ' ') : `${tag} field`);
      const key = `${tag}:${testId ?? ''}:${name ?? ''}:${label.toLowerCase()}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      controls.push({
        kind: tag,
        label: label.slice(0, 48),
        testId,
        testIdAttr,
        ariaLabel,
        placeholder: placeholder ?? `Enter ${label.toLowerCase()}...`,
        name,
        id,
        inputType,
        className,
      });
    }
  }

  return { headings, controls, cssClasses: Array.from(cssClasses).slice(0, 12) };
}

function synthesizeControlFromSelector(
  selector: string,
  stepLabel: string,
  action: PrTestCaseStep['action'] | PrTestCaseAssertion['kind'],
  renameHints: RenamedTestIdHint[],
): ExtractedControl | null {
  const trimmed = selector.trim();
  if (!trimmed || trimmed === 'body' || trimmed === 'html' || trimmed === 'main' || trimmed === 'h1') {
    return null;
  }

  const parsedTestId = extractTestIdFromSelector(trimmed);
  const parsedText = extractTextFromSelector(trimmed);
  const idMatch = trimmed.match(/^#([a-zA-Z][\w-]*)$/);
  const nameMatch = trimmed.match(/\[name\s*=\s*["']([^"']+)["']\]/i);
  const placeholderMatch = trimmed.match(/\[placeholder\s*=\s*["']([^"']+)["']\]/i);
  const classMatch = trimmed.match(/\.([a-zA-Z][\w-]*)/);

  // If this selector references a data-testid that was RENAMED in the PR diff,
  // faithfully render the NEW data-testid from the PR so live Playwright self-healing engages!
  let effectiveTestId = parsedTestId?.value;
  let effectiveAttr = parsedTestId?.attr;
  let renamedFrom: string | undefined;

  if (parsedTestId) {
    const hint = renameHints.find(
      (h) => h.oldId.toLowerCase() === parsedTestId.value.toLowerCase(),
    );
    if (hint) {
      effectiveTestId = hint.newId;
      effectiveAttr = hint.attrName;
      renamedFrom = hint.oldId;
    }
  }

  const isInputLike =
    action === 'fill' ||
    /^input\b|^textarea\b|^select\b/i.test(trimmed) ||
    Boolean(placeholderMatch) ||
    Boolean(nameMatch);

  const label =
    parsedText ||
    placeholderMatch?.[1] ||
    nameMatch?.[1] ||
    (effectiveTestId ? effectiveTestId.replace(/[-_]+/g, ' ') : undefined) ||
    (idMatch?.[1] ? idMatch[1].replace(/[-_]+/g, ' ') : undefined) ||
    stepLabel.slice(0, 44) ||
    (isInputLike ? 'Input Field' : 'Primary Action');

  if (isInputLike) {
    const kind: ExtractedControl['kind'] = /^textarea\b/i.test(trimmed)
      ? 'textarea'
      : /^select\b/i.test(trimmed)
        ? 'select'
        : 'input';
    return {
      kind,
      label,
      testId: effectiveTestId,
      testIdAttr: effectiveAttr,
      ariaLabel: trimmed.includes('aria-label') ? parsedText ?? label : undefined,
      id: idMatch?.[1],
      name: nameMatch?.[1],
      placeholder: placeholderMatch?.[1] ?? `Enter ${label}...`,
      inputType: /email/i.test(trimmed + label) ? 'email' : /pass/i.test(trimmed + label) ? 'password' : 'text',
      className: classMatch?.[1],
      renamedFrom,
    };
  }

  if (/^a\b|\[href/i.test(trimmed)) {
    return {
      kind: 'link',
      label,
      testId: effectiveTestId,
      testIdAttr: effectiveAttr,
      ariaLabel: trimmed.includes('aria-label') ? parsedText ?? label : undefined,
      id: idMatch?.[1],
      className: classMatch?.[1],
      href: '#sandbox-nav',
      renamedFrom,
    };
  }

  return {
    kind: 'button',
    label,
    testId: effectiveTestId,
    testIdAttr: effectiveAttr,
    ariaLabel: trimmed.includes('aria-label') ? parsedText ?? label : undefined,
    id: idMatch?.[1],
    className: classMatch?.[1],
    renamedFrom,
  };
}

function collectRuntimeHazardsForTestCase(
  run: ReviewRun,
  tc: PrTestCase,
  unit: AngularUnit | undefined,
): { hazards: RuntimeHazard[]; linkedFindings: Finding[] } {
  const hazards: RuntimeHazard[] = [];

  const linkedFindings = run.findings.filter((f) => {
    if (f.shadow || f.decision === 'dismissed' || f.decision === 'false-positive') return false;
    if (tc.relatedFindingIds.includes(f.id)) return true;
    if (f.filePath === tc.sourceFilePath) return true;
    if (unit && f.unitId === unit.id) return true;
    return false;
  });

  // Test specs are compiled separately and do not execute when the application mounts.
  const brokenCallers: BlastRadiusCaller[] = (unit?.blastRadius ?? [])
    .filter((caller) => caller.compilerBroken && !isCompilerTestFile(caller.filePath));
  for (const caller of brokenCallers.slice(0, 2)) {
    hazards.push({
      kind: 'console-error',
      code: caller.compilerCode ?? 'TS2554',
      message: `[Prism Sandbox] ${caller.compilerCode ?? 'TS2554'} Runtime Contract Break in ${caller.filePath}:${caller.line} — ${caller.compilerMessage ?? `Broken caller "${caller.symbol}"`}`,
      filePath: caller.filePath,
      line: caller.line,
    });
  }

  // 2. Real critical findings directly linked to this test case
  const criticalDirectFindings = linkedFindings.filter(
    (f) =>
      f.severity === 'critical' &&
      (tc.relatedFindingIds.includes(f.id) ||
        f.filePath === tc.sourceFilePath ||
        tc.category === 'console-health' ||
        tc.category === 'api-contract'),
  );

  for (const finding of criticalDirectFindings.slice(0, 2)) {
    const text = `${finding.ruleId} ${finding.title} ${finding.message}`.toLowerCase();
    const isSecurityGuard =
      finding.category === 'security' || text.includes('guard') || text.includes('admin');
    const isCircular = text.includes('circular') || text.includes('cycle');
    const isApi =
      tc.category === 'api-contract' || text.includes('http') || text.includes('endpoint') || text.includes('api');

    if (isApi && !isSecurityGuard) {
      hazards.push({
        kind: 'network-error',
        code: finding.ruleId,
        message: `[Prism Sandbox] API Contract Failure (${finding.ruleId}): ${finding.title} at ${finding.filePath}:${finding.line}`,
        filePath: finding.filePath,
        line: finding.line,
        statusCode: 500,
        url: `/api${tc.routePath.startsWith('/') ? tc.routePath : `/${tc.routePath}`}`,
      });
    } else if (isCircular) {
      hazards.push({
        kind: 'console-error',
        code: finding.ruleId,
        message: `[Prism Sandbox] NG0200 Circular Dependency detected (${finding.ruleId}): ${finding.title} in ${finding.filePath}:${finding.line}`,
        filePath: finding.filePath,
        line: finding.line,
      });
    } else if (isSecurityGuard) {
      hazards.push({
        kind: 'console-error',
        code: finding.ruleId,
        message: `[Prism Sandbox] Route Guard Violation (${finding.ruleId}): ${finding.title} at ${finding.filePath}:${finding.line}`,
        filePath: finding.filePath,
        line: finding.line,
      });
    } else {
      hazards.push({
        kind: 'console-error',
        code: finding.ruleId,
        message: `[Prism Sandbox] Critical PR Runtime Hazard (${finding.ruleId}): ${finding.title} at ${finding.filePath}:${finding.line}`,
        filePath: finding.filePath,
        line: finding.line,
      });
    }
  }

  return { hazards, linkedFindings };
}

function buildSandboxHtmlForTestCase(
  run: ReviewRun,
  plan: PrTestPlan,
  tc: PrTestCase,
  renameHints: RenamedTestIdHint[],
  theme: 'dark' | 'light' = 'dark',
): { html: string; hazards: RuntimeHazard[] } {
  const unit = findUnitForTestCase(run, tc);
  const unitFiles = unit?.files ?? [];
  const extracted = extractControlsFromTemplates(unitFiles);
  const { hazards, linkedFindings } = collectRuntimeHazardsForTestCase(run, tc, unit);

  // Merge controls from PR templates + step/assertion selectors (ensuring renamed testids stay renamed!)
  const controls: ExtractedControl[] = [...extracted.controls];
  const existingTestIds = new Set(controls.map((c) => c.testId?.toLowerCase()).filter(Boolean));
  const existingIds = new Set(controls.map((c) => c.id?.toLowerCase()).filter(Boolean));

  const selectorSources: Array<{ selector?: string; label: string; action: PrTestCaseStep['action'] | PrTestCaseAssertion['kind'] }> = [
    ...tc.steps.map((s) => ({ selector: s.selector, label: s.label, action: s.action })),
    ...tc.assertions.map((a) => ({ selector: a.target, label: a.description, action: a.kind })),
  ];

  for (const src of selectorSources) {
    if (!src.selector) continue;
    const synth = synthesizeControlFromSelector(src.selector, src.label, src.action, renameHints);
    if (!synth) continue;

    if (synth.testId && existingTestIds.has(synth.testId.toLowerCase())) continue;
    if (synth.id && existingIds.has(synth.id.toLowerCase())) continue;

    // Also avoid duplicating a button with the exact same label
    const dupLabel = controls.some(
      (c) => c.kind === synth.kind && c.label.toLowerCase() === synth.label.toLowerCase() && !synth.testId && !synth.id,
    );
    if (dupLabel) continue;

    controls.push(synth);
    if (synth.testId) existingTestIds.add(synth.testId.toLowerCase());
    if (synth.id) existingIds.add(synth.id.toLowerCase());
  }

  // Ensure the sandbox always has realistic interactive controls even for route-smoke tests
  if (!controls.some((c) => c.kind === 'button')) {
    controls.push({
      kind: 'button',
      label: 'Refresh Data',
      testId: `${(unit?.featureCluster ?? 'view').replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-refresh-btn`,
      testIdAttr: 'data-testid',
    });
  }

  const componentTitle =
    extracted.headings[0] ||
    unit?.name ||
    tc.title ||
    'PR Preview View';

  const expectedTextTargets = tc.assertions
    .filter((a) => a.kind === 'text' && a.expected)
    .map((a) => a.expected as string);

  const normalizeSandboxRoute = (rawRoute: string): string => {
    const trimmed = (rawRoute || '/').trim();
    if (!trimmed) return '/';
    return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  };
  const initialSandboxRoute = normalizeSandboxRoute(tc.routePath || '/');
  const componentTag = plan.detectedRoutes.find(({ componentSelector }) =>
    componentSelector && tc.steps.some(({ selector }) => selector === componentSelector),
  )?.componentSelector;
  const validComponentTag = componentTag && /^[a-z][\w-]*$/i.test(componentTag) ? componentTag : undefined;

  // Preserve EVERY route in multi-route test cases (e.g. /checkout -> /confirmation -> /receipt)
  // alongside plan.detectedRoutes so trailing routes are never dropped from the sandbox virtual router.
  const routeMap = new Map<
    string,
    { path: string; componentName?: string; filePath: string; changedInPr: boolean }
  >();
  const registerSandboxRoute = (
    rawRoute: string,
    meta?: { componentName?: string; filePath?: string; changedInPr?: boolean },
  ): void => {
    const norm = normalizeSandboxRoute(rawRoute);
    if (!routeMap.has(norm)) {
      routeMap.set(norm, {
        path: norm,
        componentName: meta?.componentName ?? componentTitle,
        filePath: meta?.filePath ?? tc.sourceFilePath,
        changedInPr: meta?.changedInPr ?? true,
      });
    }
  };

  registerSandboxRoute(initialSandboxRoute);
  for (const step of tc.steps) {
    if (step.action === 'goto' && step.value) {
      registerSandboxRoute(step.value);
    }
  }
  for (const detected of plan.detectedRoutes) {
    if (routeMap.size >= 16) break;
    registerSandboxRoute(detected.path, {
      componentName: detected.componentName,
      filePath: detected.filePath,
      changedInPr: detected.changedInPr,
    });
  }
  const routesToRender = Array.from(routeMap.values());

  const riskTier = unit?.riskTier ?? (hazards.length > 0 ? 'critical' : 'low');
  const riskColorMap: Record<string, string> = {
    critical: '#ef4444',
    high: '#f97316',
    medium: '#eab308',
    low: '#22c55e',
    noise: '#64748b',
  };
  const riskColor = riskColorMap[riskTier] ?? '#38bdf8';

  const renderControlHtml = (ctrl: ExtractedControl, idx: number): string => {
    const attrs: string[] = [];
    if (ctrl.testId) {
      attrs.push(`${ctrl.testIdAttr ?? 'data-testid'}="${escapeHtml(ctrl.testId)}"`);
    }
    if (ctrl.ariaLabel) {
      attrs.push(`aria-label="${escapeHtml(ctrl.ariaLabel)}"`);
    }
    if (ctrl.id) {
      attrs.push(`id="${escapeHtml(ctrl.id)}"`);
    }
    if (ctrl.name) {
      attrs.push(`name="${escapeHtml(ctrl.name)}"`);
    }
    if (ctrl.renamedFrom) {
      attrs.push(`data-prism-renamed-from="${escapeHtml(ctrl.renamedFrom)}"`);
    }

    const extraClass = ctrl.className ? ` ${escapeHtml(ctrl.className)}` : '';
    const attrStr = attrs.length > 0 ? ` ${attrs.join(' ')}` : '';

    if (ctrl.kind === 'input') {
      return `
        <label class="field-group">
          <span class="field-label">${escapeHtml(ctrl.label)}</span>
          <input class="prism-input${extraClass}" type="${escapeHtml(ctrl.inputType ?? 'text')}" placeholder="${escapeHtml(ctrl.placeholder ?? '')}" data-prism-idx="${idx}"${attrStr} />
        </label>`;
    }
    if (ctrl.kind === 'textarea') {
      return `
        <label class="field-group">
          <span class="field-label">${escapeHtml(ctrl.label)}</span>
          <textarea class="prism-input prism-textarea${extraClass}" rows="2" placeholder="${escapeHtml(ctrl.placeholder ?? '')}" data-prism-idx="${idx}"${attrStr}></textarea>
        </label>`;
    }
    if (ctrl.kind === 'select') {
      return `
        <label class="field-group">
          <span class="field-label">${escapeHtml(ctrl.label)}</span>
          <select class="prism-input${extraClass}" data-prism-idx="${idx}"${attrStr}>
            <option value="active">Active</option>
            <option value="pending">Pending Review</option>
            <option value="completed">Completed</option>
          </select>
        </label>`;
    }
    if (ctrl.kind === 'link') {
      const rawHref = (ctrl.href ?? '#').trim();
      const isSafeHash = rawHref.startsWith('#') && !/^#?javascript:/i.test(rawHref);
      const safeHref = isSafeHash ? rawHref : '#';
      const displayHrefAttr = rawHref ? ` data-prism-href="${escapeHtml(rawHref)}"` : '';
      return `<a class="prism-link${extraClass}" href="${escapeHtml(safeHref)}"${displayHrefAttr} data-prism-action="link" data-prism-idx="${idx}"${attrStr}>${escapeHtml(ctrl.label)}</a>`;
    }

    const primaryClass = idx === 0 ? ' prism-btn--primary' : '';
    return `<button type="button" class="prism-btn${primaryClass}${extraClass}" data-prism-action="click" data-prism-idx="${idx}"${attrStr}>${escapeHtml(ctrl.label)}</button>`;
  };

  const formControls = controls.filter((c) => c.kind === 'input' || c.kind === 'textarea' || c.kind === 'select');
  const actionControls = controls.filter((c) => c.kind === 'button' || c.kind === 'link');

  const routeItemsHtml = routesToRender
    .map((r) => {
      const isActive = r.path === initialSandboxRoute;
      return `
        <div class="nav-item ${isActive ? 'nav-item--active' : ''}" data-prism-nav-route="${escapeHtml(r.path)}">
          <span class="nav-dot ${r.changedInPr ? 'nav-dot--changed' : ''}"></span>
          <span class="nav-path">${escapeHtml(r.path)}</span>
        </div>`;
    })
    .join('');

  const findingsHtml =
    linkedFindings.length > 0
      ? linkedFindings
          .slice(0, 4)
          .map(
            (f) => `
        <div class="finding-card finding-card--${escapeHtml(f.severity)}">
          <div class="finding-head">
            <span class="sev-pill sev-pill--${escapeHtml(f.severity)}">${escapeHtml(f.severity.toUpperCase())}</span>
            <span class="rule-id">${escapeHtml(f.ruleId)}</span>
          </div>
          <div class="finding-title">${escapeHtml(f.title)}</div>
          <div class="finding-loc">${escapeHtml(f.filePath)}:${f.line}</div>
        </div>`,
          )
          .join('')
      : `<div class="clean-badge">No blocking findings on this unit</div>`;

  const hazardsBannerHtml =
    hazards.length > 0
      ? `
      <div class="hazard-banner" role="alert" data-prism-hazards="${hazards.length}">
        <div class="hazard-banner__title">Runtime Hazard Signal Detected (${hazards.length})</div>
        ${hazards
          .map(
            (h) =>
              `<div class="hazard-banner__item"><strong>${escapeHtml(h.code ?? h.kind)}</strong> — ${escapeHtml(h.message)}</div>`,
          )
          .join('')}
      </div>`
      : '';

  const renameNoticeHtml = controls.some((c) => c.renamedFrom)
    ? `
      <div class="rename-banner">
        PR diff updated selector(s): ${controls
          .filter((c) => c.renamedFrom)
          .map((c) => `<code>${escapeHtml(c.renamedFrom ?? '')}</code> &rarr; <code>${escapeHtml(c.testId ?? '')}</code>`)
          .join(', ')}
      </div>`
    : '';

  const serializedHazards = JSON.stringify(hazards).replace(/</g, '\\u003c');
  const serializedRoutes = JSON.stringify(routesToRender.map((r) => r.path)).replace(/</g, '\\u003c');

  const isLight = theme === 'light';
  const html = `<!DOCTYPE html>
<html lang="en" data-prism-mode="chromium-sandbox" data-prism-route="${escapeHtml(initialSandboxRoute)}" data-prism-route-history="${escapeHtml(initialSandboxRoute)}" data-prism-known-routes="${escapeHtml(routesToRender.map((r) => r.path).join(','))}" data-prism-theme="${theme}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(componentTitle)} — PrismReview Chromium Sandbox</title>
  <style>
    :root {
      --bg: ${isLight ? '#f4f6fb' : '#0b1120'};
      --panel: ${isLight ? '#ffffff' : '#111827'};
      --surface: ${isLight ? '#eef2f9' : '#1e293b'};
      --border: ${isLight ? '#d5dfee' : '#293548'};
      --text: ${isLight ? '#0f172a' : '#f1f5f9'};
      --muted: ${isLight ? '#475569' : '#94a3b8'};
      --accent: ${isLight ? '#0284c7' : '#38bdf8'};
      --accent-2: ${isLight ? '#4f46e5' : '#6366f1'};
      --ok: ${isLight ? '#059669' : '#22c55e'};
      --warn: ${isLight ? '#d97706' : '#f59e0b'};
      --err: ${isLight ? '#dc2626' : '#ef4444'};
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
      background: ${isLight ? 'linear-gradient(180deg, #f8fafc 0%, var(--bg) 100%)' : 'radial-gradient(circle at top right, #172554 0%, var(--bg) 52%)'};
      color: var(--text);
      min-height: 100vh;
    }
    .chrome-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 18px;
      background: ${isLight ? 'rgba(255, 255, 255, 0.96)' : 'rgba(15, 23, 42, 0.94)'};
      border-bottom: 1px solid var(--border);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 700;
      font-size: 13px;
      letter-spacing: 0.02em;
    }
    .brand-badge {
      padding: 3px 8px;
      border-radius: 999px;
      background: linear-gradient(135deg, var(--accent-2), var(--accent));
      color: #fff;
      font-size: 11px;
      font-weight: 700;
    }
    .url-bar {
      flex: 1;
      max-width: 540px;
      padding: 6px 12px;
      border-radius: 8px;
      background: ${isLight ? '#f1f5f9' : '#0f172a'};
      border: 1px solid var(--border);
      color: ${isLight ? '#334155' : '#cbd5e1'};
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .meta-pills {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 11px;
    }
    .pill {
      padding: 4px 9px;
      border-radius: 6px;
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .layout {
      display: grid;
      grid-template-columns: 220px 1fr 290px;
      gap: 16px;
      padding: 18px;
      max-width: 1360px;
      margin: 0 auto;
    }
    .sidebar, .main-card, .telemetry {
      background: ${isLight ? '#ffffff' : 'rgba(17, 24, 39, 0.88)'};
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px;
    }
    .section-label {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--muted);
      margin-bottom: 10px;
      font-weight: 600;
    }
    .nav-item {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 10px;
      border-radius: 8px;
      font-size: 12px;
      color: var(--muted);
      margin-bottom: 4px;
    }
    .nav-item--active {
      background: rgba(56, 189, 248, 0.14);
      color: #e0f2fe;
      border: 1px solid rgba(56, 189, 248, 0.35);
      font-weight: 600;
    }
    .nav-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #475569;
      flex-shrink: 0;
    }
    .nav-dot--changed { background: var(--accent); }
    .main-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 14px;
    }
    h1 {
      margin: 0 0 4px 0;
      font-size: 20px;
      font-weight: 700;
      color: ${isLight ? '#0f172a' : '#f8fafc'};
    }
    .subtitle {
      font-size: 12px;
      color: var(--muted);
    }
    .risk-badge {
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      border: 1px solid ${riskColor};
      color: ${riskColor};
      background: ${isLight ? 'rgba(248, 250, 252, 0.9)' : 'rgba(15, 23, 42, 0.7)'};
      white-space: nowrap;
    }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 10px;
      margin-bottom: 16px;
    }
    .kpi-card {
      background: ${isLight ? '#f8fafc' : 'rgba(30, 41, 59, 0.65)'};
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
    }
    .kpi-label { font-size: 11px; color: var(--muted); }
    .kpi-value { font-size: 18px; font-weight: 700; margin-top: 4px; color: ${isLight ? '#0f172a' : '#f8fafc'}; }
    .hazard-banner {
      background: rgba(239, 68, 68, 0.14);
      border: 1px solid rgba(239, 68, 68, 0.5);
      border-radius: 10px;
      padding: 10px 12px;
      margin-bottom: 14px;
      font-size: 12px;
      color: #fecaca;
    }
    .hazard-banner__title { font-weight: 700; color: #fca5a5; margin-bottom: 6px; }
    .hazard-banner__item { margin-top: 4px; line-height: 1.4; }
    .rename-banner {
      background: rgba(245, 158, 11, 0.14);
      border: 1px solid rgba(245, 158, 11, 0.45);
      border-radius: 10px;
      padding: 9px 12px;
      margin-bottom: 14px;
      font-size: 12px;
      color: #fde68a;
    }
    .workspace-form {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }
    .field-group { display: flex; flex-direction: column; gap: 5px; }
    .field-label { font-size: 12px; color: #cbd5e1; font-weight: 500; }
    .prism-input {
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 8px;
      padding: 8px 10px;
      color: var(--text);
      font-size: 13px;
    }
    .actions-row {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
      margin-bottom: 14px;
    }
    .prism-btn {
      padding: 9px 15px;
      border-radius: 8px;
      border: 1px solid #334155;
      background: #1e293b;
      color: #f8fafc;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    .prism-btn--primary {
      background: linear-gradient(135deg, #2563eb, #0284c7);
      border-color: #38bdf8;
    }
    .prism-link {
      color: var(--accent);
      font-size: 13px;
      text-decoration: underline;
    }
    .status-toast {
      padding: 9px 12px;
      border-radius: 8px;
      background: rgba(34, 197, 94, 0.14);
      border: 1px solid rgba(34, 197, 94, 0.4);
      color: #bbf7d0;
      font-size: 12px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .finding-card {
      padding: 10px;
      border-radius: 9px;
      background: rgba(30, 41, 59, 0.72);
      border: 1px solid var(--border);
      margin-bottom: 8px;
    }
    .finding-head { display: flex; align-items: center; gap: 6px; margin-bottom: 4px; }
    .sev-pill { font-size: 10px; font-weight: 700; padding: 2px 6px; border-radius: 4px; }
    .sev-pill--critical { background: rgba(239, 68, 68, 0.2); color: #fca5a5; }
    .sev-pill--high { background: rgba(249, 115, 22, 0.2); color: #fdba74; }
    .sev-pill--medium { background: rgba(234, 179, 8, 0.2); color: #fde047; }
    .sev-pill--low, .sev-pill--info { background: rgba(56, 189, 248, 0.2); color: #7dd3fc; }
    .rule-id { font-size: 11px; color: var(--muted); font-family: monospace; }
    .finding-title { font-size: 12px; font-weight: 600; color: #f1f5f9; }
    .finding-loc { font-size: 11px; color: var(--muted); margin-top: 3px; font-family: monospace; }
    .clean-badge {
      padding: 10px;
      border-radius: 9px;
      background: rgba(34, 197, 94, 0.12);
      border: 1px solid rgba(34, 197, 94, 0.35);
      color: #86efac;
      font-size: 12px;
    }
    .log-list {
      margin-top: 12px;
      padding: 10px;
      border-radius: 8px;
      background: #0f172a;
      border: 1px solid var(--border);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      color: #94a3b8;
      max-height: 180px;
      overflow: hidden;
    }
    .log-entry { padding: 2px 0; color: #cbd5e1; }
  </style>
</head>
<body>
  <header class="chrome-bar">
    <div class="brand">
      <span class="brand-badge">PRISM SANDBOX</span>
      <span>${escapeHtml(run.repoName)}</span>
    </div>
    <div class="url-bar">https://prism-sandbox.local${escapeHtml(tc.routePath.startsWith('/') ? tc.routePath : `/${tc.routePath}`)}</div>
    <div class="meta-pills">
      <span class="pill">${escapeHtml(plan.detectedFramework.toUpperCase())}</span>
      <span class="pill">${escapeHtml(run.pr.headRef)}</span>
    </div>
  </header>

  <div class="layout">
    <aside class="sidebar">
      <div class="section-label">PR Routes (${routesToRender.length})</div>
      ${routeItemsHtml}
      <div class="section-label" style="margin-top:16px">Source Unit</div>
      <div style="font-size:12px;color:#cbd5e1;word-break:break-all;">${escapeHtml(tc.sourceFilePath)}</div>
    </aside>

    <main class="main-card">
      ${validComponentTag ? `<${validComponentTag} style="display:block">` : ''}
      <div class="main-header">
        <div>
          <h1>${escapeHtml(componentTitle)}</h1>
          <div class="subtitle">${escapeHtml(tc.description || tc.title)}</div>
        </div>
        <span class="risk-badge">${escapeHtml(riskTier)} risk</span>
      </div>

      ${hazardsBannerHtml}
      ${renameNoticeHtml}

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">PR Diff Churn</div>
          <div class="kpi-value">+${unit?.totalAdditions ?? run.pr.additions} / -${unit?.totalDeletions ?? run.pr.deletions}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Controls Extracted</div>
          <div class="kpi-value">${controls.length}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Interactions</div>
          <div class="kpi-value" id="prism-interaction-count">0</div>
        </div>
      </div>

      ${
        formControls.length > 0
          ? `<form class="workspace-form" onsubmit="event.preventDefault();">${formControls
              .map((c, i) => renderControlHtml(c, i))
              .join('')}</form>`
          : ''
      }

      <div class="actions-row">
        ${actionControls.map((c, i) => renderControlHtml(c, i)).join('')}
      </div>

      ${
        expectedTextTargets.length > 0
          ? `<div class="expected-context" style="font-size:12px;color:#94a3b8;margin-bottom:10px;">${expectedTextTargets
              .map((t) => `<span>${escapeHtml(t)}</span>`)
              .join(' &bull; ')}</div>`
          : ''
      }

      <div class="status-toast" id="prism-live-status" role="status">
        <span id="prism-status-text">Ready on route ${escapeHtml(tc.routePath)}</span>
        <span id="prism-status-pill">VERIFIED DOM</span>
      </div>
      ${validComponentTag ? `</${validComponentTag}>` : ''}
    </main>

    <aside class="telemetry">
      <div class="section-label">Linked PR Risk Signals</div>
      ${findingsHtml}
      <div class="section-label" style="margin-top:14px">Live DOM Telemetry</div>
      <div class="log-list" id="prism-event-log">
        <div class="log-entry">[boot] Rendered ${escapeHtml(tc.routePath)}</div>
      </div>
    </aside>
  </div>

  <script>
    (function () {
      var count = 0;
      var logEl = document.getElementById('prism-event-log');
      var statusText = document.getElementById('prism-status-text');
      var countEl = document.getElementById('prism-interaction-count');
      var urlBarEl = document.querySelector('.url-bar');
      var knownRoutes = ${serializedRoutes};
      var routeHistory = [${JSON.stringify(initialSandboxRoute).replace(/</g, '\\u003c')}];

      function appendLog(msg) {
        if (!logEl) return;
        var row = document.createElement('div');
        row.className = 'log-entry';
        row.textContent = msg;
        logEl.appendChild(row);
      }

      function normalizeVirtualRoute(raw) {
        var s = String(raw || '/').trim();
        if (!s) return '/';
        return s.charAt(0) === '/' ? s : '/' + s;
      }

      function navigateVirtualRoute(nextRoute) {
        var clean = normalizeVirtualRoute(nextRoute);
        if (knownRoutes.indexOf(clean) === -1) {
          knownRoutes.push(clean);
          document.documentElement.setAttribute('data-prism-known-routes', knownRoutes.join(','));
        }
        if (routeHistory[routeHistory.length - 1] !== clean) {
          routeHistory.push(clean);
        }
        document.documentElement.setAttribute('data-prism-route', clean);
        document.documentElement.setAttribute('data-prism-route-history', routeHistory.join(','));
        if (urlBarEl) {
          urlBarEl.textContent = 'https://prism-sandbox.local' + clean;
        }
        var navItems = document.querySelectorAll('.nav-item[data-prism-nav-route]');
        for (var n = 0; n < navItems.length; n++) {
          var item = navItems[n];
          if (item.getAttribute('data-prism-nav-route') === clean) {
            item.classList.add('nav-item--active');
          } else {
            item.classList.remove('nav-item--active');
          }
        }
        if (statusText) {
          statusText.textContent = 'Ready on route ' + clean;
        }
        appendLog('[route] ' + clean);
        window.__prismSandboxRouter.currentRoute = clean;
        return clean;
      }

      window.__prismSandboxRouter = {
        currentRoute: routeHistory[0],
        routes: knownRoutes,
        history: routeHistory,
        navigate: navigateVirtualRoute
      };

      document.addEventListener('click', function (ev) {
        var target = ev.target && ev.target.closest ? ev.target.closest('button, a') : null;
        if (!target) return;
        if (target.tagName === 'A') {
          ev.preventDefault();
          var targetHref = target.getAttribute('data-prism-href') || '';
          if (targetHref.charAt(0) === '/' && targetHref.indexOf('//') !== 0) {
            navigateVirtualRoute(targetHref);
          }
        }
        count += 1;
        if (countEl) countEl.textContent = String(count);
        var label = (target.getAttribute('data-testid') || target.textContent || 'control').trim();
        if (statusText) statusText.textContent = 'Activated: ' + label;
        appendLog('[click] ' + label);
      });

      document.addEventListener('input', function (ev) {
        var target = ev.target;
        if (!target || !('value' in target)) return;
        var label = target.getAttribute('data-testid') || target.getAttribute('name') || target.getAttribute('placeholder') || 'field';
        if (statusText) statusText.textContent = 'Updated ' + label + ' (' + String(target.value).length + ' chars)';
        appendLog('[input] ' + label + '=' + String(target.value).slice(0, 24));
      });

      var hazards = ${serializedHazards};
      for (var i = 0; i < hazards.length; i++) {
        var h = hazards[i];
        if (h.kind === 'console-error') {
          console.error(h.message);
          appendLog('[console.error] ' + (h.code || 'runtime'));
        } else if (h.kind === 'page-error') {
          appendLog('[pageerror] ' + (h.code || 'runtime'));
          setTimeout((function (msg) { return function () { throw new Error(msg); }; })(h.message), 0);
        }
      }
    })();
  </script>
</body>
</html>`;

  return { html, hazards };
}

// ============================================================================
// 5. Root-Cause Analysis & TestSprite Agent Feedback Prompt
// ============================================================================

function findProbableFileForLayer(
  layer: RootCauseLayer,
  tc: PrTestCase,
  unit: AngularUnit | undefined,
  diagnostics: RuntimeDiagnosticEvent[],
  healedSelectors: SelfHealingProposal[],
): string {
  const diagFile = diagnostics.find((d) => d.filePath)?.filePath;
  if (diagFile) return diagFile;

  if (layer === 'selector-drift') {
    return (
      healedSelectors[0]?.sourceTemplateFile ??
      unit?.files.find((f) => f.role === 'component-html' || /\.(html|tsx|jsx)$/i.test(f.path))?.path ??
      healedSelectors[0]?.specFilePath ??
      tc.sourceFilePath
    );
  }
  if (layer === 'api-network') {
    return (
      unit?.files.find((f) => f.role === 'service')?.path ??
      tc.sourceFilePath
    );
  }
  if (layer === 'ui-dom') {
    return (
      unit?.files.find((f) => f.role === 'component-html' || /\.(html|tsx|jsx)$/i.test(f.path))?.path ??
      tc.sourceFilePath
    );
  }
  if (layer === 'client-runtime') {
    return (
      unit?.files.find((f) => f.role === 'component-ts' || f.role === 'route' || f.role === 'service')?.path ??
      tc.sourceFilePath
    );
  }
  return tc.sourceFilePath;
}

function classifyRootCause(
  tc: PrTestCase,
  status: PrTestCaseResult['status'],
  diagnostics: RuntimeDiagnosticEvent[],
  healedSelectors: SelfHealingProposal[],
  steps: RuntimeStepTrace[],
  unit: AngularUnit | undefined,
): PrTestCaseResult['rootCause'] | undefined {
  if (status === 'passed' || status === 'skipped') {
    return undefined;
  }

  if (status === 'healed' && healedSelectors.length > 0) {
    const primary = healedSelectors[0];
    const probableFilePath = findProbableFileForLayer('selector-drift', tc, unit, diagnostics, healedSelectors);
    return {
      layer: 'selector-drift',
      summary: `Selector "${primary.originalSelector}" broke in live DOM and was auto-healed to "${primary.healedSelector}" (${primary.strategy}, ${Math.round(primary.confidence * 100)}% confidence).`,
      suggestedFix: `Update the test locator from \`${primary.originalSelector}\` to \`${primary.healedSelector}\` (or restore the original \`data-testid\` attribute in ${probableFilePath}).`,
      probableFilePath,
    };
  }

  const networkErr = diagnostics.find((d) => d.kind === 'network-error');
  if (networkErr) {
    const probableFilePath = findProbableFileForLayer('api-network', tc, unit, diagnostics, healedSelectors);
    return {
      layer: 'api-network',
      summary: `API / Network failure${networkErr.statusCode ? ` (HTTP ${networkErr.statusCode})` : ''}${networkErr.url ? ` on ${networkErr.url}` : ''}: ${networkErr.message}`,
      suggestedFix: `Inspect the API service & request payload/response contract in ${probableFilePath}, verify backend status handling, and ensure non-2xx errors are handled gracefully.`,
      probableFilePath,
    };
  }

  const runtimeErr = diagnostics.find((d) => d.kind === 'page-error' || d.kind === 'console-error');
  if (runtimeErr) {
    const probableFilePath = findProbableFileForLayer('client-runtime', tc, unit, diagnostics, healedSelectors);
    return {
      layer: 'client-runtime',
      summary: `Client runtime error captured during ${tc.routePath}: ${runtimeErr.message}`,
      suggestedFix: `Resolve the runtime exception / contract mismatch in ${probableFilePath}${runtimeErr.line ? `:${runtimeErr.line}` : ''}, verify caller signatures and DI/route guards, then re-run verification.`,
      probableFilePath,
    };
  }

  const selectorErr = diagnostics.find((d) => d.kind === 'selector-broken');
  if (selectorErr) {
    const isDrift = /data-testid|data-test|data-cy/i.test(selectorErr.selector ?? '');
    const layer: RootCauseLayer = isDrift ? 'selector-drift' : 'ui-dom';
    const probableFilePath = findProbableFileForLayer(layer, tc, unit, diagnostics, healedSelectors);
    return {
      layer,
      summary: `Target element "${selectorErr.selector ?? 'unknown'}" was not found or not visible on ${tc.routePath}: ${selectorErr.message}`,
      suggestedFix: `Verify the element renders in ${probableFilePath} with a stable \`data-testid\` attribute and is not gated behind an unmet condition or loading state.`,
      probableFilePath,
    };
  }

  const assertionErr = diagnostics.find((d) => d.kind === 'assertion-failed');
  if (assertionErr) {
    const probableFilePath = findProbableFileForLayer('ui-dom', tc, unit, diagnostics, healedSelectors);
    return {
      layer: 'ui-dom',
      summary: `Assertion failed on ${tc.routePath}: ${assertionErr.message}`,
      suggestedFix: `Check template rendering, route matching, and reactive state updates in ${probableFilePath}.`,
      probableFilePath,
    };
  }

  const failedStep = steps.find((s) => s.status === 'failed');
  const probableFilePath = findProbableFileForLayer('unknown', tc, unit, diagnostics, healedSelectors);
  return {
    layer: 'unknown',
    summary: failedStep?.error ?? `Verification step "${failedStep?.label ?? 'unknown'}" failed on ${tc.routePath}.`,
    suggestedFix: `Inspect ${probableFilePath} and re-run the test case against a live dev server to capture full runtime traces.`,
    probableFilePath,
  };
}

function buildAgentFeedbackPrompt(
  run: ReviewRun,
  plan: PrTestPlan,
  verification: {
    mode: 'chromium-live' | 'chromium-sandbox';
    browserName: string;
    baseUrl: string;
    status: PrRuntimeVerificationRun['status'];
    totals: PrRuntimeVerificationRun['totals'];
    results: PrTestCaseResult[];
    error?: string;
    fallbackReason?: string;
  },
): string {
  const lines: string[] = [];

  lines.push(`# PrismReview Runtime Verification Report (TestSprite Loop)`);
  lines.push('');
  lines.push(`- **Repository**: \`${run.repoName}\``);
  lines.push(`- **PR**: ${run.pr.title} (\`${run.pr.headRef}\` → \`${run.pr.baseRef}\`)`);
  lines.push(`- **Execution Mode**: \`${verification.mode}\` via **${verification.browserName}**`);
  lines.push(`- **Target Base URL**: \`${verification.baseUrl}\``);
  if (verification.fallbackReason) {
    lines.push(`- **Mode Notice**: ${verification.fallbackReason}`);
  }
  lines.push(`- **Framework**: \`${plan.detectedFramework}\``);
  lines.push(
    `- **Summary**: **${verification.status.toUpperCase()}** — ${verification.totals.passed} passed, ${verification.totals.healed} healed, ${verification.totals.failed} failed (${verification.totals.consoleErrors} console/page errors, ${verification.totals.networkErrors} network errors)`,
  );
  lines.push('');

  if (verification.error) {
    lines.push('## Execution Error');
    lines.push('');
    lines.push(verification.error);
    lines.push('');
    lines.push('## Action Required');
    lines.push('1. Ensure Google Chrome, Chromium, Brave, or Edge is installed locally (or set `PRISM_CHROME_PATH`), OR run `npx playwright install chromium`.');
    lines.push('2. Re-run PR Runtime Verification once a Chromium binary is available.');
    return lines.join('\n');
  }

  const attentionCases = verification.results.filter((r) => r.status === 'failed' || r.status === 'healed');
  const skippedCases = verification.results.filter((r) => r.status === 'skipped');
  const unobservedPaths = new Set(verification.results.flatMap((r) => r.apiObservation?.unobservedPaths ?? []));
  if (skippedCases.length > 0 || unobservedPaths.size > 0) {
    lines.push('## Coverage not exercised', '');
    for (const skipped of skippedCases) lines.push(`- Skipped: ${skipped.title}`);
    for (const path of unobservedPaths) lines.push(`- API without an observed response: \`${path}\``);
    lines.push('');
  }

  if (attentionCases.length === 0) {
    if (verification.totals.passed === 0) return lines.join('\n');
    lines.push('## Result: Executed Runtime Checks Passed');
    lines.push('');
    lines.push(
      `All ${verification.totals.passed} executed test case(s) passed in headless Chromium with 0 runtime errors, 0 broken selectors, and 0 5xx API failures.`,
    );
    return lines.join('\n');
  }

  lines.push('## Issues Requiring Fix / Selector Alignment');
  lines.push('');

  const fixChecklist: string[] = [];

  for (const res of attentionCases) {
    const icon = res.status === 'failed' ? 'FAILED' : 'HEALED';
    lines.push(`### [${icon}] ${res.title} (\`${res.routePath}\`)`);
    if (res.rootCause) {
      lines.push(`- **Root Cause Layer**: \`${res.rootCause.layer}\``);
      if (res.rootCause.probableFilePath) {
        lines.push(`- **Probable File**: \`${res.rootCause.probableFilePath}\``);
      }
      lines.push(`- **Diagnosis**: ${res.rootCause.summary}`);
      lines.push(`- **Suggested Fix**: ${res.rootCause.suggestedFix}`);
      fixChecklist.push(
        `\`${res.rootCause.probableFilePath ?? res.routePath}\` (${res.rootCause.layer}): ${res.rootCause.suggestedFix}`,
      );
    }

    if (res.diagnostics.length > 0) {
      lines.push('- **Captured Diagnostics**:');
      const seenMsg = new Set<string>();
      for (const diag of res.diagnostics.slice(0, 6)) {
        const key = `${diag.kind}:${diag.message}`;
        if (seenMsg.has(key)) continue;
        seenMsg.add(key);
        const loc = diag.filePath ? ` (${diag.filePath}${diag.line ? `:${diag.line}` : ''})` : diag.url ? ` (${diag.url})` : '';
        const code = diag.statusCode ? ` [HTTP ${diag.statusCode}]` : '';
        lines.push(`  - \`${diag.kind}\`${code}: ${diag.message}${loc}`);
      }
    }

    if (res.healedSelectors.length > 0) {
      lines.push('- **Self-Healed Selectors (Autify-style)**:');
      for (const h of res.healedSelectors) {
        lines.push(
          `  - \`${h.originalSelector}\` → \`${h.healedSelector}\` (${h.strategy}, ${Math.round(h.confidence * 100)}% confidence) — ${h.reason}`,
        );
      }
    }

    lines.push('');
  }

  if (fixChecklist.length > 0) {
    lines.push('## Exact Fix Instructions for Coding Agent');
    lines.push('');
    lines.push('Apply the following targeted fixes in this workspace, then re-run PrismReview verification:');
    lines.push('');
    fixChecklist.forEach((item, index) => {
      lines.push(`${index + 1}. ${item}`);
    });
    lines.push('');
  }

  return lines.join('\n').trim();
}

// ============================================================================
// 6. Real Playwright Step & Assertion Execution Engine
// ============================================================================

function resolveTargetUrl(baseUrl: string, routeOrUrl: string): string {
  const base = new URL(baseUrl);
  const raw = (routeOrUrl ?? '').trim();
  if (!raw) {
    return base.toString();
  }

  if (raw.includes('\0') || raw.includes('\\')) {
    throw new Error(`Blocked navigation target "${raw}": control characters and backslashes are not allowed.`);
  }

  // Block protocol-relative URLs (`//host/...`) which discard baseUrl origin
  if (raw.startsWith('//')) {
    throw new Error(`Blocked protocol-relative navigation target "${raw}": must stay within ${base.origin}.`);
  }

  // Block non-HTTP(S) schemes (e.g. file:, javascript:, data:, ftp:) both raw and after leading slashes
  const strippedLeadingSlashes = raw.replace(/^\/+/, '');
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(strippedLeadingSlashes) && !/^https?:\/\//i.test(raw)) {
    throw new Error(`Blocked navigation target "${raw}": only relative paths on ${base.origin} are allowed.`);
  }

  if (/^https?:\/\//i.test(raw)) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`Invalid navigation target URL "${raw}".`);
    }
    if (
      parsed.protocol !== base.protocol ||
      parsed.origin !== base.origin ||
      parsed.username ||
      parsed.password ||
      !isAllowedApiHostname(parsed.hostname)
    ) {
      throw new Error(
        `Blocked cross-origin navigation target "${raw}": navigation must stay strictly within ${base.origin}.`,
      );
    }
    return parsed.toString();
  }

  const normalizedRoute = raw.startsWith('/') ? raw : `/${raw}`;
  if (normalizedRoute.startsWith('//')) {
    throw new Error(`Blocked protocol-relative navigation target "${raw}": must stay within ${base.origin}.`);
  }

  let resolved: URL;
  try {
    resolved = new URL(normalizedRoute, base.origin);
  } catch {
    throw new Error(`Invalid navigation route "${raw}".`);
  }

  if (
    resolved.protocol !== base.protocol ||
    resolved.origin !== base.origin ||
    resolved.username ||
    resolved.password ||
    !isAllowedApiHostname(resolved.hostname)
  ) {
    throw new Error(
      `Blocked navigation target "${raw}": resolved URL "${resolved.toString()}" escaped ${base.origin}.`,
    );
  }

  return resolved.toString();
}

function isApiRequestUrl(url: string, resourceType: string): boolean {
  if (resourceType === 'fetch' || resourceType === 'xhr') return true;
  return /\/api(?:\/|\?|$)|\/graphql(?:\?|$)/i.test(url);
}

function matchesLiveRoute(actual: URL, expected: URL): boolean {
  const expectedPath = expected.pathname.replace(/\/+$/, '') || '/';
  const actualPath = actual.pathname.replace(/\/+$/, '') || '/';
  return actual.origin === expected.origin &&
    (actualPath === expectedPath || (expectedPath !== '/' && actualPath.startsWith(`${expectedPath}/`))) &&
    (!expected.hash.startsWith('#/') || actual.hash.split('?')[0] === expected.hash.split('?')[0]);
}

async function capturePngDataUrl(page: Page): Promise<string | undefined> {
  try {
    const buffer = await page.screenshot({
      type: 'png',
      fullPage: false,
      timeout: 3000,
    });
    return `data:image/png;base64,${buffer.toString('base64')}`;
  } catch {
    return undefined;
  }
}

async function executeTestCaseInContext(params: {
  context: BrowserContext;
  run: ReviewRun;
  plan: PrTestPlan;
  tc: PrTestCase;
  mode: 'chromium-live' | 'chromium-sandbox';
  baseUrl: string;
  enableSelfHealing: boolean;
  renameHints: RenamedTestIdHint[];
  theme?: 'dark' | 'light';
  cdpStateRef?: { active: boolean };
}): Promise<PrTestCaseResult> {
  const {
    context,
    run,
    plan,
    tc,
    mode,
    baseUrl,
    enableSelfHealing,
    renameHints,
    theme = 'dark',
    cdpStateRef,
  } = params;
  const startedAt = Date.now();
  const stepTimeoutMs = mode === 'chromium-live' ? LIVE_STEP_TIMEOUT_MS : SANDBOX_STEP_TIMEOUT_MS;

  const steps: RuntimeStepTrace[] = [];
  const diagnostics: RuntimeDiagnosticEvent[] = [];
  const apiResponsePaths = new Set<string>();
  const apiResponses = new Map<string, NonNullable<PrTestCaseResult['apiObservation']>['responses'][number]>();
  const healedSelectors: SelfHealingProposal[] = [];
  const unit = findUnitForTestCase(run, tc);

  let page: Page | null = null;
  let detachCdpGuard: (() => Promise<void>) | null = null;
  let sandboxHtmlCache: { html: string; hazards: RuntimeHazard[] } | null = null;
  let pageLoaded = false;
  let navigationFailed = false;
  let navigationErrorMsg: string | undefined;

  const loadRoute = async (routeOrUrl: string): Promise<void> => {
    if (!page) return;
    if (mode === 'chromium-live') {
      const targetUrl = resolveTargetUrl(baseUrl, routeOrUrl || tc.routePath || '/');
      const response = await page.goto(targetUrl, {
        waitUntil: 'domcontentloaded',
        timeout: LIVE_STEP_TIMEOUT_MS,
      });
      if (response && response.status() >= 400) {
        const message = `Route ${new URL(targetUrl).pathname} returned HTTP ${response.status()}.`;
        diagnostics.push({ kind: 'network-error', message, statusCode: response.status() });
        throw new Error(message);
      }
      await page.waitForLoadState('networkidle', { timeout: 1000 }).catch(() => {});
      const expected = new URL(targetUrl);
      const actual = new URL(page.url());
      if (!matchesLiveRoute(actual, expected)) {
        const message = `Expected route ${expected.pathname}, but the application opened ${actual.pathname}.`;
        diagnostics.push({ kind: 'assertion-failed', message });
        throw new Error(message);
      }
      pageLoaded = true;
      navigationFailed = false;
      navigationErrorMsg = undefined;
    } else {
      const rawSandboxRoute = (routeOrUrl || tc.routePath || '/').trim() || '/';
      const targetSandboxRoute = rawSandboxRoute.startsWith('/')
        ? rawSandboxRoute
        : `/${rawSandboxRoute}`;
      if (!sandboxHtmlCache) {
        sandboxHtmlCache = buildSandboxHtmlForTestCase(run, plan, tc, renameHints, theme);
        await page.setContent(sandboxHtmlCache.html, {
          waitUntil: 'domcontentloaded',
          timeout: LIVE_STEP_TIMEOUT_MS,
        });
        // Record any simulated API network hazards explicitly tied to critical PR API findings
        for (const h of sandboxHtmlCache.hazards) {
          if (h.kind === 'network-error') {
            diagnostics.push({
              kind: 'network-error',
              message: h.message,
              url: h.url,
              statusCode: h.statusCode ?? 500,
              filePath: h.filePath,
              line: h.line,
            });
          }
        }
      }
      await page.evaluate((nextRoute: string) => {
        const win = window as unknown as {
          __prismSandboxRouter?: { navigate: (r: string) => string };
        };
        if (win.__prismSandboxRouter && typeof win.__prismSandboxRouter.navigate === 'function') {
          win.__prismSandboxRouter.navigate(nextRoute);
          return;
        }
        const clean = nextRoute.startsWith('/') ? nextRoute : `/${nextRoute}`;
        document.documentElement.setAttribute('data-prism-route', clean);
        const urlBar = document.querySelector('.url-bar');
        if (urlBar) {
          urlBar.textContent = `https://prism-sandbox.local${clean}`;
        }
      }, targetSandboxRoute);
      await page.waitForTimeout(20);
      pageLoaded = true;
      navigationFailed = false;
      navigationErrorMsg = undefined;
    }
  };

  try {
    page = await context.newPage();
    const cdpGuard = await attachCdpSsrfGuard(context, page, mode);
    detachCdpGuard = cdpGuard.detach;
    if (cdpStateRef) {
      cdpStateRef.active = cdpGuard.attached;
    }
    page.setDefaultTimeout(stepTimeoutMs);

    // Attach real Playwright runtime listeners
    page.on('console', (msg: ConsoleMessage) => {
      if (msg.type() === 'error') {
        const loc = msg.location();
        diagnostics.push({
          kind: 'console-error',
          message: msg.text(),
          url: loc?.url || undefined,
          line: loc?.lineNumber ? loc.lineNumber + 1 : undefined,
        });
      }
    });

    page.on('pageerror', (err: Error) => {
      diagnostics.push({
        kind: 'page-error',
        message: err?.message || String(err),
        url: page?.url() || undefined,
      });
    });

    page.on('response', (res: Response) => {
      const status = res.status();
      const url = res.url();
      const resourceType = res.request().resourceType();
      const isApi = isApiRequestUrl(url, resourceType);
      const path = new URL(url).pathname;
      if (isApi) apiResponsePaths.add(path);
      const method = res.request().method();
      if (tc.apiObservation && resourceType !== 'document' && method !== 'OPTIONS') {
        const explicitApi = API_ROUTE_PATTERN.test(path) ||
          tc.apiObservation.candidatePaths.some((endpoint) => path.endsWith(endpoint));
        const dynamicFetch = (resourceType === 'fetch' || resourceType === 'xhr') && !STATIC_ASSET_PATTERN.test(path);
        if (explicitApi || dynamicFetch) {
          apiResponses.set(`${method} ${path} ${status}`, { method, path, statusCode: status });
        }
      }
      if (status >= 500 || (status >= 400 && isApi)) {
        diagnostics.push({
          kind: 'network-error',
          message: `HTTP ${status} ${res.statusText() || 'Error'} on ${res.request().method()} ${url}`,
          url,
          statusCode: status,
        });
      }
    });

    page.on('requestfailed', (req: Request) => {
      const failure = req.failure();
      const errText = failure?.errorText ?? 'Request failed';
      const url = req.url();
      const resourceType = req.resourceType();
      if (errText === 'net::ERR_ABORTED' && !isApiRequestUrl(url, resourceType)) {
        return;
      }
      // Do not falsely fail live apps when the CDP SSRF guard blocks external third-party assets (fonts/CDN/analytics).
      if (
        errText === 'net::ERR_BLOCKED_BY_CLIENT' &&
        resourceType !== 'document' &&
        !isApiRequestUrl(url, resourceType)
      ) {
        return;
      }
      diagnostics.push({
        kind: 'network-error',
        message: `Network request failed (${errText}) on ${req.method()} ${url}`,
        url,
      });
    });

    // If the test plan didn't start with a `goto` step, load the route automatically first
    const firstStepIsGoto = tc.steps.length > 0 && tc.steps[0].action === 'goto';
    if (!firstStepIsGoto) {
      try {
        await loadRoute(tc.routePath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        navigationFailed = true;
        navigationErrorMsg = msg;
        diagnostics.push({
          kind: 'network-error',
          message: `Failed to load route ${tc.routePath}: ${msg}`,
          url: tc.routePath,
        });
      }
    }

    // Execute every step in tc.steps
    for (let i = 0; i < tc.steps.length; i++) {
      const step = tc.steps[i];
      const stepStart = Date.now();
      let stepStatus: RuntimeStepTrace['status'] = 'passed';
      let stepError: string | undefined;
      let healedSelectorUsed: string | undefined;
      let stepScreenshot: string | undefined;

      try {
        if (step.action === 'goto') {
          try {
            await loadRoute(step.value || tc.routePath);
          } catch (gotoErr) {
            navigationFailed = true;
            navigationErrorMsg = gotoErr instanceof Error ? gotoErr.message : String(gotoErr);
            throw gotoErr;
          }
        } else {
          if (navigationFailed) {
            throw new Error(
              `Skipped because initial route navigation failed (${navigationErrorMsg ?? 'navigation error'}).`,
            );
          }
          if (!pageLoaded) {
            try {
              await loadRoute(tc.routePath);
            } catch (gotoErr) {
              navigationFailed = true;
              navigationErrorMsg = gotoErr instanceof Error ? gotoErr.message : String(gotoErr);
              throw gotoErr;
            }
          }

          if (step.action === 'click') {
            const selector = step.selector?.trim();
            if (!selector) {
              throw new Error(`Click step "${step.label}" is missing a selector.`);
            }
            try {
              await page.locator(selector).first().click({ timeout: stepTimeoutMs });
            } catch (clickErr) {
              if (enableSelfHealing) {
                const proposal = await attemptDomSelfHeal(
                  page,
                  selector,
                  step.label,
                  'click',
                  tc,
                  run,
                  renameHints,
                );
                if (proposal) {
                  await page.locator(proposal.healedSelector).first().click({ timeout: stepTimeoutMs });
                  stepStatus = 'healed';
                  healedSelectorUsed = proposal.healedSelector;
                  healedSelectors.push(proposal);
                } else {
                  diagnostics.push({
                    kind: 'selector-broken',
                    message: clickErr instanceof Error ? clickErr.message : String(clickErr),
                    selector,
                  });
                  throw clickErr;
                }
              } else {
                diagnostics.push({
                  kind: 'selector-broken',
                  message: clickErr instanceof Error ? clickErr.message : String(clickErr),
                  selector,
                });
                throw clickErr;
              }
            }
          } else if (step.action === 'fill') {
            const selector = step.selector?.trim();
            const value = step.value ?? 'prism-verification-input';
            if (!selector) {
              throw new Error(`Fill step "${step.label}" is missing a selector.`);
            }
            try {
              await page.locator(selector).first().fill(value, { timeout: stepTimeoutMs });
            } catch (fillErr) {
              if (enableSelfHealing) {
                const proposal = await attemptDomSelfHeal(
                  page,
                  selector,
                  step.label,
                  'fill',
                  tc,
                  run,
                  renameHints,
                );
                if (proposal) {
                  await page.locator(proposal.healedSelector).first().fill(value, { timeout: stepTimeoutMs });
                  stepStatus = 'healed';
                  healedSelectorUsed = proposal.healedSelector;
                  healedSelectors.push(proposal);
                } else {
                  diagnostics.push({
                    kind: 'selector-broken',
                    message: fillErr instanceof Error ? fillErr.message : String(fillErr),
                    selector,
                  });
                  throw fillErr;
                }
              } else {
                diagnostics.push({
                  kind: 'selector-broken',
                  message: fillErr instanceof Error ? fillErr.message : String(fillErr),
                  selector,
                });
                throw fillErr;
              }
            }
          } else if (step.action === 'wait') {
            if (step.selector?.trim()) {
              const selector = step.selector.trim();
              try {
                await page.locator(selector).first().waitFor({ state: 'visible', timeout: stepTimeoutMs });
              } catch (waitErr) {
                if (enableSelfHealing) {
                  const proposal = await attemptDomSelfHeal(
                    page,
                    selector,
                    step.label,
                    'wait',
                    tc,
                    run,
                    renameHints,
                  );
                  if (proposal) {
                    await page.locator(proposal.healedSelector).first().waitFor({ state: 'visible', timeout: stepTimeoutMs });
                    stepStatus = 'healed';
                    healedSelectorUsed = proposal.healedSelector;
                    healedSelectors.push(proposal);
                  } else {
                    diagnostics.push({
                      kind: 'selector-broken',
                      message: waitErr instanceof Error ? waitErr.message : String(waitErr),
                      selector,
                    });
                    throw waitErr;
                  }
                } else {
                  diagnostics.push({
                    kind: 'selector-broken',
                    message: waitErr instanceof Error ? waitErr.message : String(waitErr),
                    selector,
                  });
                  throw waitErr;
                }
              }
            } else {
              const rawWait = step.value?.trim().toLowerCase();
              if (rawWait === 'networkidle') {
                if (mode === 'chromium-live') {
                  await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
                } else {
                  await page.waitForLoadState('load', { timeout: 500 }).catch(() => {});
                }
              } else {
                const requestedMs = rawWait && /^\d+$/.test(rawWait) ? Number(rawWait) : 150;
                const waitMs =
                  mode === 'chromium-sandbox'
                    ? Math.min(Math.max(requestedMs, 20), 60)
                    : Math.min(Math.max(requestedMs, 30), 1200);
                await page.waitForTimeout(waitMs);
              }
            }
          } else if (step.action === 'assert') {
            const selector = step.selector?.trim();
            if (selector) {
              let effectiveSelector = selector;
              try {
                await page.locator(selector).first().waitFor({ state: 'visible', timeout: stepTimeoutMs });
              } catch (assertErr) {
                if (enableSelfHealing) {
                  const proposal = await attemptDomSelfHeal(
                    page,
                    selector,
                    step.label,
                    'assert',
                    tc,
                    run,
                    renameHints,
                  );
                  if (proposal) {
                    await page.locator(proposal.healedSelector).first().waitFor({ state: 'visible', timeout: stepTimeoutMs });
                    effectiveSelector = proposal.healedSelector;
                    stepStatus = 'healed';
                    healedSelectorUsed = proposal.healedSelector;
                    healedSelectors.push(proposal);
                  } else {
                    diagnostics.push({
                      kind: 'selector-broken',
                      message: assertErr instanceof Error ? assertErr.message : String(assertErr),
                      selector,
                    });
                    throw assertErr;
                  }
                } else {
                  diagnostics.push({
                    kind: 'selector-broken',
                    message: assertErr instanceof Error ? assertErr.message : String(assertErr),
                    selector,
                  });
                  throw assertErr;
                }
              }

              if (step.value) {
                const actualText = ((await page.locator(effectiveSelector).first().textContent()) ?? '').trim();
                if (!actualText.toLowerCase().includes(step.value.toLowerCase())) {
                  const msg = `Expected "${effectiveSelector}" to contain "${step.value}", got "${actualText.slice(0, 120)}".`;
                  diagnostics.push({ kind: 'assertion-failed', message: msg, selector: effectiveSelector });
                  throw new Error(msg);
                }
              }
            } else if (step.value) {
              const bodyText = await page.evaluate(() => document.body?.innerText ?? '');
              if (!bodyText.toLowerCase().includes(step.value.toLowerCase())) {
                const msg = `Expected page text to include "${step.value}".`;
                diagnostics.push({ kind: 'assertion-failed', message: msg });
                throw new Error(msg);
              }
            } else {
              const lowerLabel = step.label.toLowerCase();
              const checksConsole =
                lowerLabel.includes('console') || lowerLabel.includes('ng0');
              const checksPageError =
                lowerLabel.includes('page error') ||
                lowerLabel.includes('uncaught') ||
                lowerLabel.includes('rejection');
              const checks5xx = lowerLabel.includes('5xx') || lowerLabel.includes('http');

              if (checksConsole || checksPageError || checks5xx) {
                const failures: string[] = [];
                if (checksConsole) {
                  const consoleErrs = diagnostics.filter((d) => d.kind === 'console-error');
                  if (consoleErrs.length > 0) {
                    failures.push(`${consoleErrs.length} console.error(s)`);
                  }
                }
                if (checksPageError) {
                  const pageErrs = diagnostics.filter((d) => d.kind === 'page-error');
                  if (pageErrs.length > 0) {
                    failures.push(`${pageErrs.length} uncaught page error(s)`);
                  }
                }
                if (checks5xx) {
                  const netErrs = diagnostics.filter(
                    (d) =>
                      d.kind === 'network-error' &&
                      ((d.statusCode ?? 0) >= 500 || d.statusCode === undefined),
                  );
                  if (netErrs.length > 0) {
                    failures.push(`${netErrs.length} HTTP 5xx/network failure(s)`);
                  }
                }
                if (failures.length > 0) {
                  throw new Error(`Runtime health check failed: ${failures.join(', ')} detected.`);
                }
              } else {
                const hasContent = await page.evaluate(() => (document.body?.innerText ?? '').trim().length > 0);
                if (!hasContent) {
                  const msg = 'Page rendered empty body content.';
                  diagnostics.push({ kind: 'assertion-failed', message: msg });
                  throw new Error(msg);
                }
              }
            }
          } else if (step.action === 'screenshot') {
            stepScreenshot = await capturePngDataUrl(page);
          }
        }
      } catch (err) {
        stepStatus = 'failed';
        stepError = err instanceof Error ? err.message : String(err);
      }

      steps.push({
        stepIndex: i,
        label: step.label,
        status: stepStatus,
        durationMs: Date.now() - stepStart,
        ...(stepError ? { error: stepError } : {}),
        ...(healedSelectorUsed ? { healedSelector: healedSelectorUsed } : {}),
        ...(stepScreenshot ? { screenshotDataUrl: stepScreenshot } : {}),
      });
    }

    // Evaluate PrTestCaseAssertions
    let assertionFailed = navigationFailed;
    for (const assertion of navigationFailed ? [] : tc.assertions) {
      const endpoint = assertion.target;
      if (mode === 'chromium-live' && assertion.kind === 'no-5xx' &&
          endpoint && endpoint !== '/api/' &&
          ![...apiResponsePaths].some((pathname) => pathname.endsWith(endpoint))) {
        diagnostics.push({
          kind: 'assertion-failed',
          message: `No API response observed for ${endpoint}. Exercise the feature that calls this endpoint and run the check again.`,
        });
        assertionFailed = true;
        continue;
      }
      const ok = await evaluateAssertion({
        page,
        assertion,
        tc,
        run,
        mode,
        stepTimeoutMs,
        enableSelfHealing,
        renameHints,
        diagnostics,
        healedSelectors,
      });
      if (!ok) {
        assertionFailed = true;
      }
    }

    // Capture real Chromium final PNG screenshot
    const finalScreenshotDataUrl = await capturePngDataUrl(page);

    const hasStepFailure = steps.some((s) => s.status === 'failed');
    const hasPageError = diagnostics.some((d) => d.kind === 'page-error');
    const hasConsoleError = diagnostics.some((d) => d.kind === 'console-error');
    const has5xxNetworkError = diagnostics.some(
      (d) =>
        d.kind === 'network-error' &&
        ((d.statusCode ?? 0) >= 500 ||
          (d.statusCode === undefined && !d.message.includes('ERR_BLOCKED_BY_CLIENT'))),
    );
    const expectsConsoleClean =
      tc.category === 'console-health' ||
      mode === 'chromium-sandbox' ||
      tc.assertions.some((a) => a.kind === 'no-console-error') ||
      tc.assertions.length === 0;

    let status: PrTestCaseResult['status'];
    if (
      hasStepFailure ||
      assertionFailed ||
      hasPageError ||
      has5xxNetworkError ||
      (hasConsoleError && expectsConsoleClean)
    ) {
      status = 'failed';
    } else if (tc.apiObservation && apiResponses.size === 0) {
      status = 'skipped';
    } else if (healedSelectors.length > 0 || steps.some((s) => s.status === 'healed')) {
      status = 'healed';
    } else {
      status = 'passed';
    }

    const rootCause = classifyRootCause(tc, status, diagnostics, healedSelectors, steps, unit);
    const responses = [...apiResponses.values()];
    const apiObservation = tc.apiObservation && {
      responses: responses.slice(0, 50),
      unobservedPaths: tc.apiObservation.candidatePaths.filter((endpoint) =>
        !responses.some(({ path }) => path.endsWith(endpoint)),
      ),
      ...(status === 'skipped' ? { skipReason: 'no-api-responses' as const } : {}),
    };

    return {
      testCaseId: tc.id,
      title: tc.title,
      routePath: tc.routePath,
      status,
      ...(apiObservation ? { apiObservation } : {}),
      durationMs: Date.now() - startedAt,
      steps,
      diagnostics,
      ...(rootCause ? { rootCause } : {}),
      ...(finalScreenshotDataUrl ? { finalScreenshotDataUrl } : {}),
      healedSelectors,
    };
  } finally {
    if (detachCdpGuard) {
      await detachCdpGuard().catch(() => {});
    }
    if (page) {
      await page.close().catch(() => {});
    }
  }
}

async function evaluateAssertion(params: {
  page: Page;
  assertion: PrTestCaseAssertion;
  tc: PrTestCase;
  run: ReviewRun;
  mode: 'chromium-live' | 'chromium-sandbox';
  stepTimeoutMs: number;
  enableSelfHealing: boolean;
  renameHints: RenamedTestIdHint[];
  diagnostics: RuntimeDiagnosticEvent[];
  healedSelectors: SelfHealingProposal[];
}): Promise<boolean> {
  const { page, assertion, tc, run, mode, stepTimeoutMs, enableSelfHealing, renameHints, diagnostics, healedSelectors } = params;

  try {
    switch (assertion.kind) {
      case 'no-console-error': {
        const errs = diagnostics.filter((d) => d.kind === 'console-error');
        if (errs.length > 0) {
          diagnostics.push({
            kind: 'assertion-failed',
            message: `${assertion.description} (${errs.length} console error(s) detected)`,
          });
          return false;
        }
        return true;
      }
      case 'no-page-error': {
        const errs = diagnostics.filter((d) => d.kind === 'page-error');
        if (errs.length > 0) {
          diagnostics.push({
            kind: 'assertion-failed',
            message: `${assertion.description} (${errs.length} uncaught page error(s) detected)`,
          });
          return false;
        }
        return true;
      }
      case 'no-5xx': {
        const errs = diagnostics.filter((d) => d.kind === 'network-error' && (d.statusCode ?? 500) >= 500);
        if (errs.length > 0) {
          diagnostics.push({
            kind: 'assertion-failed',
            message: `${assertion.description} (${errs.length} HTTP 5xx/API failure(s) detected)`,
          });
          return false;
        }
        return true;
      }
      case 'url-matches': {
        const expected = assertion.expected ?? tc.routePath;
        if (!expected) return true;
        const currentUrl =
          mode === 'chromium-sandbox'
            ? await page.evaluate(() => document.documentElement.getAttribute('data-prism-route') ?? window.location.href)
            : page.url();
        const matches = mode === 'chromium-sandbox'
          ? currentUrl === expected
          : matchesLiveRoute(new URL(currentUrl), new URL(expected, currentUrl));
        if (!matches) {
          diagnostics.push({
            kind: 'assertion-failed',
            message: `${assertion.description} — expected route/URL to match "${expected}", got "${currentUrl}"`,
          });
          return false;
        }
        return true;
      }
      case 'visible': {
        const target = assertion.target?.trim();
        if (!target) return true;
        try {
          await page.locator(target).first().waitFor({ state: 'visible', timeout: stepTimeoutMs });
          return true;
        } catch {
          if (enableSelfHealing) {
            const proposal = await attemptDomSelfHeal(
              page,
              target,
              assertion.description,
              'assert',
              tc,
              run,
              renameHints,
            );
            if (proposal) {
              await page.locator(proposal.healedSelector).first().waitFor({ state: 'visible', timeout: stepTimeoutMs });
              healedSelectors.push(proposal);
              return true;
            }
          }
          diagnostics.push({
            kind: 'selector-broken',
            message: `${assertion.description} — selector "${target}" not visible`,
            selector: target,
          });
          return false;
        }
      }
      case 'selector-exists': {
        const target = assertion.target?.trim();
        if (!target) return true;
        const count = await page.locator(target).count();
        if (count > 0) return true;
        if (enableSelfHealing) {
          const proposal = await attemptDomSelfHeal(
            page,
            target,
            assertion.description,
            'assert',
            tc,
            run,
            renameHints,
          );
          if (proposal) {
            healedSelectors.push(proposal);
            return true;
          }
        }
        diagnostics.push({
          kind: 'selector-broken',
          message: `${assertion.description} — selector "${target}" does not exist in DOM`,
          selector: target,
        });
        return false;
      }
      case 'text': {
        const expected = assertion.expected?.trim();
        if (!expected) return true;
        const target = assertion.target?.trim();
        const actual = target
          ? ((await page.locator(target).first().textContent({ timeout: stepTimeoutMs }).catch(() => '')) ?? '')
          : await page.evaluate(() => document.body?.innerText ?? '');
        if (!actual.toLowerCase().includes(expected.toLowerCase())) {
          diagnostics.push({
            kind: 'assertion-failed',
            message: `${assertion.description} — expected text "${expected}" not found`,
            selector: target,
          });
          return false;
        }
        return true;
      }
      default:
        return true;
    }
  } catch (err) {
    diagnostics.push({
      kind: 'assertion-failed',
      message: `${assertion.description}: ${err instanceof Error ? err.message : String(err)}`,
      selector: assertion.target,
    });
    return false;
  }
}

// ============================================================================
// 7. Public Entrypoint: runPrRuntimeVerification
// ============================================================================

function selectTestCases(plan: PrTestPlan, req?: RunPrVerificationRequest): PrTestCase[] {
  const requestedIds = req?.testCaseIds?.filter(Boolean);
  if (requestedIds && requestedIds.length > 0) {
    const idSet = new Set(requestedIds);
    return plan.testCases.filter((tc) => idSet.has(tc.id)).slice(0, MAX_TEST_CASES);
  }
  return plan.testCases.slice(0, MAX_TEST_CASES);
}

function clampViewport(viewport?: { width: number; height: number }): { width: number; height: number } {
  const rawWidth = viewport?.width ?? DEFAULT_VIEWPORT.width;
  const rawHeight = viewport?.height ?? DEFAULT_VIEWPORT.height;
  return {
    width: Math.min(2560, Math.max(320, Math.round(rawWidth))),
    height: Math.min(1600, Math.max(240, Math.round(rawHeight))),
  };
}

export async function runPrRuntimeVerification(
  run: ReviewRun,
  plan: PrTestPlan,
  req?: RunPrVerificationRequest & { theme?: 'dark' | 'light'; allowSandboxFallback?: boolean },
): Promise<
  PrRuntimeVerificationRun & {
    fallbackReason?: string;
    mode?: 'live-url' | 'chromium-sandbox';
    unreachable?: boolean;
  }
> {
  const verificationId = `verify-${crypto.randomBytes(6).toString('hex')}`;
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const enableSelfHealing = req?.enableSelfHealing !== false;
  const viewport = clampViewport(req?.viewport);
  const selectedCases = selectTestCases(plan, req);
  if (selectedCases.length === 0) {
    throw Object.assign(new Error('Không có kịch bản E2E phù hợp để chạy. Kiểm tra route đã phát hiện hoặc chọn lại kịch bản.'), { statusCode: 400 });
  }
  const sandboxTheme: 'dark' | 'light' = req?.theme === 'light' ? 'light' : 'dark';
  const allowSandboxFallback = req?.allowSandboxFallback === true;

  // 1. Detect local Chromium executable (zero-download)
  const detectedBrowser = await detectLocalChromiumExecutable();

  // 2. Validate & probe live baseUrl (if provided in req.baseUrl) with SSRF guard
  const rawReqUrl = req?.baseUrl?.trim();
  const urlValidation = rawReqUrl ? validateLiveHttpBaseUrl(rawReqUrl) : null;
  const normalizedReqUrl = urlValidation && urlValidation.ok ? urlValidation.url : null;
  const liveReachable = normalizedReqUrl ? await probeLiveBaseUrl(normalizedReqUrl) : false;

  // Q-05: When user explicitly passes a non-empty baseUrl that is invalid/SSRF-blocked or unreachable,
  // NEVER silently fall back to chromium-sandbox and return status:'passed' (unless allowSandboxFallback: true and URL is safe).
  if (rawReqUrl && !liveReachable) {
    const ssrfBlocked = Boolean(urlValidation && !urlValidation.ok && urlValidation.ssrfBlocked);
    if (ssrfBlocked || !allowSandboxFallback) {
      const errorMessage =
        urlValidation && !urlValidation.ok
          ? urlValidation.error
          : `Không kết nối được Live URL tại ${normalizedReqUrl ?? rawReqUrl} (ECONNREFUSED / timeout). Kiểm tra lại dev server hoặc để trống baseUrl để chạy PR Sandbox.`;
      const completedAt = new Date().toISOString();
      const failedResults: PrTestCaseResult[] = selectedCases.map((tc) => ({
        testCaseId: tc.id,
        title: tc.title,
        routePath: tc.routePath,
        status: 'failed',
        durationMs: 0,
        steps: [],
        diagnostics: [
          {
            kind: 'network-error',
            message: errorMessage,
            url: normalizedReqUrl ?? rawReqUrl,
          },
        ],
        rootCause: {
          layer: 'api-network',
          summary: errorMessage,
          suggestedFix: ssrfBlocked
            ? 'Use a valid local loopback or RFC1918 private LAN http(s) URL (e.g. http://localhost:4200).'
            : `Start the local dev server at ${normalizedReqUrl ?? rawReqUrl}, or omit baseUrl to run PR Sandbox.`,
          probableFilePath: tc.sourceFilePath,
        },
        healedSelectors: [],
      }));
      const failedTotals = {
        total: selectedCases.length,
        passed: 0,
        healed: 0,
        failed: selectedCases.length,
        consoleErrors: 0,
        networkErrors: Math.max(1, selectedCases.length),
      };
      const targetDisplayUrl = normalizedReqUrl ?? rawReqUrl;
      return {
        id: verificationId,
        runId: run.id,
        planId: plan.id,
        baseUrl: targetDisplayUrl,
        mode: 'live-url',
        startedAt,
        completedAt,
        durationMs: Date.now() - startedMs,
        browserInfo: {
          name: detectedBrowser.name,
          executablePath: detectedBrowser.executablePath,
          mode: 'chromium-live',
        },
        status: 'failed',
        unreachable: !ssrfBlocked,
        totals: failedTotals,
        results: failedResults,
        agentFeedbackPrompt: buildAgentFeedbackPrompt(run, plan, {
          mode: 'chromium-live',
          browserName: detectedBrowser.name,
          baseUrl: targetDisplayUrl,
          status: 'failed',
          totals: failedTotals,
          results: failedResults,
          error: errorMessage,
        }),
        error: errorMessage,
      };
    }
  }

  const mode: 'chromium-live' | 'chromium-sandbox' = liveReachable ? 'chromium-live' : 'chromium-sandbox';
  let fallbackReason: string | undefined;
  if (rawReqUrl && !liveReachable) {
    fallbackReason = normalizedReqUrl
      ? `Không kết nối được ${normalizedReqUrl} — đang hiển thị PR Sandbox`
      : `URL "${rawReqUrl}" không hợp lệ — đang hiển thị PR Sandbox`;
  }
  const effectiveBaseUrl = liveReachable
    ? (normalizedReqUrl as string)
    : 'sandbox://prism-preview';

  // 3. Extract PR diff data-testid rename hints for Autify-style self-healing
  const renameHints = extractRenamedTestIds(run);

  let loadedAuth: Awaited<ReturnType<typeof loadAuthStorageState>> = null;
  if (req?.authProfileId && req.authProfileId.trim().length > 0) {
    try {
      loadedAuth = await loadAuthStorageState(req.authProfileId.trim());
    } catch (authErr) {
      const err = new Error(
        `Failed to load auth profile "${req.authProfileId}": ${authErr instanceof Error ? authErr.message : String(authErr)}`,
      ) as Error & { statusCode?: number };
      err.statusCode = 400;
      throw err;
    }
    if (!loadedAuth) {
      const err = new Error(
        `Auth profile "${req.authProfileId}" not found.`,
      ) as Error & { statusCode?: number };
      err.statusCode = 400;
      throw err;
    }
  }
  const playwrightStorageState = loadedAuth
    ? {
        cookies: loadedAuth.storageState.cookies.map((c) => ({
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path,
          expires: typeof c.expires === 'number' ? c.expires : -1,
          httpOnly: Boolean(c.httpOnly),
          secure: Boolean(c.secure),
          sameSite: c.sameSite ?? ('Lax' as const),
        })),
        origins: loadedAuth.storageState.origins.map((o) => ({
          origin: o.origin,
          localStorage: o.localStorage.map((entry) => ({
            name: entry.name,
            value: entry.value,
          })),
        })),
      }
    : undefined;

  let browser: Browser | null = null;

  try {
    try {
      const safeTmpDir = ensureWritableTmpDir();
      browser = await chromium.launch({
        headless: true,
        ...(detectedBrowser.executablePath ? { executablePath: detectedBrowser.executablePath } : {}),
        env: { ...process.env, TMPDIR: safeTmpDir },
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
      });
    } catch (launchErr) {
      const launchMsg = launchErr instanceof Error ? launchErr.message : String(launchErr);
      const friendlyError =
        `No usable Chromium browser could be launched (${launchMsg}). ` +
        `Install Google Chrome / Chromium / Brave / Edge locally, set PRISM_CHROME_PATH, or run: npx playwright install chromium`;
      const completedAt = new Date().toISOString();
      const emptyTotals = {
        total: selectedCases.length,
        passed: 0,
        healed: 0,
        failed: 0,
        consoleErrors: 0,
        networkErrors: 0,
      };
      return {
        id: verificationId,
        runId: run.id,
        planId: plan.id,
        baseUrl: effectiveBaseUrl,
        startedAt,
        completedAt,
        durationMs: Date.now() - startedMs,
        browserInfo: {
          name: detectedBrowser.name,
          executablePath: detectedBrowser.executablePath,
          mode,
        },
        status: 'error',
        totals: emptyTotals,
        results: [],
        agentFeedbackPrompt: buildAgentFeedbackPrompt(run, plan, {
          mode,
          browserName: detectedBrowser.name,
          baseUrl: effectiveBaseUrl,
          status: 'error',
          totals: emptyTotals,
          results: [],
          error: friendlyError,
          fallbackReason,
        }),
        error: friendlyError,
        ...(fallbackReason ? { fallbackReason } : {}),
      };
    }

    const results: PrTestCaseResult[] = new Array(selectedCases.length);
    const concurrency = Math.max(
      1,
      Math.min(
        selectedCases.length,
        mode === 'chromium-sandbox' ? SANDBOX_CONCURRENCY : LIVE_CONCURRENCY,
      ),
    );
    let nextCaseIndex = 0;

    const runWorker = async (): Promise<void> => {
      while (true) {
        const idx = nextCaseIndex;
        nextCaseIndex += 1;
        if (idx >= selectedCases.length) return;
        const tc = selectedCases[idx];
        if (mode === 'chromium-sandbox' && tc.apiObservation) {
          results[idx] = {
            testCaseId: tc.id, title: tc.title, routePath: tc.routePath,
            status: 'skipped', durationMs: 0, steps: [], diagnostics: [], healedSelectors: [],
            apiObservation: { responses: [], unobservedPaths: tc.apiObservation.candidatePaths, skipReason: 'sandbox' },
          };
          continue;
        }
        let context: BrowserContext | null = null;
        try {
          context = await browser!.newContext({
            viewport,
            colorScheme: sandboxTheme,
            // Only ignore self-signed TLS certs for verified loopback HTTPS dev servers
            ignoreHTTPSErrors: mode === 'chromium-live' && isLoopbackHttpsUrl(effectiveBaseUrl),
            ...(playwrightStorageState ? { storageState: playwrightStorageState } : {}),
          });
          // Enforce SSRF & offline isolation in BOTH live and sandbox modes:
          // - In chromium-sandbox mode: abort ALL outbound http/https/file/ws requests (only about/data/blob/sandbox allowed)
          // - In chromium-live mode: CDP Fetch.enable intercepts every 301/302/307/308 redirect hop before Chromium connects,
          //   and context.route enforces host/protocol validation (plus manual redirect validation fallback if CDP unavailable)
          const cdpStateRef = { active: false };
          context.on('page', (popupPage) => {
            void attachCdpSsrfGuard(context!, popupPage, mode);
          });
          await context.route('**/*', (route) =>
            handleRouteWithManualRedirectGuard(route, mode, cdpStateRef.active),
          );
          results[idx] = await executeTestCaseInContext({
            context,
            run,
            plan,
            tc,
            mode,
            baseUrl: effectiveBaseUrl,
            enableSelfHealing,
            renameHints,
            theme: sandboxTheme,
            cdpStateRef,
          });
        } catch (caseErr) {
          const errMsg = caseErr instanceof Error ? caseErr.message : String(caseErr);
          results[idx] = {
            testCaseId: tc.id,
            title: tc.title,
            routePath: tc.routePath,
            status: 'failed',
            durationMs: 0,
            steps: [],
            diagnostics: [{ kind: 'page-error', message: errMsg }],
            rootCause: {
              layer: 'client-runtime',
              summary: `Unhandled Chromium execution failure on ${tc.routePath}: ${errMsg}`,
              suggestedFix: `Inspect ${tc.sourceFilePath} and verify the page renders cleanly without crashing the browser context.`,
              probableFilePath: tc.sourceFilePath,
            },
            healedSelectors: [],
          };
        } finally {
          if (context) {
            await context.close().catch(() => {});
          }
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => runWorker()));

    const totals = {
      total: results.length,
      passed: results.filter((r) => r.status === 'passed').length,
      healed: results.filter((r) => r.status === 'healed').length,
      failed: results.filter((r) => r.status === 'failed').length,
      consoleErrors: results.reduce(
        (acc, r) => acc + r.diagnostics.filter((d) => d.kind === 'console-error' || d.kind === 'page-error').length,
        0,
      ),
      networkErrors: results.reduce(
        (acc, r) => acc + r.diagnostics.filter((d) => d.kind === 'network-error').length,
        0,
      ),
    };

    const overallStatus: PrRuntimeVerificationRun['status'] =
      totals.failed > 0
        ? 'failed'
        : totals.healed > 0
          ? 'healed'
          : totals.passed > 0 ? 'passed' : 'skipped';

    const completedAt = new Date().toISOString();
    const agentFeedbackPrompt = buildAgentFeedbackPrompt(run, plan, {
      mode,
      browserName: detectedBrowser.name,
      baseUrl: effectiveBaseUrl,
      status: overallStatus,
      totals,
      results,
      fallbackReason,
    });

    const finalVerification: PrRuntimeVerificationRun & {
      fallbackReason?: string;
      mode?: 'live-url' | 'chromium-sandbox';
    } = {
      id: verificationId,
      runId: run.id,
      planId: plan.id,
      baseUrl: effectiveBaseUrl,
      mode: mode === 'chromium-live' ? 'live-url' : 'chromium-sandbox',
      startedAt,
      completedAt,
      durationMs: Date.now() - startedMs,
      browserInfo: {
        name: detectedBrowser.name,
        executablePath: detectedBrowser.executablePath,
        mode,
      },
      status: overallStatus,
      totals,
      results,
      agentFeedbackPrompt,
      ...(loadedAuth
        ? {
            authProfileUsed: {
              id: loadedAuth.profile.id,
              name: loadedAuth.profile.name,
              role: loadedAuth.profile.role,
            },
          }
        : {}),
      ...(fallbackReason ? { fallbackReason } : {}),
    };

    return finalVerification;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}
