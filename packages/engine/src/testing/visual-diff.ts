import crypto from 'node:crypto';
import fsSync, { constants as fsConstants } from 'node:fs';
import https from 'node:https';
import type {
  AngularUnit,
  Finding,
  ParsedFileDiff,
  ReviewRun,
  VisualDiffEntry,
  VisualDiffRegion,
  VisualRegressionReport,
  VisualRegressionRequest,
} from '@prism/shared';
import pixelmatch from 'pixelmatch';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
  type Route,
} from 'playwright-core';
import { PNG } from 'pngjs';
import { isAllowedApiHostname } from './api-runner.js';
import { ensureWritableTmpDir } from './playwright-runner.js';
import { generatePrTestPlan } from './pr-test-planner.js';

// ============================================================================
// Pixel-Level Visual Regression Diff Engine (Headless Chromium + pngjs + pixelmatch)
// ============================================================================

const DEFAULT_VIEWPORT = { width: 1120, height: 680 } as const;
const MAX_FULL_PAGE_HEIGHT = 4000;
const MAX_LIVE_ROUTES = 4;
const MAX_SANDBOX_UNITS = 3;
const MAX_DIFF_REGIONS = 4;
const TILE_SIZE = 32;
const MIN_TILE_DIFF_PIXELS = 8;
const DIFF_COLOR: [number, number, number] = [244, 63, 94];
const DIFF_COLOR_ALT: [number, number, number] = [245, 158, 11];

const CHROME_CANDIDATE_PATHS = [
  // macOS
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  // Linux
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
  '/usr/bin/brave-browser',
  '/usr/bin/microsoft-edge',
  // Windows
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
];

function detectChromiumExecutable(): string {
  const envCandidates = [
    process.env.PRISM_CHROME_PATH,
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,
  ].filter((p): p is string => typeof p === 'string' && p.trim().length > 0);

  for (const candidate of [...envCandidates, ...CHROME_CANDIDATE_PATHS]) {
    try {
      const accessMode = process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK;
      fsSync.accessSync(candidate, accessMode);
      if (fsSync.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore inaccessible candidate
    }
  }

  try {
    const pwBundled = chromium.executablePath();
    if (pwBundled && fsSync.existsSync(pwBundled)) {
      return pwBundled;
    }
  } catch {
    // Ignore if Playwright browser binary is not installed
  }

  throw new Error(
    'Không tìm thấy trình duyệt Chrome/Chromium trên máy. Vui lòng cài Google Chrome/Chromium hoặc thiết lập biến môi trường PRISM_CHROME_PATH.',
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function normalizeViewport(reqViewport?: { width: number; height: number }): {
  width: number;
  height: number;
} {
  if (!reqViewport) {
    return { ...DEFAULT_VIEWPORT };
  }
  const width = Number.isFinite(reqViewport.width)
    ? clamp(Math.round(reqViewport.width), 320, 1920)
    : DEFAULT_VIEWPORT.width;
  const height = Number.isFinite(reqViewport.height)
    ? clamp(Math.round(reqViewport.height), 240, 1200)
    : DEFAULT_VIEWPORT.height;
  return { width, height };
}

function validateVisualHttpUrl(raw?: string): {
  ok: true;
  url: string;
} | {
  ok: false;
  error: string;
  ssrfBlocked: boolean;
} {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return { ok: false, error: 'URL is empty.', ssrfBlocked: false };
  }

  let candidate = trimmed;
  const hasExplicitScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate);
  if (!hasExplicitScheme) {
    if (/^(?:javascript|data|file|mailto|blob|ftp|ws|wss):/i.test(candidate)) {
      return {
        ok: false,
        error: `Blocked visual diff URL "${trimmed}": only http: and https: protocols are allowed.`,
        ssrfBlocked: true,
      };
    }
    if (
      /^(?:[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*|\[[0-9a-fA-F:]+\])(?::\d{1,5})?(?:\/[^\s]*)?$/.test(
        candidate,
      )
    ) {
      candidate = `http://${candidate}`;
    } else {
      return {
        ok: false,
        error: `Invalid visual diff URL "${trimmed}".`,
        ssrfBlocked: false,
      };
    }
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        ok: false,
        error: `Blocked visual diff URL "${trimmed}": only http: and https: protocols are allowed (received "${parsed.protocol}").`,
        ssrfBlocked: true,
      };
    }
    if (parsed.username || parsed.password) {
      return {
        ok: false,
        error: `Blocked visual diff URL "${trimmed}": embedded URL credentials are not allowed.`,
        ssrfBlocked: true,
      };
    }
    if (!parsed.hostname || !isAllowedApiHostname(parsed.hostname)) {
      return {
        ok: false,
        error: `Blocked visual diff URL "${trimmed}": SSRF protection only permits loopback (localhost, 127.0.0.1, [::1]), RFC1918 private LAN, or Tailscale hosts.`,
        ssrfBlocked: true,
      };
    }
    return { ok: true, url: parsed.toString().replace(/\/+$/, '') };
  } catch {
    return {
      ok: false,
      error: `Invalid visual diff URL "${trimmed}": failed to parse URL.`,
      ssrfBlocked: false,
    };
  }
}

function isLoopbackHostForSelfSignedHttps(hostname: string): boolean {
  const bare = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1';
}

