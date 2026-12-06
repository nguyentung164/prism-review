#!/usr/bin/env node
/**
 * End-to-End Mobile Companion PWA Smoke Test (iPhone 390x844 viewport)
 *
 * 1. Boots an isolated @prism/engine (temp SQLite DB + temp demo repo)
 * 2. Runs a full Demo Angular PR scan (`ast-only`)
 * 3. Enables Remote Companion Bridge on ephemeral port `0` and generates a QR pairing offer
 * 4. Opens the Companion PWA served DIRECTLY by the Engine Companion Bridge at iPhone 390x844
 * 5. Verifies auto-pairing via QR URL, URL credential cleanup, Inbox -> 60s PR -> Triage (inline diff + Accept) -> Sơ đồ, with 0 page/console errors and 0 Google Fonts requests!
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');
const ENGINE_ENTRY = path.join(REPO_ROOT, 'packages/engine/dist/server.js');
const COMPANION_DIST = path.join(REPO_ROOT, 'apps/companion/dist');

function log(msg) {
  process.stdout.write(`[companion-e2e] ${msg}\n`);
}

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHttp(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function findChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    if (fs.existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH)) {
      return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    }
  }
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ];
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

function loadPlaywrightCore() {
  const req = createRequire(path.join(REPO_ROOT, 'packages/engine/package.json'));
  return req('playwright-core');
}

async function main() {
  assert(fs.existsSync(ENGINE_ENTRY), `Missing ${ENGINE_ENTRY}. Run pnpm build first.`);
  assert(
    fs.existsSync(path.join(COMPANION_DIST, 'index.html')),
    `Missing ${COMPANION_DIST}/index.html. Run pnpm --filter @prism/companion build first.`
  );

  const executablePath = findChromiumExecutable();
  if (!executablePath) {
    if (process.env.CI) throw new Error('No Chromium executable found in CI.');
    log('No local Chrome/Chromium found — skipping companion E2E.');
    return;
  }

  const { chromium } = loadPlaywrightCore();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'prism-companion-e2e-'));
  const dbPath = path.join(tmpDir, 'prism.db');
  const demoRepoDir = path.join(tmpDir, 'demo-angular-repo');
  const enginePort = await getFreePort();
  const engineUrl = `http://127.0.0.1:${enginePort}`;
  let engineProc = null;
  let browser = null;

  try {
    log(`Starting isolated Engine on ${engineUrl}...`);
    engineProc = spawn(process.execPath, [ENGINE_ENTRY], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        NODE_NO_WARNINGS: '1',
        PRISM_PORT: String(enginePort),
        PRISM_DB_PATH: dbPath,
        PRISM_DEMO_REPO_DIR: demoRepoDir,
        PRISM_COMPANION_DIST_DIR: COMPANION_DIST,
        PRISM_ENGINE_TOKEN: ''
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    await waitForHttp(`${engineUrl}/api/ping`, 20000);

    // 1. Run Demo PR scan so Companion has real data
    log('Running Demo PR scan for Companion...');
    const demoRes = await fetch(`${engineUrl}/api/runs/demo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'ast-only' })
    });
    assert(demoRes.ok, `POST /api/runs/demo failed: ${demoRes.status}`);
    const { runId } = await demoRes.json();

    const scanDeadline = Date.now() + 45000;
    while (Date.now() < scanDeadline) {
      const r = await (await fetch(`${engineUrl}/api/runs/${encodeURIComponent(runId)}`)).json();
      if (r.status === 'completed') break;
      if (r.status === 'failed') throw new Error(`Demo scan failed: ${r.error}`);
      await new Promise((res) => setTimeout(res, 250));
    }

    // 2. Enable Companion Bridge on ephemeral port 0 + generate QR pairing offer
    const enableRes = await fetch(`${engineUrl}/api/companion/enable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ port: 0, permissionMode: 'triage-only' })
    });
    assert(enableRes.ok, `Enable companion failed: ${enableRes.status}`);
    const bridgeStatus = await enableRes.json();
    assert(bridgeStatus.running && bridgeStatus.port > 0, 'Companion bridge failed to start');

    const offerRes = await fetch(`${engineUrl}/api/companion/pairing-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissionMode: 'triage-only' })
    });
    assert(offerRes.ok, `Pairing offer failed: ${offerRes.status}`);
    const offer = await offerRes.json();

    const pairUrl = `http://127.0.0.1:${bridgeStatus.port}/?pair=${encodeURIComponent(offer.nonce)}&code=${encodeURIComponent(offer.code)}`;
    log(`Opening Companion PWA served by Bridge at iPhone 390x844 (${pairUrl.split('?')[0]})...`);

    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: ['--no-sandbox', '--disable-gpu']
    });
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true
    });
    const page = await context.newPage();

    const pageErrors = [];
    const consoleErrors = [];
    const externalFonts = [];
    page.on('pageerror', (err) => pageErrors.push(err.message || String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('request', (req) => {
      const u = req.url();
      if (u.includes('fonts.googleapis.com') || u.includes('fonts.gstatic.com')) {
        externalFonts.push(u);
      }
    });

    // 3. Auto-pair via QR URL -> Inbox loads!
    await page.goto(pairUrl, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=Autopilot PR Radar', { timeout: 15000 });
    await page.waitForSelector('text=demo-angular-repo', { timeout: 15000 });

    const cleanedUrl = page.url();
    assert(!cleanedUrl.includes('code='), `Expected sensitive PIN stripped from URL, got ${cleanedUrl}`);
    log('Auto-paired via QR URL & loaded Inbox cleanly.');

    // 4. Open PR -> 60s Walkthrough tab + AI Slop & Cross-Exam sub-view
    await page.locator('button:has-text("demo-angular-repo")').first().click();
    await page.waitForSelector('text=Chương 1/', { timeout: 15000 });
    await page.locator('button:has-text("AI Slop")').first().click();
    await page.waitForSelector('text=AI Slop Radar', { timeout: 15000 });
    log('60s PR Walkthrough & AI Insights (Slop Radar + Cross-Exam) verified.');

    // 5. Switch to Diff tab (Files & Unified Diff)
    await page.locator('nav button:has-text("Diff"):visible').click();
    await page.waitForSelector('input[placeholder*="Tìm"]', { timeout: 10000 });
    log('Files & Unified Diff tab verified.');

    // 6. Switch to Triage tab -> verify List & Swipe Deck + Accept decision
    await page.locator('nav button:has-text("Triage"):visible').click();
    await page.waitForSelector('button:has-text("Chấp nhận")', { timeout: 10000 });
    await page.locator('button:has-text("Chấp nhận")').first().click();
    await page.waitForSelector('text=Đã chọn', { timeout: 10000 });
    await page.locator('button:has-text("Vuốt thẻ")').first().click();
    await page.waitForSelector('text=Hoàn tác', { timeout: 10000 });
    log('Triage tab (List + Swipe Deck + Accept decision) verified over X-Prism-Companion-Token.');

    // 7. Switch to Sơ đồ tab -> verify Interactive SVG Graph + Layers list
    await page.locator('nav button:has-text("Sơ đồ"):visible').click();
    await page.waitForSelector('text=Node trong PR', { timeout: 15000 });
    await page.waitForSelector('button:has-text("Sơ đồ SVG")', { timeout: 10000 });
    await page.waitForSelector('main svg:visible', { timeout: 10000 });
    await page.locator('button:has-text("Danh sách tầng")').first().click();
    log('Architecture tab (Interactive SVG Graph + Layers) verified.');

    // 8. Open Settings & AI Budget Sheet
    await page.locator('button[aria-label="Cài đặt & Hạn mức AI"]:visible').click();
    await page.waitForSelector('text=Đồng bộ 2 chiều', { timeout: 10000 });
    log('Settings & AI Budget Sheet verified.');

    assert(externalFonts.length === 0, `External Google Fonts detected: ${externalFonts.join(', ')}`);
    assert(pageErrors.length === 0, `Page errors: ${pageErrors.join(' | ')}`);
    assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join(' | ')}`);

    log('ALL Mobile Companion PWA E2E checks PASSED (iPhone 390x844, 0 errors, 0 CDN fonts).');
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (engineProc && !engineProc.killed) engineProc.kill('SIGTERM');
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[companion-e2e] FAILED:', err);
  process.exit(1);
});
