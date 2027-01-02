#!/usr/bin/env node
/**
 * PrismReview Desktop UI E2E Smoke Suite
 *
 * Boots an isolated @prism/engine (temp SQLite DB + temp demo repo on an
 * ephemeral port) and the @prism/desktop Vite server, then drives the real UI
 * through headless Chromium using playwright-core:
 *   1. Launchpad loads with self-hosted fonts & ZERO external Google Fonts calls
 *   2. Demo Angular PR runs end-to-end into the 3-Pane Cockpit
 *   3. Code Diff header, collapsible "Ưu tiên" persistence & Dark/Light switch
 *   4. Kiến trúc & Blast Radius workspace
 *   5. "Kiểm thử AI" page renders without runtime errors
 *   6. Settings popover ("Kiểm tra cập nhật" + "Sao chép báo cáo lỗi") & Autopilot modal
 *   7. Review queue, bulk viewed undo, and local completion with optional unread groups
 *   8. GitHub approval confirmation and empty Inbox fallback (stubbed GitHub)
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
const DESKTOP_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '../..');
const ENGINE_ENTRY = path.join(REPO_ROOT, 'packages/engine/dist/server.js');

function log(msg) {
  process.stdout.write(`[e2e-smoke] ${msg}\n`);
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

async function waitForHttp(url, timeoutMs = 25000) {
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

  const systemCandidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ];

  for (const candidate of systemCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  // Fallback: Playwright cached chromium binaries
  const cacheDirs = [
    path.join(os.homedir(), 'Library/Caches/ms-playwright'),
    path.join(os.homedir(), '.cache/ms-playwright')
  ];
  for (const cacheDir of cacheDirs) {
    if (!fs.existsSync(cacheDir)) continue;
    const dirs = fs
      .readdirSync(cacheDir)
      .filter((d) => d.startsWith('chromium'))
      .sort()
      .reverse();
    for (const dir of dirs) {
      const candidates = [
        path.join(cacheDir, dir, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'),
        path.join(cacheDir, dir, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        path.join(cacheDir, dir, 'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        path.join(cacheDir, dir, 'chrome-linux/chrome')
      ];
      for (const bin of candidates) {
        if (fs.existsSync(bin)) return bin;
      }
    }
  }

  return null;
}

function loadPlaywrightCore() {
  const enginePkgJson = path.join(REPO_ROOT, 'packages/engine/package.json');
  const req = createRequire(enginePkgJson);
  return req('playwright-core');
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function main() {
  if (!fs.existsSync(ENGINE_ENTRY)) {
    throw new Error(
      `Engine dist not found at ${ENGINE_ENTRY}. Run "pnpm build" first.`
    );
  }

  const executablePath = findChromiumExecutable();
  if (!executablePath) {
    if (process.env.CI) {
      throw new Error(
        'No Chromium/Chrome executable found in CI. Set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH or install Chrome.'
      );
    }
    log('No Chrome/Chromium executable detected locally — skipping UI E2E smoke test.');
    return;
  }

  const { chromium } = loadPlaywrightCore();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'prism-e2e-'));
  const dbPath = path.join(tmpDir, 'prism-e2e.db');
  const demoRepoDir = path.join(tmpDir, 'demo-angular-repo');
  const enginePort = await getFreePort();
  const webPort = await getFreePort();
  const engineUrl = `http://127.0.0.1:${enginePort}`;
  const webUrl = `http://127.0.0.1:${webPort}`;

  const children = [];
  let browser = null;

  try {
    log(`Starting isolated Engine on ${engineUrl} (DB: ${dbPath})...`);
    const engineProc = spawn(process.execPath, [ENGINE_ENTRY], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        NODE_NO_WARNINGS: '1',
        PRISM_PORT: String(enginePort),
        PRISM_DB_PATH: dbPath,
        PRISM_DEMO_REPO_DIR: demoRepoDir,
        PRISM_ENGINE_TOKEN: '',
        PRISM_ALLOWED_ORIGINS: webUrl
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    children.push(engineProc);

    let engineLogs = '';
    engineProc.stdout.on('data', (d) => {
      engineLogs += d.toString();
    });
    engineProc.stderr.on('data', (d) => {
      engineLogs += d.toString();
    });

    await waitForHttp(`${engineUrl}/api/ping`, 20000);
    log('Engine is online.');

    log(`Starting Vite dev server on ${webUrl}...`);
    const viteEntry = path.join(DESKTOP_DIR, 'node_modules/vite/bin/vite.js');
    const viteProc = spawn(
      process.execPath,
      [viteEntry, '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'],
      {
        cwd: DESKTOP_DIR,
        env: {
          ...process.env,
          VITE_ENGINE_URL: engineUrl
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      }
    );
    children.push(viteProc);

    let viteLogs = '';
    viteProc.stdout.on('data', (d) => {
      viteLogs += d.toString();
    });
    viteProc.stderr.on('data', (d) => {
      viteLogs += d.toString();
    });

    await waitForHttp(webUrl, 25000);
    log(`Vite UI is online. Launching Chromium (${executablePath})...`);

    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: ['--no-sandbox', '--disable-gpu']
    });

    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 }
    });
    const page = await context.newPage();
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    const pageErrors = [];
    const consoleErrors = [];
    const externalFontRequests = [];
    const server5xxResponses = [];

    page.on('pageerror', (err) => {
      pageErrors.push(err.message || String(err));
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        // Ignore expected clipboard rejection in headless mode if triggered
        if (!text.includes('Write permission denied')) {
          consoleErrors.push(text);
        }
      }
    });
    page.on('request', (req) => {
      const u = req.url();
      if (u.includes('fonts.googleapis.com') || u.includes('fonts.gstatic.com')) {
        externalFontRequests.push(u);
      }
    });
    page.on('response', (res) => {
      if (res.status() >= 500 && res.url().startsWith(engineUrl)) {
        server5xxResponses.push(`${res.status()} ${res.url()}`);
      } else if (res.status() === 404) {
        log(`Warning: 404 response on ${res.url()}`);
      }
    });

    // 1. Launchpad load + offline font verification
    log('Step 1: Navigating to Launchpad...');
    // Check the static splash before React starts, even on fast machines.
    let releaseEntry;
    const entryGate = new Promise((resolve) => { releaseEntry = resolve; });
    await page.route('**/src/main.tsx', async (route) => {
      await entryGate;
      await route.continue();
    }, { times: 1 });
    await page.goto(webUrl, { waitUntil: 'commit' });
    try {
      const scene = page.locator('#prism-splash img');
      await scene.waitFor({ state: 'visible' });
      await scene.evaluate((img) => img.decode());
      // The SVG can become visible before Vite finishes serving the splash stylesheet.
      await page.waitForFunction(() => {
        const splash = document.getElementById('prism-splash');
        return splash && getComputedStyle(splash).position === 'fixed';
      });
      const track = page.locator('.splash-track');
      const animation = () => track.evaluate((el) => getComputedStyle(el, '::after').animationName);
      assert(await animation() !== 'none', 'Missing splash motion');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      assert(await animation() === 'none', 'Splash must respect reduced motion');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      assert(await page.locator('#root').evaluate((el) => el.inert), 'Splash must block input');
    } finally {
      releaseEntry();
    }
    await page.waitForSelector('#prism-splash', { state: 'detached' });
    assert(await page.locator('#root').evaluate((el) => !el.inert), 'Launchpad still inert');
    await page.waitForLoadState('networkidle');
    await page.waitForSelector('button[data-tour="launchpad-demo"]', { timeout: 15000 });

    const loadedFonts = await page.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts].map((f) => `${f.family}:${f.status}`);
    });
    assert(
      externalFontRequests.length === 0,
      `Found external Google Fonts network requests: ${externalFontRequests.join(', ')}`
    );
    log(`Launchpad loaded cleanly (offline fonts active: ${loadedFonts.length} font faces, 0 external font requests).`);

    // 2. Select deterministic AST Only provider, then start Demo Angular PR
    log('Step 2: Switching provider to AST Only and starting Demo Angular PR...');
    const settingsBtn = page.getByRole('button', { name: 'Cài đặt & Môi trường', exact: true });
    await settingsBtn.click();
    await page.locator('[data-prism-popover="true"] button:has-text("AST Only")').click();
    await page.keyboard.press('Escape');

    const [completionCard] = await Promise.all([
      page.waitForFunction(() => {
        const card = document.querySelector('section[aria-label="Tiến độ quét PR"][data-state="complete"]');
        if (!card) return null;
        return {
          percent: card.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow'),
          aiState: card.querySelector('[data-step="ai"]')?.getAttribute('data-state'),
          verifyState: card.querySelector('[data-step="verify"]')?.getAttribute('data-state')
        };
      }, undefined, { timeout: 45000 }),
      page.click('button[data-tour="launchpad-demo"]')
    ]);
    const completedScan = await completionCard.jsonValue();
    assert(completedScan.percent === '100' && completedScan.aiState === 'skipped' &&
      completedScan.verifyState === 'done', 'Completed AST scan must show 100% and skip AI');
    const diffTab = page.getByRole('tab', { name: 'Code Diff', exact: true });
    await diffTab.waitFor({ timeout: 45000 });
    const findingsMode = page.getByRole('button', { name: 'Chế độ Chỉ lỗi (bấm để xem code)', exact: true });
    await findingsMode.waitFor({ timeout: 15000 });
    assert(await findingsMode.getAttribute('aria-pressed') === 'true',
      'A new review should start in the findings-only view');
    await page.waitForSelector('button[data-tour="btn-export"]', { timeout: 15000 });
    assert(await page.locator('button[data-tour="btn-export"]').getAttribute('aria-label') === 'Tiếp tục review',
      'A fresh demo run should guide the reviewer to the next item');
    await page.getByRole('button', { name: 'Tùy chọn review', exact: true }).click();
    await page.getByRole('button', { name: 'Xuất Review', exact: true }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'Copy Fix Prompt', exact: true }).waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    log('3-Pane Cockpit loaded from Demo PR.');

    // 3. Dark <-> Light theme toggle & Settings popover (Diagnostics + Auto-Update controls)
    log('Step 3: Checking Settings popover, Diagnostics & Auto-Update controls, and Dark/Light switch...');
    await settingsBtn.click();
    await page.waitForSelector('button:has-text("Kiểm tra cập nhật")', { timeout: 5000 });
    await page.waitForSelector('button:has-text("Sao chép báo cáo lỗi")', { timeout: 5000 });

    // Switch Dark <-> Light via theme button in Settings popover
    const initialTheme = await page.evaluate(() => document.documentElement.dataset.theme);
    const themeToggle = page.locator('[data-prism-popover="true"] button:has-text("Chuyển sang")').first();
    if (await themeToggle.isVisible()) {
      await themeToggle.click();
      const switchedTheme = await page.evaluate(() => document.documentElement.dataset.theme);
      assert(switchedTheme !== initialTheme, `Expected theme to toggle from ${initialTheme}`);
      // Toggle back to dark
      await settingsBtn.click();
      await page.locator('[data-prism-popover="true"] button:has-text("Chuyển sang")').first().click();
    } else {
      await page.keyboard.press('Escape');
    }
    log('Settings controls & theme switch verified.');

    await settingsBtn.click();
    await page.getByRole('button', { name: 'Model mặc định', exact: true }).click();
    const aiSettings = page.getByRole('dialog', { name: 'Quản lý Hạn mức và Chi phí AI' });
    const claudeModelField = aiSettings.getByRole('combobox', { name: 'Model mặc định Claude Code CLI' });
    const codexModelField = aiSettings.getByRole('combobox', { name: 'Model mặc định OpenAI Codex CLI' });
    const saveAiSettings = aiSettings.getByRole('button', { name: 'Lưu cấu hình', exact: true });
    const savedAiSettings = page.getByText('Đã lưu cấu hình Hạn mức & Tối ưu AI', { exact: true });
    await claudeModelField.fill('sonnet');
    await codexModelField.fill('gpt-6.2-sol');
    await saveAiSettings.click();
    await savedAiSettings.waitFor();
    await aiSettings.getByRole('button', { name: 'Đóng', exact: true }).click();

    await settingsBtn.click();
    await page.getByText('Claude · sonnet · Codex · gpt-6.2-sol', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Model mặc định', exact: true }).click();
    assert(await claudeModelField.inputValue() === 'sonnet' &&
      await codexModelField.inputValue() === 'gpt-6.2-sol',
      'Both default models should persist after reopening settings');
    await aiSettings.getByRole('button', { name: 'Dùng mặc định CLI', exact: true }).nth(1).click();
    await saveAiSettings.click();
    await page.waitForFunction(async (url) => {
      const response = await fetch(url);
      const { settings } = await response.json();
      return settings.accounts.claude.defaultModel === 'sonnet' && settings.accounts.codex.defaultModel === '';
    }, `${engineUrl}/api/ai/budget`);
    await aiSettings.getByRole('button', { name: 'Đóng', exact: true }).click();

    log('Step 4: Verifying Kiến trúc & Blast Radius...');
    await page.getByRole('tab', { name: 'Tổng quan PR & Sơ đồ Kiến trúc' }).click();
    await page.getByText('Kiến trúc & Blast Radius', { exact: true }).first().waitFor({ timeout: 15000 });

    // 5. Kiểm thử AI page
    log('Step 5: Verifying "Kiểm thử AI" workspace...');
    const runId = await page.evaluate(() => localStorage.getItem('prism-active-run-id'));
    assert(runId, 'Expected the demo run ID to be persisted');
    await page.getByRole('tab', { name: 'Kiểm thử AI', exact: true }).click();
    const runSection = page.getByRole('region', { name: 'Chạy kiểm thử', exact: true });
    await runSection.waitFor({ timeout: 15000 });
    const shotDir = process.env.PRISM_E2E_SCREENSHOT_DIR;
    const shoot = async (name) => {
      if (!shotDir) return;
      await page.waitForTimeout(220);
      await fsp.mkdir(shotDir, { recursive: true });
      await page.screenshot({ path: path.join(shotDir, `${name}.png`) });
    };
    const sandboxMode = runSection.getByRole('button', { name: /PR Sandbox/ }).first();
    const liveMode = runSection.getByRole('button', { name: /Live App/ }).first();
    assert(await sandboxMode.getAttribute('aria-pressed') === 'true', 'PR Sandbox should be the default target');
    await runSection.getByRole('button', { name: 'Chạy PR Sandbox', exact: true }).waitFor();
    assert(await runSection.getByRole('textbox', { name: 'URL app thật' }).count() === 0, 'URL field should stay hidden in PR Sandbox mode');
    await shoot('verification-sandbox');

    await liveMode.click();
    await runSection.getByRole('textbox', { name: 'URL app thật' }).waitFor();
    assert(await runSection.getByRole('button', { name: 'Chạy Live E2E', exact: true }).isDisabled(),
      'Live E2E should wait for a URL');
    await runSection.getByRole('textbox', { name: 'URL app thật' }).fill('localhost:4200');
    assert(await runSection.getByRole('button', { name: 'Chạy Live E2E', exact: true }).isEnabled(),
      'Live E2E should be runnable once a valid URL is entered');
    await shoot('verification-live');

    await runSection.getByRole('textbox', { name: 'URL app thật' }).fill('');
    await sandboxMode.click();
    // Verify lean 3-tab Verification Studio (E2E, Self-Healing, MCP with 8 tools)
    const selfHealingRoute = `**/api/runs/${encodeURIComponent(runId)}/self-healing`;
    await page.route(selfHealingRoute, (route) => route.fulfill({ json: {
      runId, generatedAt: new Date().toISOString(), scannedSpecFiles: 200,
      brokenSelectorsFound: 0, proposals: [], truncated: true
    }}));
    await page.getByRole('button', { name: /Autify/ }).first().click();
    await page.getByRole('button', { name: 'Quét lại', exact: true }).click();
    await page.getByText('Đã đạt giới hạn quét. Kết quả chỉ áp dụng cho các file đã kiểm tra.', { exact: true }).waitFor();
    await page.unroute(selfHealingRoute);
    await page.getByRole('button', { name: /MCP/ }).first().click();
    await page.getByText('8 tools').first().waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: /TestSprite/ }).first().click();
    log('Kiểm thử AI run controls & lean 3-tab studio verified.');

    // Return to Code Diff
    await diffTab.click();
    await page.waitForTimeout(300);

    // 6. Autopilot modal check ("Chọn thư mục" button)
    log('Step 6: Verifying Autopilot modal...');
    const aiStudioBtn = page.getByRole('button', { name: 'AI Studio', exact: true });
    if (await aiStudioBtn.isVisible()) {
      await aiStudioBtn.click();
      const autopilotBtn = page.locator('[data-prism-popover="true"] button:has-text("Autopilot")').first();
      if (await autopilotBtn.isVisible()) {
        await autopilotBtn.click();
        await page.waitForSelector('button:has-text("Chọn thư mục")', { timeout: 10000 });
        await page.keyboard.press('Escape');
      }
    }
    log('Autopilot modal verified.');

    log('Step 6a: Verifying Rule Studio lists the detected stack and only the rules that apply...');
    await settingsBtn.click();
    await page.locator('button:has-text("Rule Studio"):visible').first().click();
    await page.getByRole('button', { name: /Bộ Rule/ }).first().click();
    await page.getByRole('button', { name: /Áp dụng cho repo này/ }).waitFor({ timeout: 10000 });
    await page.locator('div:visible', { hasText: /^Gốc repo: Angular \d+/ }).first().waitFor({ timeout: 10000 });
    assert((await page.getByText('ai-django', { exact: true }).count()) === 0, 'Django rules must be hidden in an Angular repository');
    await shoot('rule-studio-repo-rules');
    await page.keyboard.press('Escape');
    log('Rule Studio stack scope verified.');

    log('Step 6b: Verifying pending-only filter & smart Next skipping resolved findings...');
    const runUrl = `${engineUrl}/api/runs/${encodeURIComponent(runId)}`;
    const runResponse = await fetch(runUrl);
    assert(runResponse.ok, 'Expected the demo run to be available');
    const demoRun = await runResponse.json();
    assert(demoRun.pr.source !== 'github-pr', 'Expected a local demo review');
    const reviewableUnits = demoRun.units.filter((unit) =>
      unit.riskTier !== 'noise' && unit.files.some((file) => !file.isNoise)
    );
    const unitIds = new Set(reviewableUnits.map((unit) => unit.id));
    const pending = demoRun.findings.filter((finding) => !finding.shadow && finding.decision === 'pending');

    const findingsByUnitFile = new Map();
    for (const f of pending) {
      if (!unitIds.has(f.unitId)) continue;
      const key = `${f.unitId}::${f.filePath}`;
      const list = findingsByUnitFile.get(key) || [];
      list.push(f);
      findingsByUnitFile.set(key, list);
    }
    const multiEntry = [...findingsByUnitFile.entries()].find(([, list]) => list.length >= 2);
    if (multiEntry) {
      const [multiKey, fileList] = multiEntry;
      const multiUnitId = multiKey.split('::')[0];
      const otherUnitPending = pending.find((f) => unitIds.has(f.unitId) && f.unitId !== multiUnitId);
      assert(otherUnitPending, 'Expected pending findings in at least 2 units in the demo PR');

      // Sort by line so we know which finding is first vs later in the file
      const sortedFileList = [...fileList].sort((a, b) => a.line - b.line || a.id.localeCompare(b.id));
      const fFirst = sortedFileList[0];
      const fSecond = sortedFileList[1];
      const restInUnit = pending.filter((f) => f.unitId === multiUnitId && f.id !== fFirst.id);

      // Simulate same-rule batch having already dismissed all other findings in multiUnitId
      const patchDecisions = async (items, decision) => {
        if (items.length === 0) return;
        const res = await fetch(`${runUrl}/findings/batch`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            updates: items.map((f) => ({ findingId: f.id, decision }))
          })
        });
        assert(res.ok, `Batch decision update to ${decision} failed`);
      };

      await patchDecisions(restInUnit, 'dismissed');
      await page.reload();
      await diffTab.waitFor({ timeout: 15000 });

      const sidebarUnitBtn = (id) => page.locator(`[data-unit-id=${JSON.stringify(id)}]`);
      await sidebarUnitBtn(multiUnitId).click();
      await page.locator(`[data-finding-id=${JSON.stringify(fFirst.id)}]`).waitFor({ timeout: 10000 });
      assert(
        (await page.locator(`[data-finding-id=${JSON.stringify(fSecond.id)}]`).count()) === 1,
        'Resolved sibling finding should be visible when onlyPendingFindings is OFF'
      );

      // A. Press Next while on fFirst (the sole pending finding in multiUnitId):
      //    must SKIP fSecond (already dismissed) and jump directly to another unit with pending bugs!
      await page.getByRole('button', { name: 'Lỗi tiếp theo', exact: true }).click();
      await page.waitForFunction(
        (id) => !document.querySelector(`[data-finding-id=${JSON.stringify(id)}]`),
        fFirst.id,
        { timeout: 10000 }
      );
      assert(
        (await page.locator(`[data-finding-id=${JSON.stringify(fSecond.id)}]`).count()) === 0,
        'Smart Next must skip already-resolved finding in current file and jump to another file/unit'
      );

      // B. Go back to multiUnitId and toggle "Chưa xử lý" filter ON
      await sidebarUnitBtn(multiUnitId).click();
      await page.locator(`[data-finding-id=${JSON.stringify(fFirst.id)}]`).waitFor({ timeout: 10000 });
      const onlyPendingBtn = page.getByTestId('diff-only-pending-toggle');
      await onlyPendingBtn.click();
      assert(
        (await onlyPendingBtn.getAttribute('aria-pressed')) === 'true',
        'Pending-only toggle should activate'
      );
      assert(
        (await page.locator(`[data-finding-id=${JSON.stringify(fFirst.id)}]`).count()) === 1,
        'Pending finding should remain visible when onlyPendingFindings is ON'
      );
      assert(
        (await page.locator(`[data-finding-id=${JSON.stringify(fSecond.id)}]`).count()) === 0,
        'Dismissed finding must be hidden when onlyPendingFindings is ON'
      );
      await page.getByTestId('sidebar-active-chips').getByRole('button', { name: 'Chưa xử lý' }).waitFor();

      // C. Triage fFirst (the last pending finding in multiUnitId) via UI ("Bỏ qua"):
      //    stability guard must keep multiUnitId open and display the resolved-file banner!
      await page.locator(`[data-finding-id=${JSON.stringify(fFirst.id)}] button:has-text("Bỏ qua")`).first().click();
      const resolvedBanner = page.getByTestId('diff-all-resolved-banner');
      await resolvedBanner.waitFor({ timeout: 10000 });
      await resolvedBanner.getByRole('button', { name: /lỗi chưa xử lý tiếp theo/i }).click();
      await page.waitForFunction(
        (id) => !document.querySelector(`[data-unit-id=${JSON.stringify(id)}]`),
        multiUnitId,
        { timeout: 10000 }
      );

      // Turn filter OFF and restore all temporarily dismissed findings back to pending for Step 7
      await onlyPendingBtn.click();
      assert(
        (await onlyPendingBtn.getAttribute('aria-pressed')) === 'false',
        'Pending-only toggle should deactivate cleanly'
      );
      await patchDecisions([fFirst, ...restInUnit], 'pending');
      log('Pending-only filter & smart Next verified.');
    }

    log('Step 7: Verifying the local review completion flow...');
    const highRiskUnits = reviewableUnits.filter((unit) => ['high', 'critical'].includes(unit.riskTier));
    assert(highRiskUnits.length > 0 && highRiskUnits.length < reviewableUnits.length,
      'Expected both high-risk and optional groups in the demo');
    const remainingFinding = pending.find((finding) => unitIds.has(finding.unitId));
    assert(remainingFinding, 'Expected a pending finding in a reviewable group');
    const unreadHighRisk = highRiskUnits.find((unit) => unit.id !== remainingFinding.unitId);
    const reviewedUnitIds = [...new Set([
      remainingFinding.unitId,
      ...highRiskUnits.filter((unit) => unit.id !== unreadHighRisk?.id).map((unit) => unit.id)
    ])];
    const dismissFindings = async (findings) => {
      for (let offset = 0; offset < findings.length; offset += 50) {
        const triage = await fetch(`${runUrl}/findings/batch`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            updates: findings.slice(offset, offset + 50).map((finding) => ({
              findingId: finding.id, decision: 'dismissed'
            }))
          })
        });
        assert(triage.ok, 'Could not mark the demo findings as reviewed');
      }
    };
    await dismissFindings(pending.filter((finding) => finding.id !== remainingFinding.id));
    await page.addInitScript(({ id, reviewedUnitIds }) => {
      if (sessionStorage.getItem('test-seeded-review-progress')) return;
      const key = `prism-run-state:${id}`;
      const state = JSON.parse(localStorage.getItem(key) || '{}');
      localStorage.setItem(key, JSON.stringify({ ...state, reviewedUnitIds }));
      sessionStorage.setItem('test-seeded-review-progress', '1');
    }, { id: runId, reviewedUnitIds });
    await page.reload();
    const queueButton = page.getByRole('button', { name: `Còn ${unreadHighRisk ? 2 : 1} nhóm cần xem`, exact: true });
    await queueButton.click({ timeout: 15000 });
    const queueChip = page.getByRole('button', { name: 'Cần xem', exact: true });
    await queueChip.waitFor();
    const unitCard = (id) => page.locator(`[data-unit-id=${JSON.stringify(id)}]`);
    await unitCard(remainingFinding.unitId).waitFor();
    const optionalUnit = reviewableUnits.find((unit) =>
      !reviewedUnitIds.includes(unit.id) && unit.id !== unreadHighRisk?.id
    );
    assert(optionalUnit && !(await unitCard(optionalUnit.id).count()),
      'Optional unread groups must stay outside the review queue');

    await page.getByRole('button', { name: 'Tùy chọn review', exact: true }).click();
    await page.getByRole('button', { name: /^Đánh dấu đã xem tất cả \(\d+\)$/ }).click();
    await page.getByRole('button', { name: 'Còn 1 nhóm cần xem', exact: true }).waitFor();
    await unitCard(remainingFinding.unitId).waitFor();
    await page.getByRole('button', { name: 'Hoàn tác', exact: true }).click();
    await queueButton.waitFor();
    await queueChip.click();
    await unitCard(optionalUnit.id).waitFor();
    if (unreadHighRisk) {
      await unitCard(unreadHighRisk.id).click();
      await page.getByRole('button', { name: 'Chỉ đánh dấu Đã xem (Phím v)', exact: true }).click();
      reviewedUnitIds.push(unreadHighRisk.id);
    }
    await page.waitForFunction(({ id, reviewedUnitIds }) => {
      const state = JSON.parse(localStorage.getItem(`prism-run-state:${id}`) || '{}');
      return state.reviewedUnitIds?.length === reviewedUnitIds.length &&
        reviewedUnitIds.every((unitId) => state.reviewedUnitIds.includes(unitId));
    }, { id: runId, reviewedUnitIds });
    await dismissFindings([remainingFinding]);
    await page.reload();
    await page.getByText('Đã xử lý hết', { exact: true }).waitFor();
    const completeButton = page.locator('button[data-tour="btn-export"][aria-label="Hoàn thành review"]');
    await completeButton.click({ timeout: 15000 });
    const dialog = page.getByRole('dialog', { name: 'Hoàn thành review', exact: true });
    const beforeCompletion = await (await fetch(runUrl)).json();
    assert(!beforeCompletion.reviewCompletion, 'Opening the confirmation must leave the review open');
    await dialog.getByRole('button', { name: 'Lưu kết quả', exact: true }).click();
    const returnButton = page.locator('button[data-tour="btn-export"][aria-label="Về Launchpad"]');
    await returnButton.waitFor({ timeout: 10000 });
    await page.reload();
    await returnButton.waitFor({ timeout: 15000 });
    const completedRun = await (await fetch(runUrl)).json();
    const savedProgress = completedRun.reviewCompletion?.reviewProgress;
    assert(savedProgress?.totalUnitCount === reviewableUnits.length &&
      savedProgress.reviewedUnitIds.length === reviewedUnitIds.length &&
      reviewedUnitIds.every((id) => savedProgress.reviewedUnitIds.includes(id)),
      'Completing the review must preserve the viewed groups at confirmation');
    await returnButton.click();
    await page.waitForSelector('button[data-tour="launchpad-demo"]', { timeout: 10000 });
    const viewedLabel = `${reviewedUnitIds.length}/${reviewableUnits.length} nhóm`;
    const recentCard = page.getByRole('article').filter({ hasText: viewedLabel });
    await recentCard.getByText(viewedLabel, { exact: true }).waitFor();
    // Sequential bounding boxes must sample the same settled coordinate system.
    await recentCard.evaluate(async (card) => {
      const pending = [];
      for (let node = card; node; node = node.parentElement) {
        for (const animation of node.getAnimations()) {
          if (animation.effect?.getTiming().iterations !== Infinity) pending.push(animation.finished);
        }
      }
      await Promise.allSettled(pending);
    });
    const recentTitle = recentCard.getByRole('button').first();
    for (const width of [1440, 1024]) {
      await page.setViewportSize({ width, height: 900 });
      const titleBox = await recentTitle.boundingBox();
      const statusBox = await recentCard.getByText('Đã lưu review', { exact: true }).boundingBox();
      const deleteBox = await recentCard.getByRole('button', { name: /^Xóa phiên review/ }).boundingBox();
      const timeBox = await recentCard.locator('time').boundingBox();
      const scoreBox = await recentCard.getByRole('img', { name: /^Điểm sức khỏe/ }).boundingBox();
      const progressBox = await recentCard.getByText(viewedLabel, { exact: true }).boundingBox();
      assert(titleBox && statusBox && deleteBox && timeBox && progressBox && scoreBox &&
        titleBox.y + titleBox.height < statusBox.y && Math.abs(titleBox.y - timeBox.y) < 4 &&
        statusBox.x + statusBox.width < progressBox.x &&
        Math.abs(statusBox.y + statusBox.height / 2 - (progressBox.y + progressBox.height / 2)) < 3 &&
        Math.abs(progressBox.x + progressBox.width - timeBox.x - timeBox.width) < 2 &&
        scoreBox.x + scoreBox.width < titleBox.x && titleBox.x + titleBox.width <= timeBox.x &&
        Math.abs(timeBox.x + timeBox.width - deleteBox.x - deleteBox.width) < 6,
        `Recent review title, details, status, and progress should remain distinct at ${width}px`);
      const clipped = await page.getByRole('article').evaluateAll((cards) =>
        cards.filter((card) => card.scrollHeight > card.clientHeight + 1).length);
      assert(clipped === 0, `Recent review cards must not be squashed by the scrolling list at ${width}px (${clipped} clipped)`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await recentTitle.press('Enter');
    await returnButton.waitFor({ timeout: 10000 });
    await returnButton.click();
    log('Local review completed, persisted across reload, and returned to the Launchpad.');

    log('Step 8: Verifying GitHub approval confirmation and the Inbox fallback...');
    const githubUrl = 'https://github.com/prism-example/demo/pull/42';
    let hasCompileBlocker = false;
    await page.route(runUrl, async (route) => {
      const response = await route.fetch();
      const run = await response.json();
      await route.fulfill({ response, json: {
        ...run,
        reviewCompletion: undefined,
        compilerCheck: hasCompileBlocker
          ? { ran: true, tool: 'tsc', durationMs: 50, totalErrors: 25, brokenExternalCallers: 1 }
          : undefined,
        fullstackReport: undefined,
        astWarnings: hasCompileBlocker ? ['Some source files were not fully parsed.'] : undefined,
        units: run.units.map((unit, index) => ({
          ...unit,
          blastRadius: hasCompileBlocker && index === 0 ? [{
            filePath: 'src/inventory.service.spec.ts', line: 60, inPr: false,
            compilerBroken: true, compilerCode: 'TS2554', compilerMessage: 'Expected 2 arguments, but got 5.'
          }] : []
        })),
        pr: { ...run.pr, source: 'github-pr', number: 42, id: 'pr-42', url: githubUrl }
      } });
    });
    let sentMode = null;
    const headers = { 'Access-Control-Allow-Origin': '*' };
    await page.route(`${runUrl}/review-completion`, async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ headers, json: { status: 'ready' } });
        return;
      }
      sentMode = route.request().postDataJSON().mode;
      await route.fulfill({ headers, json: {
        completion: { mode: sentMode, completedAt: new Date().toISOString(), reviewUrl: githubUrl }
      } });
    });
    await page.route((url) => url.pathname === '/api/inbox', (route) => route.fulfill({
      headers, json: { items: [], ghAuthenticated: true, fetchedAt: new Date().toISOString() }
    }));
    await page.evaluate((id) => localStorage.setItem('prism-active-run-id', id), runId);
    await page.reload();
    await completeButton.click({ timeout: 15000 });
    const approveDialog = page.getByRole('dialog', { name: 'Hoàn thành review PR #42', exact: true });
    await approveDialog.waitFor();
    assert(sentMode === null, 'Opening the confirmation must not submit a review');
    await approveDialog.getByText('Xác nhận sẽ gửi phê duyệt lên GitHub.', { exact: true }).waitFor();
    await approveDialog.getByRole('button', { name: 'Duyệt trên GitHub', exact: true }).click();
    await page.locator('button[data-tour="btn-export"][aria-label="Review PR tiếp theo"]').click();
    assert(sentMode === 'approve', 'GitHub approval should be submitted after confirmation');
    await page.getByRole('button', { name: /^Inbox 0$/ }).waitFor({ timeout: 10000 });

    log('Step 9: Verifying comment-only publishing from the PR merge blocker...');
    hasCompileBlocker = true;
    const publishRequests = [];
    await page.route(`${runUrl}/publish-github`, async (route) => {
      assert(route.request().method() === 'POST', 'Publishing a GitHub comment should use POST');
      publishRequests.push(route.request().postDataJSON());
      await route.fulfill({ headers, json: {
        success: true, postedComments: 0, skippedComments: 0, reviewUrl: githubUrl
      } });
    });
    await page.evaluate((id) => localStorage.setItem('prism-active-run-id', id), runId);
    await page.reload();
    await page.getByRole('button', { name: 'Tùy chọn review', exact: true }).click();
    await page.getByRole('button', { name: 'Xuất Review', exact: true }).click();
    const blockedApprove = page.getByRole('button', { name: /^Approve PR Phê duyệt/ });
    await blockedApprove.waitFor();
    assert(await blockedApprove.isDisabled(), 'A compiler blocker must disable Approve in Export Review');
    assert(await page.getByRole('button', { name: /^Comment Review Gửi trực tiếp/ }).isEnabled(),
      'Comment Review must remain available with a compiler blocker');
    assert(await page.getByRole('button', { name: /^Request Changes Yêu cầu/ }).isEnabled(),
      'Request Changes must remain available with a compiler blocker');
    await page.getByRole('button', { name: 'Đóng', exact: true }).click();
    await page.getByRole('tab', { name: 'Tổng quan PR & Sơ đồ Kiến trúc' }).click();
    await page.getByRole('tab', { name: 'Tổng quan PR', exact: true }).click();
    const commentButton = page.getByRole('button', { name: 'Gửi lỗi lên GitHub', exact: true });
    await commentButton.click();
    const issueDialog = page.getByRole('dialog', { name: 'Comment lỗi cho PR #42', exact: true });
    const commentBody = issueDialog.getByRole('textbox', { name: 'Nội dung comment' });
    await commentBody.waitFor();
    await issueDialog.getByRole('combobox', { name: 'Vấn đề cần gửi' }).selectOption('compiler-broken');
    const draft = await commentBody.inputValue();
    assert(draft.includes('TS2554  src/inventory.service.spec.ts:60') &&
      draft.includes('Expected 2 arguments, but got 5.') &&
      draft.includes('chỉ lưu chi tiết 1/25 lỗi'), 'The preview should include the saved out-of-diff compiler error and the legacy coverage limit');
    assert(publishRequests.length === 0, 'Preview alone must not publish anything');
    await issueDialog.getByRole('button', { name: 'Hủy', exact: true }).click();
    await issueDialog.waitFor({ state: 'hidden' });
    assert(publishRequests.length === 0, 'Cancel must not publish anything');
    await commentButton.click();
    await commentBody.fill(`${draft}\n\nVui lòng kiểm tra chữ ký hàm trong test.`);
    await issueDialog.getByRole('button', { name: 'Gửi comment', exact: true }).click();
    await issueDialog.getByText('Đã gửi comment lên GitHub.', { exact: true }).waitFor();
    assert(publishRequests.length === 1 && publishRequests[0].mode === 'comment' &&
      publishRequests[0].findingIds.length === 0 &&
      publishRequests[0].summaryBody.endsWith('Vui lòng kiểm tra chữ ký hàm trong test.'),
      'Explicit confirmation should send one edited, summary-only COMMENT review');
    await issueDialog.getByRole('button', { name: 'Đóng', exact: true }).click();
    await commentButton.click();
    const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X51sAAAAASUVORK5CYII=';
    await issueDialog.getByLabel('Ảnh đính kèm').setInputFiles({
      name: 'compiler.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64')
    });
    await issueDialog.getByText('compiler.png', { exact: true }).waitFor();
    assert(publishRequests.length === 1, 'Selecting an image must not upload it');
    await issueDialog.getByRole('button', { name: 'Gửi comment', exact: true }).click();
    await issueDialog.getByText('Đã gửi comment lên GitHub.', { exact: true }).waitFor();
    assert(publishRequests.length === 2 && publishRequests[1].mode === 'comment' &&
      publishRequests[1].imageBase64 === image, 'An explicitly confirmed comment should carry the selected image');

    assert(pageErrors.length === 0, `Uncaught page errors: ${pageErrors.join(' | ')}`);
    assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join(' | ')}`);
    assert(
      server5xxResponses.length === 0,
      `Engine returned 5xx responses: ${server5xxResponses.join(' | ')}`
    );

    log('ALL Desktop UI E2E smoke checks PASSED (0 page errors, 0 console errors, 0 external font requests).');

    if (engineLogs.includes('FATAL') || viteLogs.includes('FATAL')) {
      throw new Error('Unexpected FATAL log output detected.');
    }
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    for (const proc of children) {
      if (!proc.killed) {
        proc.kill('SIGTERM');
      }
    }
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[e2e-smoke] FAILED:', err);
  process.exit(1);
});