function isAllowedVisualRequestUrl(rawUrl: string, sandboxOnly: boolean): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'about:' || parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
      return true;
    }
    if (sandboxOnly) {
      return false;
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

async function attachVisualCdpSsrfGuard(
  context: BrowserContext,
  page: Page,
  sandboxOnly: boolean,
): Promise<{ attached: boolean; detach: () => Promise<void> }> {
  let cdp: CDPSession | null = null;
  try {
    cdp = await context.newCDPSession(page);
    await cdp.send('Fetch.enable', {
      patterns: [{ urlPattern: '*', requestStage: 'Request' }],
    });
    cdp.on('Fetch.requestPaused', (ev: { requestId: string; request: { url: string } }) => {
      const allowed = isAllowedVisualRequestUrl(ev.request?.url ?? '', sandboxOnly);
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

async function handleVisualRouteWithRedirectGuard(
  route: Route,
  sandboxOnly: boolean,
  cdpActive: boolean,
): Promise<void> {
  const reqUrl = route.request().url();
  if (!isAllowedVisualRequestUrl(reqUrl, sandboxOnly)) {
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
  if (parsed.protocol === 'about:' || parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
    await route.continue();
    return;
  }
  if (cdpActive) {
    await route.continue();
    return;
  }
  // Defense-in-depth fallback if CDP Fetch.enable is unavailable: inspect 3xx Location headers manually
  try {
    let currentUrl = reqUrl;
    let resp = await route.fetch({ maxRedirects: 0 });
    let hops = 0;
    while (resp.status() >= 300 && resp.status() < 400 && hops < 10) {
      const loc = resp.headers()['location'];
      if (!loc) break;
      const nextUrl = new URL(loc, currentUrl).toString();
      if (!isAllowedVisualRequestUrl(nextUrl, sandboxOnly)) {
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
  timeoutMs: number,
): Promise<{ ok: boolean; status?: number; location?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: { ok: boolean; status?: number; location?: string }) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = https.request(
      {
        protocol: urlObj.protocol,
        hostname: urlObj.hostname.replace(/^\[|\]$/g, ''),
        port: urlObj.port || 443,
        path: `${urlObj.pathname || '/'}${urlObj.search || ''}`,
        method: 'GET',
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        const loc = typeof res.headers.location === 'string' ? res.headers.location : undefined;
        res.resume();
        finish({ ok: true, status: res.statusCode, location: loc });
      },
    );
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

async function isUrlReachable(rawUrl: string): Promise<boolean> {
  const parsedBase = new URL(rawUrl);
  let status: number | undefined;
  let locationHeader: string | null = null;
  try {
    const res = await fetch(rawUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(3500),
    });
    status = res.status;
    locationHeader = res.headers.get('location');
    await res.body?.cancel().catch(() => {});
  } catch {
    if (parsedBase.protocol === 'https:' && isLoopbackHostForSelfSignedHttps(parsedBase.hostname)) {
      const fallbackRes = await probeLoopbackSelfSignedHttps(parsedBase, 3500);
      if (!fallbackRes.ok) return false;
      status = fallbackRes.status;
      locationHeader = fallbackRes.location ?? null;
    } else {
      return false;
    }
  }

  if (typeof status === 'number' && status >= 300 && status < 400 && locationHeader) {
    try {
      const next = new URL(locationHeader, rawUrl);
      if (
        (next.protocol !== 'http:' && next.protocol !== 'https:') ||
        next.username ||
        next.password ||
        !isAllowedApiHostname(next.hostname)
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return typeof status === 'number' && status >= 200 && status < 400;
}

function createVisualStatusError(
  message: string,
  statusCode: number,
  code?: string,
): Error & { statusCode: number; code?: string } {
  const err = new Error(message) as Error & { statusCode: number; code?: string };
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function validateSafeRelativeRoute(rawRoute: string): string {
  const trimmed = rawRoute.trim();
  if (!trimmed) return '/';

  if (trimmed.includes('\0') || trimmed.includes('\\')) {
    throw createVisualStatusError(
      `Blocked visual diff route "${rawRoute}": control characters and backslashes are not allowed.`,
      400,
    );
  }

  // Reject protocol-relative paths (`//host/...`) and any explicit scheme (`file:`, `http:`, `https:`, `javascript:`, `data:`, etc.)
  // both directly AND when prefixed with leading slashes (e.g. `/file:///etc/passwd` or `/http://...`).
  const strippedLeadingSlashes = trimmed.replace(/^\/+/, '');
  if (
    trimmed.startsWith('//') ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(strippedLeadingSlashes)
  ) {
    throw createVisualStatusError(
      `Blocked visual diff route "${rawRoute}": only relative paths on the target origin are allowed (schemes like file://, http://, https:// and protocol-relative // are forbidden).`,
      400,
    );
  }

  const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (normalized.startsWith('//')) {
    throw createVisualStatusError(
      `Blocked visual diff route "${rawRoute}": protocol-relative paths are not allowed.`,
      400,
    );
  }
  return normalized;
}

function normalizeRoutePath(route: string): string {
  return validateSafeRelativeRoute(route);
}

function joinBaseAndRoute(baseUrl: string, routePath: string): string {
  const safeRoute = validateSafeRelativeRoute(routePath);
  const base = new URL(baseUrl);
  const basePath = base.pathname.replace(/\/+$/, '');
  const combinedPath = basePath && basePath !== '/' ? `${basePath}${safeRoute}` : safeRoute;

  let resolved: URL;
  try {
    resolved = new URL(combinedPath, base.origin);
  } catch {
    throw createVisualStatusError(`Invalid visual diff route "${routePath}".`, 400);
  }

  if (
    (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') ||
    resolved.protocol !== base.protocol ||
    resolved.origin !== base.origin ||
    resolved.username ||
    resolved.password ||
    !isAllowedApiHostname(resolved.hostname)
  ) {
    throw createVisualStatusError(
      `Blocked visual diff route "${routePath}": resolved URL escaped allowed target origin "${base.origin}".`,
      400,
    );
  }

  return resolved.toString();
}

function inferRouteFromUnit(unit: AngularUnit): string {
  const cluster = (unit.featureCluster || 'app')
    .toLowerCase()
    .replace(/[^a-z0-9/-]+/g, '-')
    .replace(/^\/+|\/+$/g, '');
  const slug = unit.name
    .replace(/Component$/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!slug || slug === cluster) {
    return `/${cluster || 'overview'}`;
  }
  return `/${cluster}/${slug}`;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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

function sanitizeExtractedText(raw: string): string {
  return stripEmptyBrackets(raw.replace(/\{\{[^}]*\}\}/g, ''));
}

function isPlaceholderFragment(cls: string, text: string): boolean {
  if (/\b(?:skeleton|loading|spinner|empty|placeholder|shimmer)\b/i.test(cls)) {
    return true;
  }
  return /^(?:loading\b|no\s+(?:records|data|items|results)\b|empty\b)/i.test(text.trim());
}

function formatFieldLabel(rawCls: string): string {
  const tokens = rawCls
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t && !/^(?:flex|grid|row|col|item|card|box|wrap|container|text|muted|bold)$/i.test(t));
  const chosen = tokens[0] ?? rawCls.split(/\s+/)[0] ?? 'Field';
  const afterBem = chosen.includes('__') ? chosen.split('__').pop() || chosen : chosen;
  const stripped = afterBem.replace(/^(?:crm|app|ui|ng|checkout|order|user)[-_]+/i, '');
  const words = (stripped || afterBem)
    .replace(/[-_]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return 'Field';
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

function parseHexLuminance(hex: string): number | null {
  const m = hex.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return null;
  const raw = m[1];
  const full =
    raw.length === 3
      ? `${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`
      : raw;
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// ============================================================================
// Real Pixel Diff Pipeline (pngjs + pixelmatch + Tile Clustering)
// ============================================================================

function normalizePngDimensions(
  png: PNG,
  targetWidth: number,
  targetHeight: number,
  theme: 'dark' | 'light',
): PNG {
  if (png.width === targetWidth && png.height === targetHeight) {
    return png;
  }
  const out = new PNG({ width: targetWidth, height: targetHeight });
  const bgR = theme === 'dark' ? 11 : 248;
  const bgG = theme === 'dark' ? 15 : 250;
  const bgB = theme === 'dark' ? 25 : 252;
  for (let i = 0; i < out.data.length; i += 4) {
    out.data[i] = bgR;
    out.data[i + 1] = bgG;
    out.data[i + 2] = bgB;
    out.data[i + 3] = 255;
  }
  const copyW = Math.min(png.width, targetWidth);
  const copyH = Math.min(png.height, targetHeight);
  PNG.bitblt(png, out, 0, 0, copyW, copyH, 0, 0);
  return out;
}

interface ActiveTile {
  tx: number;
  ty: number;
  count: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface RawClusterBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  diffCount: number;
}

function labelRegionFromGeometry(
  box: RawClusterBox,
  width: number,
  height: number,
  index: number,
): string {
  const cx = (box.minX + box.maxX) / 2;
  const cy = (box.minY + box.maxY) / 2;
  const boxW = Math.max(1, box.maxX - box.minX);
  const boxH = Math.max(1, box.maxY - box.minY);
  const areaPct = Number((((boxW * boxH) / Math.max(1, width * height)) * 100).toFixed(1));

  if (cy < height * 0.16) {
    return `Header / Top Navigation (${areaPct}% viewport)`;
  }
  if (cy > height * 0.82) {
    return `Action Bar / Footer Controls (${areaPct}% viewport)`;
  }
  if (cx < width * 0.24 && boxW < width * 0.35) {
    return `Sidebar / Navigation Panel (${areaPct}% viewport)`;
  }
  if (cx > width * 0.68 && boxW < width * 0.42) {
    return `Summary / Inspector Panel (${areaPct}% viewport)`;
  }
  if (boxW > width * 0.48 && boxH > height * 0.22) {
    return `Primary Content Surface (${areaPct}% viewport)`;
  }
  return `UI Region #${index + 1} (${boxW}×${boxH}px)`;
}

function extractChangedRegions(
  beforePng: PNG,
  afterPng: PNG,
  diffPng: PNG,
  width: number,
  height: number,
  rawBeforeDims?: { width: number; height: number },
  rawAfterDims?: { width: number; height: number },
): VisualDiffRegion[] {
  const cols = Math.ceil(width / TILE_SIZE);
  const rows = Math.ceil(height / TILE_SIZE);
  const tiles = new Map<string, ActiveTile>();

  const bData = beforePng.data;
  const aData = afterPng.data;
  const dData = diffPng.data;

  for (let y = 0; y < height; y++) {
    const ty = Math.floor(y / TILE_SIZE);
    const rowOffset = y * width;
    for (let x = 0; x < width; x++) {
      const idx = (rowOffset + x) * 4;
      const dr = dData[idx];
      const dg = dData[idx + 1];
      const db = dData[idx + 2];
      const da = dData[idx + 3];

      const isMarkedDiff =
        da === 255 &&
        ((dr === DIFF_COLOR[0] && dg === DIFF_COLOR[1] && db === DIFF_COLOR[2]) ||
          (dr === DIFF_COLOR_ALT[0] && dg === DIFF_COLOR_ALT[1] && db === DIFF_COLOR_ALT[2]));

      if (!isMarkedDiff) continue;
      const isDimMismatchPixel =
        rawBeforeDims &&
        rawAfterDims &&
        (x < rawBeforeDims.width && y < rawBeforeDims.height) !==
          (x < rawAfterDims.width && y < rawAfterDims.height);
      if (
        !isDimMismatchPixel &&
        bData[idx] === aData[idx] &&
        bData[idx + 1] === aData[idx + 1] &&
        bData[idx + 2] === aData[idx + 2] &&
        bData[idx + 3] === aData[idx + 3]
      ) {
        continue;
      }

      const tx = Math.floor(x / TILE_SIZE);
      const key = `${tx}:${ty}`;
      const existing = tiles.get(key);
      if (existing) {
        existing.count++;
        if (x < existing.minX) existing.minX = x;
        if (y < existing.minY) existing.minY = y;
        if (x > existing.maxX) existing.maxX = x;
        if (y > existing.maxY) existing.maxY = y;
      } else {
        tiles.set(key, {
          tx,
          ty,
          count: 1,
          minX: x,
          minY: y,
          maxX: x,
          maxY: y,
        });
      }
    }
  }

  // Retain tiles exceeding anti-aliasing noise floor
  const activeTiles = new Map<string, ActiveTile>();
  for (const [key, tile] of tiles) {
    if (tile.count >= MIN_TILE_DIFF_PIXELS) {
      activeTiles.set(key, tile);
    }
  }
  if (activeTiles.size === 0 && tiles.size > 0) {
    for (const [key, tile] of tiles) {
      activeTiles.set(key, tile);
    }
  }

  // BFS cluster connected active tiles (8-neighborhood)
  const visited = new Set<string>();
  const clusters: RawClusterBox[] = [];

  for (const [startKey, startTile] of activeTiles) {
    if (visited.has(startKey)) continue;
    const queue: ActiveTile[] = [startTile];
    visited.add(startKey);

    let minX = startTile.minX;
    let minY = startTile.minY;
    let maxX = startTile.maxX;
    let maxY = startTile.maxY;
    let diffCount = 0;

    while (queue.length > 0) {
      const curr = queue.shift()!;
      diffCount += curr.count;
      if (curr.minX < minX) minX = curr.minX;
      if (curr.minY < minY) minY = curr.minY;
      if (curr.maxX > maxX) maxX = curr.maxX;
      if (curr.maxY > maxY) maxY = curr.maxY;

      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = curr.tx + dx;
          const ny = curr.ty + dy;
          if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
          const nKey = `${nx}:${ny}`;
          if (visited.has(nKey)) continue;
          const neighbor = activeTiles.get(nKey);
          if (!neighbor) continue;
          visited.add(nKey);
          queue.push(neighbor);
        }
      }
    }

    clusters.push({ minX, minY, maxX, maxY, diffCount });
  }

  // Merge nearby boxes (within 20px) to produce clean UI-level highlight rectangles
  const MERGE_GAP = 20;
  let merged = true;
  while (merged && clusters.length > 1) {
    merged = false;
    outer: for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const a = clusters[i];
        const b = clusters[j];
        const overlapX = a.minX - MERGE_GAP <= b.maxX && b.minX - MERGE_GAP <= a.maxX;
        const overlapY = a.minY - MERGE_GAP <= b.maxY && b.minY - MERGE_GAP <= a.maxY;
        if (overlapX && overlapY) {
          clusters[i] = {
            minX: Math.min(a.minX, b.minX),
            minY: Math.min(a.minY, b.minY),
            maxX: Math.max(a.maxX, b.maxX),
            maxY: Math.max(a.maxY, b.maxY),
            diffCount: a.diffCount + b.diffCount,
          };
          clusters.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
  }

  clusters.sort((a, b) => b.diffCount - a.diffCount);

  const PADDING = 6;
  return clusters.slice(0, MAX_DIFF_REGIONS).map((box, index) => {
    const x = clamp(box.minX - PADDING, 0, Math.max(0, width - 1));
    const y = clamp(box.minY - PADDING, 0, Math.max(0, height - 1));
    const maxX = clamp(box.maxX + PADDING, x + 1, width);
    const maxY = clamp(box.maxY + PADDING, y + 1, height);
    return {
      x,
      y,
      width: Math.max(1, maxX - x),
      height: Math.max(1, maxY - y),
      label: labelRegionFromGeometry(box, width, height, index),
    };
  });
}

function computePixelDiffEntry(params: {
  id: string;
  label: string;
  routePath: string;
  theme: 'dark' | 'light';
  beforeBuf: Buffer;
  afterBuf: Buffer;
  sourceFilePath?: string;
  liveDiagnostics?: {
    beforeHttpStatus?: number | null;
    afterHttpStatus?: number | null;
    beforeIsBlank?: boolean;
    afterIsBlank?: boolean;
    warningMessage?: string;
  };
}): VisualDiffEntry {
  const rawBefore = PNG.sync.read(params.beforeBuf);
  const rawAfter = PNG.sync.read(params.afterBuf);

  const width = Math.max(rawBefore.width, rawAfter.width);
  const height = Math.max(rawBefore.height, rawAfter.height);

  const beforePng = normalizePngDimensions(rawBefore, width, height, params.theme);
  const afterPng = normalizePngDimensions(rawAfter, width, height, params.theme);
  const diffPng = new PNG({ width, height });

  let diffPixels = pixelmatch(beforePng.data, afterPng.data, diffPng.data, width, height, {
    threshold: 0.14,
    diffColor: DIFF_COLOR,
    diffColorAlt: DIFF_COLOR_ALT,
    alpha: 0.18,
  });

  // Explicitly mark out-of-bounds pixels when before & after dimensions differ (e.g. full-page height regression)
  // so solid dark/white backgrounds matching padding color cannot mask layout size regressions as 0% diff.
  if (rawBefore.width !== rawAfter.width || rawBefore.height !== rawAfter.height) {
    for (let y = 0; y < height; y++) {
      const rowOffset = y * width;
      for (let x = 0; x < width; x++) {
        const inBefore = x < rawBefore.width && y < rawBefore.height;
        const inAfter = x < rawAfter.width && y < rawAfter.height;
        if (inBefore === inAfter) continue;
        const idx = (rowOffset + x) * 4;
        const alreadyMarked =
          diffPng.data[idx + 3] === 255 &&
          ((diffPng.data[idx] === DIFF_COLOR[0] &&
            diffPng.data[idx + 1] === DIFF_COLOR[1] &&
            diffPng.data[idx + 2] === DIFF_COLOR[2]) ||
            (diffPng.data[idx] === DIFF_COLOR_ALT[0] &&
              diffPng.data[idx + 1] === DIFF_COLOR_ALT[1] &&
              diffPng.data[idx + 2] === DIFF_COLOR_ALT[2]));
        if (!alreadyMarked) {
          diffPng.data[idx] = DIFF_COLOR[0];
          diffPng.data[idx + 1] = DIFF_COLOR[1];
          diffPng.data[idx + 2] = DIFF_COLOR[2];
          diffPng.data[idx + 3] = 255;
          diffPixels += 1;
        }
      }
    }
  }

  const totalPixels = width * height;
  const diffPercent =
    totalPixels > 0 ? Number(((diffPixels / totalPixels) * 100).toFixed(2)) : 0;

  const diag = params.liveDiagnostics;
  const hasHttpFailure =
    (typeof diag?.afterHttpStatus === 'number' && diag.afterHttpStatus >= 400) ||
    (typeof diag?.beforeHttpStatus === 'number' && diag.beforeHttpStatus >= 400);
  const hasBlankPage = Boolean(diag?.afterIsBlank || diag?.beforeIsBlank);

  const status: VisualDiffEntry['status'] =
    hasHttpFailure || hasBlankPage
      ? 'regression-alert'
      : diffPixels === 0
        ? 'identical'
        : diffPercent < 3.5
          ? 'minor-shift'
          : 'regression-alert';

  const changedRegions =
    diffPixels > 0
      ? extractChangedRegions(
          beforePng,
          afterPng,
          diffPng,
          width,
          height,
          { width: rawBefore.width, height: rawBefore.height },
          { width: rawAfter.width, height: rawAfter.height },
        )
      : [];

  if ((hasHttpFailure || hasBlankPage) && changedRegions.length === 0) {
    changedRegions.push({
      x: 0,
      y: 0,
      width,
      height,
      label:
        diag?.warningMessage ||
        (hasHttpFailure
          ? `HTTP error (base=${diag?.beforeHttpStatus ?? 'n/a'}, head=${diag?.afterHttpStatus ?? 'n/a'})`
          : 'Blank/empty page rendered'),
    });
  }

  const labelSuffix = diag?.warningMessage ? ` — ${diag.warningMessage}` : '';

  const finalBeforeBuf =
    rawBefore.width === width && rawBefore.height === height
      ? params.beforeBuf
      : PNG.sync.write(beforePng);
  const finalAfterBuf =
    rawAfter.width === width && rawAfter.height === height
      ? params.afterBuf
      : PNG.sync.write(afterPng);
  const diffBuf = PNG.sync.write(diffPng);

  return {
    id: params.id,
    label: `${params.label}${labelSuffix}`,
    routePath: params.routePath,
    viewport: { width, height },
    theme: params.theme,
    beforeDataUrl: `data:image/png;base64,${finalBeforeBuf.toString('base64')}`,
    afterDataUrl: `data:image/png;base64,${finalAfterBuf.toString('base64')}`,
    diffDataUrl: `data:image/png;base64,${diffBuf.toString('base64')}`,
    diffPixels,
    totalPixels,
    diffPercent,
    status,
    sourceFilePath: params.sourceFilePath,
    changedRegions,
  };
}

// ============================================================================
// Mode B: PR Diff UI Snapshot Extractor & Realistic Sandbox HTML Builder
// ============================================================================

interface ExtractedUiSurface {
  headings: string[];
  buttons: string[];
  badges: string[];
  tableColumns: string[];
  fields: Array<{ label: string; value: string }>;
  testIds: string[];
  hexColors: string[];
  bgHex?: string;
  textHex?: string;
  borderHex?: string;
  usesDesignTokens: boolean;
  hasInnerHtml: boolean;
  isTableView: boolean;
  isSummaryAside: boolean;
  addedLineCount: number;
  deletedLineCount: number;
}

function extractSurfaceFromLines(
  htmlLines: string[],
  styleLines: string[],
  unitName: string,
): ExtractedUiSurface {
  const htmlJoined = htmlLines.join('\n');
  const styleJoined = styleLines.join('\n');

  const headings: string[] = [];
  const hRe = /<h[1-6]\b[^>]*>([^<]+)<\/h[1-6]>/gi;
  let m: RegExpExecArray | null;
  while ((m = hRe.exec(htmlJoined)) !== null) {
    const text = sanitizeExtractedText(m[1]);
    if (text && !headings.includes(text)) headings.push(text);
  }

  const buttons: string[] = [];
  const btnRe = /<(?:button|a)\b[^>]*>([^<]+)<\/(?:button|a)>/gi;
  while ((m = btnRe.exec(htmlJoined)) !== null) {
    const text = sanitizeExtractedText(m[1]);
    if (text && text.length <= 42 && !buttons.includes(text)) buttons.push(text);
  }

  const badges: string[] = [];
  const badgeRe = /<span\b[^>]*class="[^"]*(?:badge|pill|chip|tag|status)[^"]*"[^>]*>([^<]+)<\/span>/gi;
  while ((m = badgeRe.exec(htmlJoined)) !== null) {
    const text = stripEmptyBrackets(
      m[1].replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_all, expr: string) =>
        /(?:count|length|total|paid|num)/i.test(expr) ? '12' : '',
      ),
    );
    if (text && !badges.includes(text)) badges.push(text);
  }

  const tableColumns: string[] = [];
  const thRe = /<th\b[^>]*>([^<]+)<\/th>/gi;
  while ((m = thRe.exec(htmlJoined)) !== null) {
    const text = sanitizeExtractedText(m[1]);
    if (text && !tableColumns.includes(text)) tableColumns.push(text);
  }

  const fields: Array<{ label: string; value: string }> = [];
  const seenFieldLabels = new Set<string>();
  const fieldRe = /<(?:p|div|li|span|strong)\b[^>]*class="([^"]+)"[^>]*>([^<]+)<\/(?:p|div|li|span|strong)>/gi;
  while ((m = fieldRe.exec(htmlJoined)) !== null) {
    const cls = m[1].trim();
    const rawText = stripEmptyBrackets(
      m[2].replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_all, expr: string) => sampleValueForExpression(expr)),
    );
    if (!rawText || isPlaceholderFragment(cls, rawText)) continue;
    if (fields.length < 6) {
      const colonIdx = rawText.indexOf(':');
      let label: string;
      let value: string;
      if (colonIdx > 0 && colonIdx < 24) {
        label = stripEmptyBrackets(rawText.slice(0, colonIdx));
        value = stripEmptyBrackets(rawText.slice(colonIdx + 1));
      } else {
        label = formatFieldLabel(cls);
        value = rawText;
      }
      const normKey = label.toLowerCase();
      if (label && value && !seenFieldLabels.has(normKey)) {
        seenFieldLabels.add(normKey);
        fields.push({ label, value });
      }
    }
  }

  const testIds: string[] = [];
  const tidRe = /\b(?:data-testid|data-cy|data-test)\s*=\s*["']([^"']+)["']/g;
  while ((m = tidRe.exec(htmlJoined)) !== null) {
    if (!testIds.includes(m[1])) testIds.push(m[1]);
  }

  const hexColors: string[] = [];
  const hexRe = /#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g;
  while ((m = hexRe.exec(styleJoined)) !== null) {
    const hex = m[0].toLowerCase();
    if (!hexColors.includes(hex)) hexColors.push(hex);
  }

  // Extract property-specific CSS colors instead of guessing from hexColors[0..2]
  const bgHexMatch = styleJoined.match(
    /(?:background-color|background)\s*:\s*[^;{}\n]*?(#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3})\b/i,
  );
  const textHexMatch = styleJoined.match(
    /(?<![a-z-])color\s*:\s*(#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3})\b/i,
  );
  const borderHexMatch = styleJoined.match(
    /border(?:-(?:top|right|bottom|left))?(?:-color)?\s*:\s*[^;{}\n]*?(#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3})\b/i,
  );
  const bgHex = bgHexMatch?.[1]?.toLowerCase();
  const textHex = textHexMatch?.[1]?.toLowerCase();
  const borderHex = borderHexMatch?.[1]?.toLowerCase();

  const usesDesignTokens = /var\(--[a-z0-9-]+\)/i.test(styleJoined);
  const hasInnerHtml = /\[innerHTML\]|dangerouslySetInnerHTML/i.test(htmlJoined);
  const isTableView =
    /<table\b/i.test(htmlJoined) || tableColumns.length >= 2 || /table/i.test(unitName);
  const isSummaryAside =
    /<aside\b/i.test(htmlJoined) || /summary|checkout|cart|payment/i.test(unitName);

  return {
    headings,
    buttons,
    badges,
    tableColumns,
    fields,
    testIds,
    hexColors,
    bgHex,
    textHex,
    borderHex,
    usesDesignTokens,
    hasInnerHtml,
    isTableView,
    isSummaryAside,
    addedLineCount: 0,
    deletedLineCount: 0,
  };
}

function sampleValueForExpression(expr: string): string {
  const lower = expr.toLowerCase();
  if (lower.includes('total') || lower.includes('amount') || lower.includes('price') || lower.includes('vnd')) {
    return '4.850.000 ₫';
  }
  if (lower.includes('status') || lower.includes('state')) return 'PENDING_PAYMENT';
  if (lower.includes('payment') || lower.includes('method')) return 'VNPAY_QR';
  if (lower.includes('count') || lower.includes('length')) return '18';
  if (lower.includes('name') || lower.includes('customer')) return 'Nguyễn Minh Anh';
  if (lower.includes('role')) return 'Workspace Admin';
  if (lower.includes('label') || lower.includes('title')) return 'Enterprise Plan';
  if (lower.includes('company')) return 'Prism Corp';
  if (lower.includes('tier')) return 'Enterprise';
  if (lower.includes('email')) return 'lead@prism.dev';
  return 'Active';
}

function reconstructBeforeLines(file: ParsedFileDiff): string[] {
  if (file.status === 'added') return [];
  const maybeOldContent = (file as ParsedFileDiff & { oldContent?: string }).oldContent;
  if (typeof maybeOldContent === 'string' && maybeOldContent.length > 0) {
    return maybeOldContent.split(/\r?\n/);
  }
  if (typeof file.newContent === 'string' && file.newContent.length > 0) {
    const reconstructed = file.newContent.split(/\r?\n/);
    if (file.hunks.length === 0) return reconstructed;
    const sortedHunks = [...file.hunks].sort((a, b) => b.newStart - a.newStart);
    for (const hunk of sortedHunks) {
      const startIdx = Math.max(0, hunk.newStart - 1);
      const newSpan = hunk.lines.filter((l) => l.type !== 'del').length;
      const oldReplacement = hunk.lines
        .filter((l) => l.type !== 'add')
        .map((l) => l.content);
      reconstructed.splice(startIdx, newSpan, ...oldReplacement);
    }
    return reconstructed;
  }
  const fallback: string[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.type === 'context' || line.type === 'del') {
        fallback.push(line.content);
      }
    }
  }
  return fallback;
}

function reconstructAfterLines(file: ParsedFileDiff): string[] {
  if (file.status === 'deleted') return [];
  if (typeof file.newContent === 'string' && file.newContent.length > 0) {
    return file.newContent.split(/\r?\n/);
  }
  const fallback: string[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.type === 'context' || line.type === 'add') {
        fallback.push(line.content);
      }
    }
  }
  return fallback;
}

function extractBeforeAndAfterSurfaces(unit: AngularUnit): {
  before: ExtractedUiSurface;
  after: ExtractedUiSurface;
  isBrandNewUnit: boolean;
  primarySourceFile: string;
} {
  const htmlFiles = unit.files.filter(
    (f) => f.role === 'component-html' || /\.(?:html|tsx|jsx|vue)$/i.test(f.path),
  );
  const styleFiles = unit.files.filter(
    (f) => f.role === 'component-scss' || /\.(?:scss|css|less)$/i.test(f.path),
  );

  const beforeHtmlLines: string[] = [];
  const afterHtmlLines: string[] = [];
  const beforeStyleLines: string[] = [];
  const afterStyleLines: string[] = [];

  let addedLines = 0;
  let deletedLines = 0;

  for (const file of htmlFiles) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.type === 'del') deletedLines++;
        else if (line.type === 'add') addedLines++;
      }
    }
    beforeHtmlLines.push(...reconstructBeforeLines(file));
    afterHtmlLines.push(...reconstructAfterLines(file));
  }

  for (const file of styleFiles) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.type === 'del') deletedLines++;
        else if (line.type === 'add') addedLines++;
      }
    }
    beforeStyleLines.push(...reconstructBeforeLines(file));
    afterStyleLines.push(...reconstructAfterLines(file));
  }

  const isBrandNewUnit =
    unit.files.every((f) => f.status === 'added') ||
    (beforeHtmlLines.length === 0 && beforeStyleLines.length === 0 && addedLines > 0);

  const before = extractSurfaceFromLines(beforeHtmlLines, beforeStyleLines, unit.name);
  const after = extractSurfaceFromLines(afterHtmlLines, afterStyleLines, unit.name);
  before.deletedLineCount = deletedLines;
  after.addedLineCount = addedLines;

  const primarySourceFile =
    htmlFiles[0]?.path ?? styleFiles[0]?.path ?? unit.files[0]?.path ?? unit.basePath;

  return { before, after, isBrandNewUnit, primarySourceFile };
}

function buildSandboxHtml(params: {
  variant: 'before' | 'after';
  unit: AngularUnit;
  surface: ExtractedUiSurface;
  otherSurface: ExtractedUiSurface;
  isBrandNewUnit: boolean;
  routePath: string;
  theme: 'dark' | 'light';
  viewport: { width: number; height: number };
  unitFindings: Finding[];
}): string {
  const {
    variant,
    unit,
    surface,
    otherSurface,
    isBrandNewUnit,
    routePath,
    theme,
    viewport,
    unitFindings,
  } = params;

  const isDark = theme === 'dark';
  const palette = isDark
    ? {
        bg: '#0b1020',
        chromeBg: '#10172a',
        sidebarBg: '#0e1526',
        cardBg: '#141d33',
        cardAltBg: '#18233d',
        border: '#24314f',
        text: '#e6edf7',
        muted: '#8da0c0',
        accent: '#6366f1',
        accentSoft: 'rgba(99,102,241,0.16)',
        success: '#10b981',
        warn: '#f59e0b',
        danger: '#f43f5e',
      }
    : {
        bg: '#f4f6fb',
        chromeBg: '#ffffff',
        sidebarBg: '#f8fafd',
        cardBg: '#ffffff',
        cardAltBg: '#f1f5fb',
        border: '#dce3f0',
        text: '#0f172a',
        muted: '#5b6b84',
        accent: '#4f46e5',
        accentSoft: 'rgba(79,70,229,0.10)',
        success: '#059669',
        warn: '#d97706',
        danger: '#e11d48',
      };

  // Apply property-specific hardcoded hex overrides extracted from the PR stylesheet
  // (only when the stylesheet explicitly sets background/color/border-color),
  // while keeping typography and contrast legible in both dark & light themes.
  const hasHardcodedBg = Boolean(surface.bgHex);
  const surfaceCardBg = surface.bgHex ?? palette.cardBg;
  const bgLum = parseHexLuminance(surfaceCardBg);
  const cardIsDark = bgLum !== null ? bgLum < 0.45 : isDark;
  const candidateTextHex = surface.textHex ?? null;
  const candidateTextLum = candidateTextHex ? parseHexLuminance(candidateTextHex) : null;
  const hasGoodTextContrast =
    candidateTextHex !== null &&
    bgLum !== null &&
    candidateTextLum !== null &&
    Math.abs(candidateTextLum - bgLum) >= 0.35;
  const surfaceCardText = hasGoodTextContrast
    ? candidateTextHex
    : hasHardcodedBg
      ? cardIsDark
        ? '#f1f5f9'
        : '#0f172a'
      : palette.text;
  const surfaceCardMuted = hasHardcodedBg
    ? cardIsDark
      ? '#94a3b8'
      : '#475569'
    : palette.muted;
  const surfaceCardBorder =
    surface.borderHex && surface.borderHex.toLowerCase() !== surfaceCardBg.toLowerCase()
      ? surface.borderHex
      : hasHardcodedBg
        ? cardIsDark
          ? '#334155'
          : '#cbd5e1'
        : palette.border;
  const surfaceCardSubtleBg = cardIsDark ? 'rgba(255,255,255,0.045)' : 'rgba(15,23,42,0.03)';
  const surfaceCardChipBg = cardIsDark ? 'rgba(255,255,255,0.07)' : 'rgba(15,23,42,0.05)';
  const hasHardcodedHex = Boolean(surface.bgHex || surface.textHex || surface.borderHex);
  const primaryHardcodedHex = surface.bgHex ?? surface.textHex ?? surface.borderHex ?? surface.hexColors[0];

  const clusterLabel = (unit.featureCluster || 'workspace').trim();
  const navActiveLabel =
    stripEmptyBrackets(unit.name.replace(/Component$/i, '')) || 'Overview';

  const rawTitle =
    surface.headings[0] ??
    otherSurface.headings[0] ??
    unit.name.replace(/Component$/i, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const titleText =
    stripEmptyBrackets(sanitizeExtractedText(rawTitle)) ||
    stripEmptyBrackets(unit.name.replace(/Component$/i, '')) ||
    'Component Preview';

  const isTable = surface.isTableView || otherSurface.isTableView;
  const isSummary = surface.isSummaryAside || otherSurface.isSummaryAside;

  const columns =
    surface.tableColumns.length > 0
      ? surface.tableColumns
      : otherSurface.tableColumns.length > 0 && !isBrandNewUnit
        ? otherSurface.tableColumns
        : ['Name', 'Owner', 'Status', 'Value'];

  const sampleRows = [
    ['Nguyễn Minh Anh', 'Prism Enterprise', 'Enterprise', '480.000.000 ₫'],
    ['Trần Quang Huy', 'Saigon Fintech', 'Growth', '215.000.000 ₫'],
    ['Lê Thảo Vy', 'VinaCloud SaaS', 'Scale', '340.000.000 ₫'],
    ['Phạm Đức Anh', 'Mekong Retail', 'Starter', '96.000.000 ₫'],
  ];

  // Keep identical neutral fallbacks across Before/After so unchanged templates yield 0% pixel diff
  const primaryButtons =
    surface.buttons.length > 0 ? surface.buttons : ['Submit'];

  const badges =
    surface.badges.length > 0 ? surface.badges : ['PR Sandbox'];

  const fields =
    surface.fields.length > 0
      ? surface.fields
      : [
          { label: 'Status', value: 'PENDING_PAYMENT' },
          { label: 'Method', value: 'VNPAY_QR' },
          { label: 'Total', value: '4.850.000 ₫' },
        ];

  const kvCols = fields.length <= 1 ? 1 : fields.length === 2 ? 2 : 3;

  const renderFooterLeft = (): string => {
    if (surface.testIds.length > 0) {
      return surface.testIds
        .slice(0, 3)
        .map((tid) => `<code class="tid-chip">data-testid="${escapeHtml(tid)}"</code>`)
        .join('');
    }
    const tokenLabel = surface.usesDesignTokens
      ? 'CSS Design Tokens'
      : hasHardcodedHex && primaryHardcodedHex
        ? `Custom Palette (${primaryHardcodedHex})`
        : 'Theme Inherited';
    return `<span class="meta-chip">${escapeHtml(tokenLabel)}</span><span class="meta-chip">${escapeHtml(routePath)}</span>`;
  };

  const renderMainBody = (): string => {
    // Brand-new component introduced in this PR: show clean baseline route surface in Before
    if (variant === 'before' && isBrandNewUnit) {
      return `
        <div class="component-shell baseline-shell">
          <div class="comp-header">
            <div>
              <div class="eyebrow">${escapeHtml(clusterLabel.toUpperCase())} MODULE · BASELINE</div>
              <h1 class="comp-title">${escapeHtml(titleText)}</h1>
            </div>
            <div class="pill-row">
              <span class="pill muted-pill">Not Mounted on Base</span>
            </div>
          </div>
          <div class="baseline-surface">
            <div class="baseline-icon" aria-hidden="true">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="4"></rect>
                <path d="M9 3v18"></path>
                <path d="M14 9h4"></path>
                <path d="M14 13h3"></path>
              </svg>
            </div>
            <div class="placeholder-title">Baseline route layout before PR changes</div>
            <div class="placeholder-sub">Component <code>${escapeHtml(stripEmptyBrackets(unit.name) || unit.name)}</code> is newly introduced in this PR and has not yet been mounted on <code>${escapeHtml(routePath)}</code>.</div>
            <div class="baseline-meta-row">
              <span class="meta-chip">Cluster: ${escapeHtml(clusterLabel)}</span>
              <span class="meta-chip">Route: ${escapeHtml(routePath)}</span>
              <span class="meta-chip">State: Base Branch</span>
            </div>
          </div>
        </div>
      `;
    }

    if (isTable) {
      const theadCells = columns.map((col) => `<th>${escapeHtml(col)}</th>`).join('');
      const tbodyRows = sampleRows
        .map((row) => {
          const cells = columns
            .map((_, idx) => `<td>${escapeHtml(row[idx % row.length])}</td>`)
            .join('');
          return `<tr>${cells}</tr>`;
        })
        .join('');

      return `
        <div class="component-shell" style="background:${escapeHtml(surfaceCardBg)};color:${escapeHtml(surfaceCardText)};border-color:${escapeHtml(surfaceCardBorder)};">
          <div class="comp-header">
            <div>
              <div class="eyebrow" style="color:${escapeHtml(surfaceCardMuted)};">${escapeHtml(clusterLabel.toUpperCase())} · COMPONENT VIEW</div>
              <h1 class="comp-title" style="color:${escapeHtml(surfaceCardText)};">${escapeHtml(titleText)}</h1>
            </div>
            <div class="pill-row">
              ${badges.map((b) => `<span class="pill accent-pill">${escapeHtml(b)}</span>`).join('')}
              ${hasHardcodedHex && primaryHardcodedHex ? `<span class="pill warn-pill">Hardcoded ${escapeHtml(primaryHardcodedHex)}</span>` : ''}
            </div>
          </div>
          <div class="table-wrap" style="border-color:${escapeHtml(surfaceCardBorder)};">
            <table class="data-table">
              <thead><tr>${theadCells}</tr></thead>
              <tbody>${tbodyRows}</tbody>
            </table>
          </div>
          <div class="comp-footer">
            <div class="testid-strip">
              ${renderFooterLeft()}
            </div>
            <div class="action-row">
              ${primaryButtons.slice(0, 2).map((label, idx) => `<button class="${idx === 0 ? 'btn-primary' : 'btn-ghost'}">${escapeHtml(label)}</button>`).join('')}
            </div>
          </div>
        </div>
      `;
    }

    if (isSummary) {
      return `
        <div class="split-canvas">
          <div class="component-shell" style="background:${escapeHtml(surfaceCardBg)};color:${escapeHtml(surfaceCardText)};border-color:${escapeHtml(surfaceCardBorder)};">
            <div class="comp-header">
              <div>
                <div class="eyebrow" style="color:${escapeHtml(surfaceCardMuted)};">${escapeHtml(clusterLabel.toUpperCase())} · COMPONENT VIEW</div>
                <h1 class="comp-title" style="color:${escapeHtml(surfaceCardText)};">${escapeHtml(titleText)}</h1>
              </div>
              <div class="pill-row">
                ${badges.map((b) => `<span class="pill accent-pill">${escapeHtml(b)}</span>`).join('')}
              </div>
            </div>
            <div class="kv-grid" style="grid-template-columns:repeat(${kvCols}, minmax(0, 1fr));">
              ${fields
                .map(
                  (f) => `
                <div class="kv-card" style="background:${escapeHtml(surfaceCardSubtleBg)};border-color:${escapeHtml(surfaceCardBorder)};">
                  <div class="kv-label" style="color:${escapeHtml(surfaceCardMuted)};">${escapeHtml(f.label)}</div>
                  <div class="kv-value" style="color:${escapeHtml(surfaceCardText)};">${escapeHtml(f.value)}</div>
                </div>`,
                )
                .join('')}
            </div>
            <div class="comp-footer">
              <div class="testid-strip">
                ${renderFooterLeft()}
              </div>
              <div class="action-row">
                ${primaryButtons.slice(0, 2).map((label, idx) => `<button class="${idx === 0 ? 'btn-primary' : 'btn-ghost'}">${escapeHtml(label)}</button>`).join('')}
              </div>
            </div>
          </div>
          <aside class="metric-aside">
            <div class="aside-title">Component Signals</div>
            <div class="aside-row"><span>Token Mode</span><strong>${surface.usesDesignTokens ? 'CSS Tokens' : hasHardcodedHex ? 'Hardcoded Hex' : 'Inherited'}</strong></div>
            <div class="aside-row"><span>Test Anchors</span><strong>${surface.testIds.length}</strong></div>
            <div class="aside-row"><span>Controls</span><strong>${primaryButtons.length}</strong></div>
            <div class="aside-row"><span>Fields</span><strong>${fields.length}</strong></div>
          </aside>
        </div>
      `;
    }

    // General UI Component Card
    return `
      <div class="component-shell" style="background:${escapeHtml(surfaceCardBg)};color:${escapeHtml(surfaceCardText)};border-color:${escapeHtml(surfaceCardBorder)};">
        <div class="comp-header">
          <div>
            <div class="eyebrow" style="color:${escapeHtml(surfaceCardMuted)};">${escapeHtml(clusterLabel.toUpperCase())} · COMPONENT VIEW</div>
            <h1 class="comp-title" style="color:${escapeHtml(surfaceCardText)};">${escapeHtml(titleText)}</h1>
          </div>
          <div class="pill-row">
            ${badges.map((b) => `<span class="pill accent-pill">${escapeHtml(b)}</span>`).join('')}
            ${hasHardcodedHex && primaryHardcodedHex ? `<span class="pill warn-pill">Hardcoded ${escapeHtml(primaryHardcodedHex)}</span>` : ''}
            ${surface.hasInnerHtml ? `<span class="pill danger-pill">[innerHTML]</span>` : ''}
          </div>
        </div>
        <div class="kv-grid" style="grid-template-columns:repeat(${kvCols}, minmax(0, 1fr));">
          ${fields
            .map(
              (f) => `
            <div class="kv-card" style="background:${escapeHtml(surfaceCardSubtleBg)};border-color:${escapeHtml(surfaceCardBorder)};">
              <div class="kv-label" style="color:${escapeHtml(surfaceCardMuted)};">${escapeHtml(f.label)}</div>
              <div class="kv-value" style="color:${escapeHtml(surfaceCardText)};">${escapeHtml(f.value)}</div>
            </div>`,
            )
            .join('')}
        </div>
        <div class="comp-footer">
          <div class="testid-strip">
            ${renderFooterLeft()}
          </div>
          <div class="action-row">
            ${primaryButtons.slice(0, 2).map((label, idx) => `<button class="${idx === 0 ? 'btn-primary' : 'btn-ghost'}">${escapeHtml(label)}</button>`).join('')}
          </div>
        </div>
      </div>
    `;
  };

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: ${viewport.width}px;
    height: ${viewport.height}px;
    overflow: hidden;
    background: ${palette.bg};
    color: ${palette.text};
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .app-frame {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
  }
  .topbar {
    height: 58px;
    padding: 0 148px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    background: ${palette.chromeBg};
    border-bottom: 1px solid ${palette.border};
    flex-shrink: 0;
  }
  .topbar-left {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }
  .brand-dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: ${palette.accent};
    flex-shrink: 0;
  }
  .brand-name {
    font-size: 13px;
    font-weight: 600;
    letter-spacing: -0.01em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .route-pill {
    font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
    font-size: 12px;
    color: ${palette.muted};
    background: ${palette.cardAltBg};
    border: 1px solid ${palette.border};
    padding: 5px 12px;
    border-radius: 999px;
    white-space: nowrap;
  }
  .workspace {
    flex: 1;
    display: grid;
    grid-template-columns: 212px 1fr;
    min-height: 0;
  }
  .sidebar {
    background: ${palette.sidebarBg};
    border-right: 1px solid ${palette.border};
    padding: 22px 16px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .nav-heading {
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.08em;
    color: ${palette.muted};
    padding: 4px 10px 8px;
  }
  .nav-item {
    font-size: 13px;
    padding: 9px 11px;
    border-radius: 9px;
    color: ${palette.muted};
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .nav-item.active {
    background: ${palette.accentSoft};
    color: ${palette.accent};
    font-weight: 600;
  }
  .stage {
    padding: 32px 38px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    justify-content: flex-start;
  }
  .split-canvas {
    display: grid;
    grid-template-columns: 1fr 232px;
    gap: 22px;
    align-items: start;
  }
  .component-shell {
    background: ${palette.cardBg};
    border: 1px solid ${palette.border};
    border-radius: 16px;
    padding: 26px 28px;
    box-shadow: 0 12px 30px rgba(0, 0, 0, ${isDark ? '0.30' : '0.07'});
  }
  .comp-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 20px;
  }
  .eyebrow {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.07em;
    color: ${palette.muted};
    margin-bottom: 6px;
  }
  .comp-title {
    margin: 0;
    font-size: 22px;
    font-weight: 700;
    letter-spacing: -0.02em;
  }
  .pill-row {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    justify-content: flex-end;
  }
  .pill {
    font-size: 11px;
    font-weight: 600;
    padding: 4px 10px;
    border-radius: 999px;
  }
  .accent-pill {
    background: ${palette.accentSoft};
    color: ${palette.accent};
  }
  .muted-pill {
    background: ${palette.cardAltBg};
    color: ${palette.muted};
    border: 1px solid ${palette.border};
  }
  .warn-pill {
    background: rgba(245, 158, 11, 0.16);
    color: ${palette.warn};
  }
  .danger-pill {
    background: rgba(244, 63, 94, 0.16);
    color: ${palette.danger};
  }
  .table-wrap {
    border: 1px solid ${palette.border};
    border-radius: 10px;
    overflow: hidden;
    margin-bottom: 20px;
  }
  .data-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }
  .data-table th {
    text-align: left;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    padding: 11px 14px;
    opacity: 0.78;
    border-bottom: 1px solid ${surfaceCardBorder};
  }
  .data-table td {
    padding: 12px 14px;
    border-bottom: 1px solid ${surfaceCardBorder};
  }
  .data-table tbody tr:last-child td {
    border-bottom: none;
  }
  .kv-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
    margin-bottom: 22px;
  }
  .kv-card {
    background: ${isDark ? 'rgba(255,255,255,0.03)' : 'rgba(15,23,42,0.025)'};
    border: 1px solid ${palette.border};
    border-radius: 10px;
    padding: 14px;
  }
  .kv-label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: ${palette.muted};
    margin-bottom: 6px;
  }
  .kv-value {
    font-size: 15px;
    font-weight: 600;
  }
  .comp-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-top: 16px;
    border-top: 1px solid ${surfaceCardBorder};
  }
  .testid-strip {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }
  .tid-chip {
    font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    padding: 4px 9px;
    border-radius: 7px;
    background: ${surfaceCardChipBg};
    color: ${surfaceCardMuted};
    border: 1px solid ${surfaceCardBorder};
  }
  .meta-chip {
    font-size: 11px;
    font-weight: 500;
    padding: 4px 10px;
    border-radius: 7px;
    background: ${surfaceCardChipBg};
    color: ${surfaceCardMuted};
    border: 1px solid ${surfaceCardBorder};
  }
  .action-row {
    display: flex;
    gap: 10px;
    flex-shrink: 0;
  }
  .btn-primary {
    border: none;
    background: ${palette.accent};
    color: #ffffff;
    font-size: 13px;
    font-weight: 600;
    padding: 9px 16px;
    border-radius: 8px;
  }
  .btn-ghost {
    border: 1px solid ${surfaceCardBorder};
    background: transparent;
    color: ${surfaceCardText};
    font-size: 13px;
    font-weight: 600;
    padding: 9px 14px;
    border-radius: 8px;
  }
  .metric-aside {
    background: ${palette.cardBg};
    border: 1px solid ${palette.border};
    border-radius: 16px;
    padding: 20px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    box-shadow: 0 8px 22px rgba(0, 0, 0, ${isDark ? '0.22' : '0.05'});
  }
  .aside-title {
    font-size: 12px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: ${palette.muted};
  }
  .aside-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 13px;
    color: ${palette.muted};
  }
  .aside-row strong {
    color: ${palette.text};
  }
  .finding-callout {
    margin-top: 4px;
    padding: 10px 12px;
    border-radius: 9px;
    font-size: 12px;
    font-weight: 600;
    background: rgba(244, 63, 94, 0.14);
    color: ${palette.danger};
    border: 1px solid rgba(244, 63, 94, 0.35);
  }
  .baseline-surface {
    padding: 36px 28px;
    border: 1px solid ${palette.border};
    border-radius: 12px;
    text-align: center;
    background: ${palette.cardAltBg};
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .baseline-icon {
    width: 48px;
    height: 48px;
    border-radius: 12px;
    background: ${palette.accentSoft};
    color: ${palette.accent};
    display: flex;
    align-items: center;
    justify-content: center;
    margin-bottom: 14px;
  }
  .placeholder-title {
    font-size: 16px;
    font-weight: 600;
    margin-bottom: 6px;
  }
  .placeholder-sub {
    font-size: 13px;
    color: ${palette.muted};
    max-width: 520px;
    line-height: 1.5;
    margin-bottom: 18px;
  }
  .baseline-meta-row {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 8px;
  }
</style>
</head>
<body>
  <div class="app-frame">
    <header class="topbar">
      <div class="topbar-left">
        <span class="brand-dot"></span>
        <span class="brand-name">${escapeHtml(clusterLabel || 'PrismReview Sandbox')}</span>
      </div>
      <div class="route-pill">${escapeHtml(routePath)}</div>
    </header>
    <div class="workspace">
      <nav class="sidebar">
        <div class="nav-heading">WORKSPACE</div>
        <div class="nav-item">Dashboard</div>
        <div class="nav-item active">${escapeHtml(navActiveLabel)}</div>
        <div class="nav-item">Analytics</div>
        <div class="nav-item">Settings</div>
      </nav>
      <main class="stage">
        ${renderMainBody()}
      </main>
    </div>
  </div>
</body>
</html>`;
}

function selectTargetUiUnits(run: ReviewRun, requestedRoutes?: string[]): AngularUnit[] {
  const nonNoise = run.units.filter((u) => u.riskTier !== 'noise' && u.files.length > 0);
  if (nonNoise.length === 0) return [];

  const scoreUnit = (u: AngularUnit): number => {
    const hasTemplate = u.files.some(
      (f) => f.role === 'component-html' || /\.(?:html|tsx|jsx|vue)$/i.test(f.path),
    );
    const hasStyle = u.files.some(
      (f) => f.role === 'component-scss' || /\.(?:scss|css|less)$/i.test(f.path),
    );
    const isComponent = u.kind === 'component-triplet' || u.readingChapter === 'ui-components';
    const route = inferRouteFromUnit(u).toLowerCase();
    const routeBoost =
      requestedRoutes && requestedRoutes.some((r) => route.includes(r.toLowerCase())) ? 120 : 0;

    return (
      routeBoost +
      (hasTemplate ? 60 : 0) +
      (hasStyle ? 35 : 0) +
      (isComponent ? 30 : 0) +
      u.riskScore +
      u.findingCounts.total * 8 +
      Math.min(40, u.totalAdditions + u.totalDeletions)
    );
  };

  return [...nonNoise].sort((a, b) => scoreUnit(b) - scoreUnit(a)).slice(0, MAX_SANDBOX_UNITS);
}

interface LivePageCaptureResult {
  buffer: Buffer;
  httpStatus: number | null;
  isBlank: boolean;
}

async function captureFullPageBounded(
  page: Page,
  viewport: { width: number; height: number },
): Promise<Buffer> {
  const dims = await page
    .evaluate(() => ({
      scrollHeight: Math.max(
        document.documentElement?.scrollHeight ?? 0,
        document.body?.scrollHeight ?? 0,
        window.innerHeight,
      ),
      innerWidth: window.innerWidth,
    }))
    .catch(() => ({ scrollHeight: viewport.height, innerWidth: viewport.width }));

  if (dims.scrollHeight > MAX_FULL_PAGE_HEIGHT) {
    return Buffer.from(
      await page.screenshot({
        type: 'png',
        fullPage: true,
        clip: {
          x: 0,
          y: 0,
          width: Math.max(1, dims.innerWidth || viewport.width),
          height: MAX_FULL_PAGE_HEIGHT,
        },
      }),
    );
  }

  return Buffer.from(await page.screenshot({ type: 'png', fullPage: true }));
}

async function capturePageUrl(
  page: Page,
  targetUrl: string,
  viewport: { width: number; height: number },
): Promise<LivePageCaptureResult> {
  let response: Awaited<ReturnType<Page['goto']>> = null;
  try {
    response = await page.goto(targetUrl, { waitUntil: 'networkidle', timeout: 12000 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('ERR_BLOCKED_BY_CLIENT')) {
      throw createVisualStatusError(
        `Blocked visual diff navigation for "${targetUrl}": SSRF guard rejected a disallowed redirect or target host.`,
        400,
      );
    }
    try {
      response = await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
    } catch (retryErr) {
      const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
      if (retryMsg.includes('ERR_BLOCKED_BY_CLIENT')) {
        throw createVisualStatusError(
          `Blocked visual diff navigation for "${targetUrl}": SSRF guard rejected a disallowed redirect or target host.`,
          400,
        );
      }
      throw retryErr;
    }
  }
  await page.waitForTimeout(250);
  const httpStatus = response ? response.status() : null;
  const contentProbe = await page
    .evaluate(() => {
      const textLen = (document.body?.innerText ?? '').trim().length;
      const visualNodeCount = document.querySelectorAll(
        'img, svg, canvas, video, input, button, table, iframe',
      ).length;
      let hasStyledSurface = false;
      if (textLen === 0 && visualNodeCount === 0 && document.body) {
        const candidates = Array.from(document.body.querySelectorAll('*')).slice(0, 60);
        for (const el of candidates) {
          const rect = el.getBoundingClientRect();
          if (rect.width < 4 || rect.height < 4) continue;
          const style = window.getComputedStyle(el);
          const bg = style.backgroundColor;
          const hasBg = Boolean(bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)');
          const hasBorder =
            parseFloat(style.borderTopWidth || '0') > 0 ||
            parseFloat(style.borderLeftWidth || '0') > 0;
          if (hasBg || hasBorder) {
            hasStyledSurface = true;
            break;
          }
        }
      }
      return { textLen, visualNodeCount, hasStyledSurface };
    })
    .catch(() => ({ textLen: 0, visualNodeCount: 0, hasStyledSurface: false }));
  const isBlank =
    contentProbe.textLen === 0 &&
    contentProbe.visualNodeCount === 0 &&
    !contentProbe.hasStyledSurface;
  const buffer = await captureFullPageBounded(page, viewport);
  return { buffer, httpStatus, isBlank };
}

async function captureHtmlContent(
  page: Page,
  html: string,
  viewport: { width: number; height: number },
): Promise<Buffer> {
  await page.setContent(html, { waitUntil: 'load', timeout: 10000 });
  await page.waitForTimeout(80);
  return captureFullPageBounded(page, viewport);
}

function summarizeReport(entries: VisualDiffEntry[]): VisualRegressionReport['summary'] {
  let identical = 0;
  let minorShift = 0;
  let regressionAlerts = 0;
  let maxDiffPercent = 0;

  for (const entry of entries) {
    if (entry.status === 'identical') identical++;
    else if (entry.status === 'minor-shift') minorShift++;
    else regressionAlerts++;
    if (entry.diffPercent > maxDiffPercent) {
      maxDiffPercent = entry.diffPercent;
    }
  }

  return {
    totalViews: entries.length,
    identical,
    minorShift,
    regressionAlerts,
    maxDiffPercent: Number(maxDiffPercent.toFixed(2)),
  };
}

// ============================================================================
// Main Exported Entrypoint
// ============================================================================

async function captureInFreshContext<T = Buffer>(
  browser: Browser,
  viewport: { width: number; height: number },
  theme: 'dark' | 'light',
  sandboxOnly: boolean,
  captureFn: (page: Page) => Promise<T>,
): Promise<T> {
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let detachCdpGuard: (() => Promise<void>) | null = null;
  try {
    context = await browser.newContext({
      viewport,
      deviceScaleFactor: 1,
      colorScheme: theme,
      reducedMotion: 'reduce',
      ignoreHTTPSErrors: true,
    });
    const cdpState = { active: false };
    context.on('page', (popupPage) => {
      void attachVisualCdpSsrfGuard(context!, popupPage, sandboxOnly);
    });
    // Enforce SSRF & offline isolation inside Chromium:
    // - CDP Fetch.enable intercepts every 301/302/307/308 server-side redirect hop BEFORE Chromium connects
    // - context.route enforces host/protocol allowlist (and manual redirect validation fallback if CDP unavailable)
    await context.route('**/*', (route) =>
      handleVisualRouteWithRedirectGuard(route, sandboxOnly, cdpState.active),
    );
    page = await context.newPage();
    const cdpGuard = await attachVisualCdpSsrfGuard(context, page, sandboxOnly);
    cdpState.active = cdpGuard.attached;
    detachCdpGuard = cdpGuard.detach;
    return await captureFn(page);
  } finally {
    if (detachCdpGuard) {
      await detachCdpGuard().catch(() => {});
    }
    if (page) {
      await page.close().catch(() => {});
    }
    if (context) {
      await context.close().catch(() => {});
    }
  }
}

export async function runVisualRegressionDiff(
  run: ReviewRun,
  req?: VisualRegressionRequest & { allowSandboxFallback?: boolean },
): Promise<
  VisualRegressionReport & {
    fallbackReason?: string;
    unreachable?: boolean;
    error?: string;
  }
> {
  const viewport = normalizeViewport(req?.viewport);
  const theme: 'dark' | 'light' = req?.theme === 'light' ? 'light' : 'dark';
  const allowSandboxFallback = req?.allowSandboxFallback === true;

  // Validate any explicitly provided routes upfront (blocks file://, http://, https://, // before launching browser)
  const validatedRequestedRoutes =
    req?.routes && req.routes.length > 0 ? req.routes.map(validateSafeRelativeRoute) : undefined;

  const rawBaseUrl = req?.baseUrl?.trim();
  const rawHeadUrl = req?.headUrl?.trim();
  const baseValidation = rawBaseUrl ? validateVisualHttpUrl(rawBaseUrl) : null;
  const headValidation = rawHeadUrl ? validateVisualHttpUrl(rawHeadUrl) : null;

  // Enforce SSRF & scheme guard strictly — reject blocked hosts/schemes with HTTP 400 immediately
  if (baseValidation && !baseValidation.ok && baseValidation.ssrfBlocked) {
    throw createVisualStatusError(baseValidation.error, 400);
  }
  if (headValidation && !headValidation.ok && headValidation.ssrfBlocked) {
    throw createVisualStatusError(headValidation.error, 400);
  }

  const normalizedBaseUrl = baseValidation && baseValidation.ok ? baseValidation.url : null;
  const normalizedHeadUrl = headValidation && headValidation.ok ? headValidation.url : null;
  const userProvidedAnyUrl = Boolean(rawBaseUrl || rawHeadUrl);

  let useLiveMode = false;
  let fallbackReason: string | undefined;

  if (normalizedBaseUrl && normalizedHeadUrl) {
    const [baseOk, headOk] = await Promise.all([
      isUrlReachable(normalizedBaseUrl),
      isUrlReachable(normalizedHeadUrl),
    ]);
    if (baseOk && headOk) {
      useLiveMode = true;
    } else {
      const unreachable: string[] = [];
      if (!baseOk) unreachable.push(normalizedBaseUrl);
      if (!headOk) unreachable.push(normalizedHeadUrl);
      const unreachableMsg = `Không kết nối được Live URL ${unreachable.join(' và ')} (ECONNREFUSED / timeout). Kiểm tra lại dev server hoặc để trống Base/Head URL để chạy PR Sandbox.`;
      if (!allowSandboxFallback) {
        throw createVisualStatusError(unreachableMsg, 502, 'LIVE_URL_UNREACHABLE');
      }
      fallbackReason = `Không kết nối được Live URL ${unreachable.join(' và ')} — đang hiển thị PR Sandbox`;
    }
  } else if (userProvidedAnyUrl) {
    if (!rawBaseUrl || !rawHeadUrl) {
      const msg =
        'Không kết nối được Live URL: cần nhập đủ cả Base URL và Head URL để so sánh Live Server, hoặc để trống cả hai để chạy PR Sandbox.';
      if (!allowSandboxFallback) {
        throw createVisualStatusError(msg, 400, 'LIVE_URL_INCOMPLETE');
      }
      fallbackReason =
        'Cần nhập đủ cả Base URL và Head URL để so sánh Live Server — đang hiển thị PR Sandbox';
    } else {
      const invalid: string[] = [];
      if (!normalizedBaseUrl) invalid.push(rawBaseUrl);
      if (!normalizedHeadUrl) invalid.push(rawHeadUrl);
      const msg = `Không kết nối được Live URL: URL không hợp lệ (${invalid.join(', ')}).`;
      if (!allowSandboxFallback) {
        throw createVisualStatusError(msg, 400, 'LIVE_URL_INVALID');
      }
      fallbackReason = `URL không hợp lệ (${invalid.join(', ')}) — đang hiển thị PR Sandbox`;
    }
  }

  const executablePath = detectChromiumExecutable();

  const entries: VisualDiffEntry[] = [];
  let browser: Browser | undefined;

  try {
    const safeTmpDir = ensureWritableTmpDir();
    browser = await chromium.launch({
      executablePath,
      headless: true,
      env: { ...process.env, TMPDIR: safeTmpDir },
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--font-render-hinting=none',
      ],
    });

    if (useLiveMode && normalizedBaseUrl && normalizedHeadUrl) {
      let candidateRoutes: string[];
      if (validatedRequestedRoutes && validatedRequestedRoutes.length > 0) {
        candidateRoutes = validatedRequestedRoutes;
      } else {
        const detectedFromPlan = generatePrTestPlan(run)
          .detectedRoutes.map((r) => {
            try {
              return normalizeRoutePath(r.path);
            } catch {
              return null;
            }
          })
          .filter((r): r is string => Boolean(r));
        candidateRoutes =
          detectedFromPlan.length > 0
            ? detectedFromPlan
            : selectTargetUiUnits(run).map(inferRouteFromUnit);
      }

      const routes = Array.from(
        new Set(candidateRoutes.length > 0 ? candidateRoutes : ['/']),
      ).slice(0, MAX_LIVE_ROUTES);

      for (let i = 0; i < routes.length; i++) {
        const routePath = routes[i];
        const beforeUrl = joinBaseAndRoute(normalizedBaseUrl, routePath);
        const afterUrl = joinBaseAndRoute(normalizedHeadUrl, routePath);

        const beforeCapture = await captureInFreshContext(browser, viewport, theme, false, (page) =>
          capturePageUrl(page, beforeUrl, viewport),
        );
        const afterCapture = await captureInFreshContext(browser, viewport, theme, false, (page) =>
          capturePageUrl(page, afterUrl, viewport),
        );

        const warningParts: string[] = [];
        if (typeof afterCapture.httpStatus === 'number' && afterCapture.httpStatus >= 400) {
          warningParts.push(`HEAD returned HTTP ${afterCapture.httpStatus}`);
        }
        if (typeof beforeCapture.httpStatus === 'number' && beforeCapture.httpStatus >= 400) {
          warningParts.push(`BASE returned HTTP ${beforeCapture.httpStatus}`);
        }
        if (afterCapture.isBlank) {
          warningParts.push('HEAD rendered a blank/empty page');
        } else if (beforeCapture.isBlank) {
          warningParts.push('BASE rendered a blank/empty page');
        }

        entries.push(
          computePixelDiffEntry({
            id: `vdiff-live-${i + 1}-${crypto.randomUUID().slice(0, 8)}`,
            label: routePath === '/' ? 'Home Route (/)' : `Route ${routePath}`,
            routePath,
            theme,
            beforeBuf: beforeCapture.buffer,
            afterBuf: afterCapture.buffer,
            liveDiagnostics: {
              beforeHttpStatus: beforeCapture.httpStatus,
              afterHttpStatus: afterCapture.httpStatus,
              beforeIsBlank: beforeCapture.isBlank,
              afterIsBlank: afterCapture.isBlank,
              ...(warningParts.length > 0 ? { warningMessage: warningParts.join('; ') } : {}),
            },
          }),
        );
      }

      return {
        id: `vreg-${crypto.randomUUID().slice(0, 12)}`,
        runId: run.id,
        generatedAt: new Date().toISOString(),
        mode: 'live-url',
        baseUrl: normalizedBaseUrl,
        headUrl: normalizedHeadUrl,
        entries,
        summary: summarizeReport(entries),
      };
    }

    // Mode B: Chromium Sandbox — render Before-PR vs After-PR component previews from actual PR diff
    const targetUnits = selectTargetUiUnits(run, req?.routes);

    if (targetUnits.length === 0) {
      const fallbackUnit: AngularUnit = {
        id: 'pr-overview',
        name: run.pr.title || 'PR Overview',
        basePath: run.repoName,
        featureCluster: run.repoName || 'workspace',
        kind: 'standalone',
        riskTier: 'low',
        riskScore: 10,
        riskReasons: [],
        files: [],
        totalAdditions: run.summary.totalAdditions,
        totalDeletions: run.summary.totalDeletions,
        blastRadius: [],
        findingCounts: { duplicate: 0, structure: 0, consistency: 0, ast: 0, ai: 0, total: 0 },
      };
      const emptySurface = extractSurfaceFromLines([], [], fallbackUnit.name);
      const beforeHtml = buildSandboxHtml({
        variant: 'before',
        unit: fallbackUnit,
        surface: emptySurface,
        otherSurface: emptySurface,
        isBrandNewUnit: false,
        routePath: '/',
        theme,
        viewport,
        unitFindings: [],
      });
      const afterHtml = buildSandboxHtml({
        variant: 'after',
        unit: fallbackUnit,
        surface: emptySurface,
        otherSurface: emptySurface,
        isBrandNewUnit: false,
        routePath: '/',
        theme,
        viewport,
        unitFindings: [],
      });
      const beforeBuf = await captureInFreshContext(browser, viewport, theme, true, (page) =>
        captureHtmlContent(page, beforeHtml, viewport),
      );
      const afterBuf = await captureInFreshContext(browser, viewport, theme, true, (page) =>
        captureHtmlContent(page, afterHtml, viewport),
      );
      entries.push(
        computePixelDiffEntry({
          id: `vdiff-sandbox-1-${crypto.randomUUID().slice(0, 8)}`,
          label: fallbackUnit.name,
          routePath: '/',
          theme,
          beforeBuf,
          afterBuf,
        }),
      );
    } else {
      for (let i = 0; i < targetUnits.length; i++) {
        const unit = targetUnits[i];
        const routePath = inferRouteFromUnit(unit);
        const { before, after, isBrandNewUnit, primarySourceFile } =
          extractBeforeAndAfterSurfaces(unit);
        const unitFindings = run.findings.filter(
          (f) =>
            f.unitId === unit.id &&
            !f.shadow &&
            f.decision !== 'dismissed' &&
            f.decision !== 'false-positive',
        );

        const beforeHtml = buildSandboxHtml({
          variant: 'before',
          unit,
          surface: before,
          otherSurface: after,
          isBrandNewUnit,
          routePath,
          theme,
          viewport,
          unitFindings,
        });
        const afterHtml = buildSandboxHtml({
          variant: 'after',
          unit,
          surface: after,
          otherSurface: before,
          isBrandNewUnit,
          routePath,
          theme,
          viewport,
          unitFindings,
        });

        const beforeBuf = await captureInFreshContext(browser, viewport, theme, true, (page) =>
          captureHtmlContent(page, beforeHtml, viewport),
        );
        const afterBuf = await captureInFreshContext(browser, viewport, theme, true, (page) =>
          captureHtmlContent(page, afterHtml, viewport),
        );

        entries.push(
          computePixelDiffEntry({
            id: `vdiff-sandbox-${i + 1}-${crypto.randomUUID().slice(0, 8)}`,
            label: stripEmptyBrackets(unit.name) || unit.name,
            routePath,
            theme,
            beforeBuf,
            afterBuf,
            sourceFilePath: primarySourceFile,
          }),
        );
      }
    }

    return {
      id: `vreg-${crypto.randomUUID().slice(0, 12)}`,
      runId: run.id,
      generatedAt: new Date().toISOString(),
      mode: 'chromium-sandbox',
      entries,
      summary: summarizeReport(entries),
      ...(fallbackReason ? { fallbackReason } : {}),
    };
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}
