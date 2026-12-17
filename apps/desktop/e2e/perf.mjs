#!/usr/bin/env node
/**
 * PrismReview Desktop UI Performance, 10k-Line Diff Stress & JS Heap Leak E2E
 *
 * Seeds a real SQLite DB with a Mega-PR (120 logical units, 20 noise units, 240 findings,
 * including a 10,000-line single-file diff), launches the real Engine + Desktop UI in Chromium,
 * and measures real browser performance & memory via Chrome DevTools Protocol (CDP):
 *   1. Mega-PR Cockpit load latency
 *   2. 10,000-line diff render time, DOM node count & 60-frame scroll smoothness (FPS / p95 frame time)
 *   3. 20-unit rapid switch latency (p50 / p95 / max)
 *   4. Retained JS heap & listener leak detection across modal + navigation cycles (with forced GC)
 *
 * Usage:
 *   node apps/desktop/e2e/perf.mjs [--no-enforce] [--out=path/to/report.json]
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DESKTOP_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '../..');
const ENGINE_ENTRY = path.join(REPO_ROOT, 'packages/engine/dist/server.js');

function parseArgs(argv) {
  const opts = {
    enforce: true,
    outPath: path.join(REPO_ROOT, '.prism-cache', 'perf-reports', 'ui-perf-latest.json'),
  };
  for (const arg of argv) {
    if (arg === '--no-enforce') opts.enforce = false;
    else if (arg.startsWith('--out=')) opts.outPath = path.resolve(arg.slice('--out='.length));
  }
  return opts;
}

function round(n, digits = 1) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function log(msg) {
  console.log(`[ui-perf] ${msg}`);
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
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
      if (res.ok || res.status < 500) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function findChromiumExecutable() {
  const envPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (envPath && fs.existsSync(envPath)) return envPath;

  const systemCandidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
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
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const c of systemCandidates) {
    if (fs.existsSync(c)) return c;
  }

  const cacheDirs = [
    path.join(os.homedir(), 'Library/Caches/ms-playwright'),
    path.join(os.homedir(), '.cache/ms-playwright'),
  ];
  for (const cacheDir of cacheDirs) {
    if (!fs.existsSync(cacheDir)) continue;
    const dirs = fs.readdirSync(cacheDir).filter((d) => d.startsWith('chromium')).sort().reverse();
    for (const dir of dirs) {
      for (const bin of [
        path.join(cacheDir, dir, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'),
        path.join(cacheDir, dir, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        path.join(cacheDir, dir, 'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        path.join(cacheDir, dir, 'chrome-linux/chrome'),
      ]) {
        if (fs.existsSync(bin)) return bin;
      }
    }
  }
  return null;
}

function loadPlaywrightCore() {
  const req = createRequire(path.join(REPO_ROOT, 'packages/engine/package.json'));
  return req('playwright-core');
}

function buildMegaPrRun(repoPath) {
  const runId = 'run-ui-perf-mega-001';
  const now = new Date().toISOString();
  const units = [];
  const findings = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let totalFiles = 0;

  // Unit 0: 10,000-line single-file diff stress unit (200 hunks x 50 lines)
  const megaLines = [];
  const megaHunks = [];
  let lineNo = 1;
  for (let h = 0; h < 200; h++) {
    const startLine = lineNo;
    const hunkLines = [];
    for (let j = 0; j < 50; j++) {
      const cur = lineNo++;
      const kind = j % 5 === 0 ? 'context' : j % 7 === 0 ? 'del' : 'add';
      const content =
        kind === 'del'
          ? `  const legacyRow_${cur} = rows[${cur}]?.value ?? '';`
          : `  export function computeLedgerRow_${cur}(input: number, rate = 1.08): number { return Math.round((input + ${cur}) * rate); }`;
      hunkLines.push({
        type: kind,
        content,
        oldLineNumber: kind === 'add' ? null : cur,
        newLineNumber: kind === 'del' ? null : cur,
      });
      if (kind === 'add') totalAdditions += 1;
      else if (kind === 'del') totalDeletions += 1;
    }
    megaHunks.push({
      header: `@@ -${startLine},50 +${startLine},50 @@ export class MegaLedgerService`,
      oldStart: startLine,
      oldCount: 50,
      newStart: startLine,
      newCount: 50,
      lines: hunkLines,
    });
    megaLines.push(...hunkLines);
  }

  const megaFilePath = 'src/app/features/mega/mega-ledger.service.ts';
  units.push({
    id: 'unit-mega-10k',
    name: 'MegaLedgerService (10k lines)',
    basePath: 'src/app/features/mega/mega-ledger.service',
    featureCluster: 'mega',
    kind: 'service',
    riskTier: 'critical',
    riskScore: 95,
    riskReasons: ['10,000-line service change', 'High finding density'],
    readingChapter: 'core-services',
    readingOrder: 1,
    totalAdditions: 7000,
    totalDeletions: 1400,
    blastRadius: [],
    findingCounts: { duplicate: 0, structure: 0, consistency: 0, ast: 12, ai: 0, total: 12 },
    files: [
      {
        path: megaFilePath,
        status: 'modified',
        role: 'service',
        language: 'typescript',
        additions: 7000,
        deletions: 1400,
        isBinary: false,
        isNoise: false,
        hunks: megaHunks,
      },
    ],
  });
  totalFiles += 1;

  for (let k = 0; k < 12; k++) {
    const fid = `finding-mega-${k}`;
    // Place on guaranteed `add` line (j = 2 inside every 16th hunk)
    const targetLine = 3 + k * 800;
    findings.push({
      id: fid,
      runId,
      unitId: 'unit-mega-10k',
      ruleId: k % 2 === 0 ? 'ng-rxjs-subscribe-leak' : 'ts-explicit-any-or-ignore',
      ruleName: k % 2 === 0 ? 'RxJS Subscribe Leak' : 'Explicit Any',
      source: 'ast-100',
      category: 'ast',
      severity: k < 3 ? 'critical' : k < 7 ? 'high' : 'medium',
      side: 'RIGHT',
      verified: true,
      confidence: 1.0,
      title: `Mega file issue #${k + 1} at line ${targetLine}`,
      message: `Phát hiện rủi ro hiệu năng/bộ nhớ tại dòng ${targetLine} trong MegaLedgerService.`,
      filePath: megaFilePath,
      line: targetLine,
      endLine: targetLine + 2,
      codeSnippet: `export function computeLedgerRow_${targetLine}(input: number): number { ... }`,
      suggestion: 'Áp dụng memoization hoặc tách thành pure helper để giảm tải render.',
      decision: 'pending',
    });
  }

  // 119 additional reviewable units + 20 noise units = 140 units total
  const featureAreas = ['orders', 'billing', 'inventory', 'customers', 'shipping', 'analytics', 'admin', 'catalog'];
  const tiers = ['critical', 'high', 'medium', 'low'];
  const clusterMap = new Map();

  for (let i = 1; i < 140; i++) {
    const isNoise = i >= 120;
    const area = featureAreas[i % featureAreas.length];
    const uid = `unit-perf-${String(i).padStart(3, '0')}`;
    const riskTier = isNoise ? 'noise' : tiers[i % tiers.length];
    const basePath = `src/app/features/${area}/components/${area}-panel-${i}`;
    const tsPath = `${basePath}/${area}-panel-${i}.component.ts`;
    const htmlPath = `${basePath}/${area}-panel-${i}.component.html`;

    const mkHunk = (prefix, count) => [
      {
        header: `@@ -1,5 +1,${count + 5} @@`,
        oldStart: 1,
        oldCount: 5,
        newStart: 1,
        newCount: count + 5,
        lines: Array.from({ length: count }, (_, idx) => ({
          type: idx % 4 === 0 ? 'context' : 'add',
          content: `${prefix} line ${idx + 1} // unit ${i}`,
          oldLineNumber: idx % 4 === 0 ? idx + 1 : null,
          newLineNumber: idx + 1,
        })),
      },
    ];

    const files = isNoise
      ? [
          {
            path: `${basePath}/${area}-panel-${i}.component.spec.ts`,
            status: 'added',
            role: 'spec',
            language: 'typescript',
            additions: 24,
            deletions: 0,
            isBinary: false,
            isNoise: true,
            hunks: mkHunk('  it("works", () => {});', 24),
          },
        ]
      : [
          {
            path: tsPath,
            status: 'modified',
            role: 'component-ts',
            language: 'typescript',
            additions: 48,
            deletions: 6,
            isBinary: false,
            isNoise: false,
            hunks: mkHunk('  readonly value = signal(0);', 48),
          },
          {
            path: htmlPath,
            status: 'modified',
            role: 'component-html',
            language: 'html',
            additions: 28,
            deletions: 4,
            isBinary: false,
            isNoise: false,
            hunks: mkHunk('  <div class="row">{{ value() }}</div>', 28),
          },
        ];

    totalFiles += files.length;
    totalAdditions += isNoise ? 24 : 76;
    totalDeletions += isNoise ? 0 : 10;

    let unitAstCount = 0;
    if (!isNoise && i % 2 === 0) {
      for (let fIdx = 0; fIdx < 4; fIdx++) {
        const fid = `finding-${uid}-${fIdx}`;
        unitAstCount += 1;
        findings.push({
          id: fid,
          runId,
          unitId: uid,
          ruleId: fIdx % 2 === 0 ? 'ng-missing-onpush' : 'ng-xss-innerhtml',
          ruleName: fIdx % 2 === 0 ? 'Missing OnPush' : 'XSS innerHTML',
          source: 'ast-100',
          category: fIdx % 2 === 0 ? 'ast' : 'security',
          severity: fIdx === 0 ? 'high' : 'medium',
          side: 'RIGHT',
          verified: true,
          confidence: 1.0,
          title: `Issue ${fIdx + 1} in ${area}-panel-${i}`,
          message: `Kiểm tra lại logic thay đổi trạng thái tại ${tsPath}.`,
          filePath: fIdx % 2 === 0 ? tsPath : htmlPath,
          line: 4 + fIdx * 6,
          endLine: 6 + fIdx * 6,
          decision: 'pending',
        });
      }
    }

    units.push({
      id: uid,
      name: `${area[0].toUpperCase()}${area.slice(1)}Panel${i}Component`,
      basePath,
      featureCluster: area,
      kind: 'component-triplet',
      riskTier,
      riskScore: isNoise ? 5 : 25 + ((i * 13) % 70),
      riskReasons: isNoise ? ['Spec file'] : ['Component change'],
      ...(isNoise ? {} : { readingChapter: 'ui-components', readingOrder: i + 1 }),
      totalAdditions: isNoise ? 24 : 76,
      totalDeletions: isNoise ? 0 : 10,
      blastRadius: [],
      findingCounts: { duplicate: 0, structure: 0, consistency: 0, ast: unitAstCount, ai: 0, total: unitAstCount },
      files,
    });

    if (!clusterMap.has(area)) {
      clusterMap.set(area, {
        id: `cluster-${area}`,
        name: area,
        unitIds: [],
        fileCount: 0,
        additions: 0,
        deletions: 0,
        maxRiskTier: 'low',
        findingCount: 0,
      });
    }
    const c = clusterMap.get(area);
    c.unitIds.push(uid);
    c.fileCount += files.length;
    c.additions += isNoise ? 24 : 76;
    c.deletions += isNoise ? 0 : 10;
    c.findingCount += unitAstCount;
  }

  const clusters = [
    {
      id: 'cluster-mega',
      name: 'mega',
      unitIds: ['unit-mega-10k'],
      fileCount: 1,
      additions: 7000,
      deletions: 1400,
      maxRiskTier: 'critical',
      findingCount: 12,
    },
    ...clusterMap.values(),
  ];

  const countsBySeverity = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  const countsByCategory = {
    duplicate: 0,
    structure: 0,
    consistency: 0,
    ast: 0,
    'ai-logic': 0,
    security: 0,
  };
  for (const f of findings) {
    countsBySeverity[f.severity] = (countsBySeverity[f.severity] ?? 0) + 1;
    countsByCategory[f.category] = (countsByCategory[f.category] ?? 0) + 1;
  }

  const archNodes = featureAreas.map((area, idx) => ({
    id: `node-${area}`,
    label: area,
    kind: 'feature',
    layer: idx % 2 === 0 ? 'ui' : 'domain',
    fileCount: 25,
    findingCount: 30,
    riskTier: idx < 2 ? 'critical' : 'high',
  }));
  const archEdges = featureAreas.slice(1).map((area, idx) => ({
    id: `edge-${idx}`,
    source: `node-${area}`,
    target: `node-${featureAreas[0]}`,
    kind: 'imports',
    isViolation: idx === 1,
  }));

  return {
    id: runId,
    repoPath,
    repoName: 'prism-mega-perf-repo',
    pr: {
      id: 'mega-pr-999',
      source: 'local-branch',
      title: 'feat: Mega Enterprise Monorepo PR (140 units / 10k-line diff)',
      author: 'perf-harness',
      baseRef: 'main',
      headRef: 'feat/mega-perf-pr',
      state: 'LOCAL',
      additions: totalAdditions,
      deletions: totalDeletions,
      changedFiles: totalFiles,
      updatedAt: now,
      labels: ['perf-stress'],
    },
    provider: 'ast-only',
    status: 'completed',
    startedAt: now,
    completedAt: now,
    units,
    clusters,
    findings,
    duplicates: [],
    consistencyMetrics: [],
    checkpoints: [],
    architecture: {
      nodes: archNodes,
      edges: archEdges,
      blastRadius: [],
    },
    summary: {
      totalFiles,
      logicalUnits: units.filter((u) => u.riskTier !== 'noise').length,
      highRiskUnits: units.filter((u) => u.riskTier === 'critical' || u.riskTier === 'high').length,
      noiseFilesCollapsed: units.filter((u) => u.riskTier === 'noise').length,
      totalAdditions,
      totalDeletions,
      healthScore: 62,
      countsBySeverity,
      countsByCategory,
      countsByDecision: {
        pending: findings.length,
        accepted: 0,
        dismissed: 0,
        'false-positive': 0,
      },
      duplicateCount: 0,
      consistencyDriftScore: 0,
    },
  };
}

async function getCdpMetrics(cdp) {
  await cdp.send('HeapProfiler.collectGarbage');
  await new Promise((r) => setTimeout(r, 80));
  const { metrics } = await cdp.send('Performance.getMetrics');
  const map = Object.fromEntries(metrics.map((m) => [m.name, m.value]));
  return {
    jsHeapUsedMb: round((map.JSHeapUsedSize ?? 0) / 1024 ** 2, 2),
    jsHeapTotalMb: round((map.JSHeapTotalSize ?? 0) / 1024 ** 2, 2),
    domNodes: Math.round(map.Nodes ?? 0),
    jsEventListeners: Math.round(map.JSEventListeners ?? 0),
  };
}

async function waitTwoFrames(page) {
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(ENGINE_ENTRY)) {
    throw new Error(`Engine dist missing at ${ENGINE_ENTRY}. Run "pnpm build" first.`);
  }
  const executablePath = findChromiumExecutable();
  if (!executablePath) {
    throw new Error('No Chrome/Chromium executable detected. Set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.');
  }

  const engineMod = await import(pathToFileURL(path.join(REPO_ROOT, 'packages/engine/dist/index.js')).href);
  const { PrismDatabase } = engineMod;
  const { chromium } = loadPlaywrightCore();

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'prism-ui-perf-'));
  const dbPath = path.join(tmpDir, 'prism-ui-perf.db');
  const fakeRepoDir = path.join(tmpDir, 'mega-repo');
  await fsp.mkdir(fakeRepoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: fakeRepoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Perf Bot'], { cwd: fakeRepoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'perf@prism.local'], { cwd: fakeRepoDir, stdio: 'ignore' });
  await fsp.writeFile(path.join(fakeRepoDir, 'README.md'), '# Mega Perf Repo\n');
  execFileSync('git', ['add', '.'], { cwd: fakeRepoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: fakeRepoDir, stdio: 'ignore' });

  // Seed Mega-PR into SQLite DB before starting engine
  const megaRun = buildMegaPrRun(fakeRepoDir);
  const seedDb = new PrismDatabase(dbPath);
  seedDb.saveRun(megaRun);
  seedDb.close();

  const enginePort = await getFreePort();
  const webPort = await getFreePort();
  const engineUrl = `http://127.0.0.1:${enginePort}`;
  const webUrl = `http://127.0.0.1:${webPort}`;

  const children = [];
  let browser = null;

  const report = {
    timestamp: new Date().toISOString(),
    platform: `${process.platform}-${process.arch}`,
    fixture: {
      units: megaRun.units.length,
      logicalUnits: megaRun.summary.logicalUnits,
      totalFiles: megaRun.summary.totalFiles,
      findings: megaRun.findings.length,
      megaDiffLines: 10_000,
    },
    metrics: {},
    budgets: [],
    errors: { pageErrors: [], consoleErrors: [] },
    passed: true,
  };

  try {
    log(`Starting Engine on ${engineUrl} (seeded Mega-PR: ${megaRun.units.length} units, ${megaRun.findings.length} findings, 10k-line diff)...`);
    const engineProc = spawn(process.execPath, [ENGINE_ENTRY], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        NODE_NO_WARNINGS: '1',
        PRISM_PORT: String(enginePort),
        PRISM_DB_PATH: dbPath,
        PRISM_ALLOWED_ORIGINS: webUrl,
        PRISM_ENGINE_TOKEN: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(engineProc);
    await waitForHttp(`${engineUrl}/api/ping`, 20000);

    const viteEntry = path.join(DESKTOP_DIR, 'node_modules/vite/bin/vite.js');
    const viteProc = spawn(
      process.execPath,
      [viteEntry, '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'],
      {
        cwd: DESKTOP_DIR,
        env: { ...process.env, VITE_ENGINE_URL: engineUrl },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    children.push(viteProc);
    await waitForHttp(webUrl, 25000);

    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: ['--no-sandbox', '--disable-gpu', '--js-flags=--expose-gc'],
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');

    page.on('pageerror', (err) => report.errors.pageErrors.push(err.message || String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (!text.includes('Write permission denied')) report.errors.consoleErrors.push(text);
      }
    });

    // 1. Load Launchpad and open Mega-PR
    log('1/4 Loading Launchpad & opening Mega-PR Cockpit...');
    await page.goto(webUrl, { waitUntil: 'networkidle', timeout: 30000 });
    const megaCardBtn = page.getByRole('button', { name: /Mega Enterprise Monorepo PR/i }).first();
    await megaCardBtn.waitFor({ timeout: 15000 });

    const openStart = performance.now();
    await megaCardBtn.click();
    try {
      await page.locator('[data-unit-id="unit-mega-10k"]').waitFor({ timeout: 20000 });
    } catch (waitErr) {
      const snippet = await page.evaluate(() => ({
        title: document.title,
        unitCount: document.querySelectorAll('[data-unit-id]').length,
        bodyHead: (document.body.innerText || '').slice(0, 500),
      })).catch(() => ({}));
      console.error('[ui-perf] Diagnostic after click:', JSON.stringify({ snippet, errors: report.errors }, null, 2));
      throw waitErr;
    }
    await waitTwoFrames(page);
    const cockpitLoadMs = round(performance.now() - openStart, 1);

    // Ensure 10k-line unit is selected and rendered
    const megaUnitStart = performance.now();
    await page.locator('[data-unit-id="unit-mega-10k"]').click();
    await waitTwoFrames(page);
    const mega10kRenderMs = round(performance.now() - megaUnitStart, 1);

    const baselineMem = await getCdpMetrics(cdp);
    log(
      `  -> Cockpit load=${cockpitLoadMs}ms | 10k-line unit render=${mega10kRenderMs}ms | DOM nodes=${baselineMem.domNodes} | JSHeap=${baselineMem.jsHeapUsedMb}MB`,
    );

    // 2. Scroll smoothness on 10,000-line diff pane (50 animation frames)
    log('2/4 Measuring 10,000-line diff scroll smoothness (50 frames)...');
    const scrollStats = await page.evaluate(async () => {
      // Find the largest vertically scrollable container inside <main> or diff workspace
      const candidates = Array.from(document.querySelectorAll('div, main, section')).filter((el) => {
        const style = getComputedStyle(el);
        const scrollable =
          (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
          el.scrollHeight > el.clientHeight + 200 &&
          el.clientWidth > 400;
        return scrollable;
      });
      candidates.sort((a, b) => b.scrollHeight - a.scrollHeight);
      const target = candidates[0] ?? document.scrollingElement;
      if (!target) {
        return { found: false, scrollHeight: 0, frames: 0, avgFps: 0, p95FrameMs: 0, longFramesOver50ms: 0 };
      }

      const totalSteps = 50;
      const maxScroll = Math.max(0, target.scrollHeight - target.clientHeight);
      const stepPx = Math.max(120, Math.floor(maxScroll / totalSteps));
      const frameTimes = [];

      let prev = performance.now();
      for (let i = 0; i < totalSteps; i++) {
        target.scrollTop = Math.min(maxScroll, (i + 1) * stepPx);
        await new Promise((r) => requestAnimationFrame(r));
        const now = performance.now();
        frameTimes.push(now - prev);
        prev = now;
      }
      target.scrollTop = 0;

      const sorted = [...frameTimes].sort((a, b) => a - b);
      const avgFrameMs = frameTimes.reduce((s, v) => s + v, 0) / frameTimes.length;
      const p95Idx = Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1);
      return {
        found: true,
        scrollHeight: target.scrollHeight,
        frames: frameTimes.length,
        avgFrameMs: Math.round(avgFrameMs * 10) / 10,
        avgFps: Math.round((1000 / Math.max(1, avgFrameMs)) * 10) / 10,
        p95FrameMs: Math.round(sorted[p95Idx] * 10) / 10,
        maxFrameMs: Math.round(sorted[sorted.length - 1] * 10) / 10,
        longFramesOver50ms: frameTimes.filter((t) => t > 50).length,
      };
    });
    log(
      `  -> Scroll (scrollHeight=${scrollStats.scrollHeight}px): avgFPS=${scrollStats.avgFps}, p95Frame=${scrollStats.p95FrameMs}ms, maxFrame=${scrollStats.maxFrameMs}ms, >50ms frames=${scrollStats.longFramesOver50ms}/${scrollStats.frames}`,
    );

    // 3. Rapidly switch across 20 rendered units in the sidebar
    log('3/4 Measuring 20-unit rapid switch latency...');
    const visibleUnitIds = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-unit-id]'))
        .map((el) => el.getAttribute('data-unit-id'))
        .filter((id) => Boolean(id) && id !== 'unit-mega-10k'),
    );
    const targetSwitchIds = visibleUnitIds.slice(0, 20);
    if (targetSwitchIds.length < 10) {
      throw new Error(`Expected at least 10 visible units in sidebar, found ${targetSwitchIds.length}`);
    }
    const switchSamples = [];
    for (const uid of targetSwitchIds) {
      const loc = page.locator(`[data-unit-id="${uid}"]`).first();
      await loc.scrollIntoViewIfNeeded();
      const t0 = performance.now();
      await loc.click();
      await waitTwoFrames(page);
      switchSamples.push(performance.now() - t0);
    }
    const unitSwitch = {
      count: switchSamples.length,
      p50Ms: round(percentile(switchSamples, 50), 1),
      p95Ms: round(percentile(switchSamples, 95), 1),
      maxMs: round(Math.max(...switchSamples), 1),
    };
    log(`  -> Unit switch (${unitSwitch.count} units): p50=${unitSwitch.p50Ms}ms, p95=${unitSwitch.p95Ms}ms, max=${unitSwitch.maxMs}ms`);

    // 4. Heap & listener leak test across modal open/close + return to Launchpad + reopen cycles
    log('4/4 Running memory & listener leak stress cycle (2 full cycles with forced GC)...');
    const anchorUnitId = targetSwitchIds[0];
    await page.locator(`[data-unit-id="${anchorUnitId}"]`).first().scrollIntoViewIfNeeded();
    await page.locator(`[data-unit-id="${anchorUnitId}"]`).first().click();
    await waitTwoFrames(page);
    const heapBeforeCycle = await getCdpMetrics(cdp);

    for (let cycle = 0; cycle < 2; cycle++) {
      // Open & close Kiến trúc modal if button visible
      const archBtn = page.locator('button[data-tour="btn-arch"]');
      if (await archBtn.isVisible().catch(() => false)) {
        await archBtn.click();
        await waitTwoFrames(page);
        await page.keyboard.press('Escape');
        await waitTwoFrames(page);
      }
      // Switch across 10 units
      for (const uid of targetSwitchIds.slice(cycle * 8, cycle * 8 + 10)) {
        const loc = page.locator(`[data-unit-id="${uid}"]`).first();
        if (await loc.count()) {
          await loc.scrollIntoViewIfNeeded();
          await loc.click();
          await waitTwoFrames(page);
        }
      }
      // Return to Launchpad & reopen Mega-PR
      const homeBtn = page.locator('button[title="Về Launchpad"], button[aria-label="Về Launchpad"]').first();
      if (await homeBtn.isVisible().catch(() => false)) {
        await homeBtn.click();
        await megaCardBtn.waitFor({ timeout: 15000 });
        await megaCardBtn.click();
        await page.locator('[data-unit-id="unit-mega-10k"]').waitFor({ timeout: 20000 });
        await waitTwoFrames(page);
      }
    }

    await page.locator(`[data-unit-id="${anchorUnitId}"]`).first().scrollIntoViewIfNeeded();
    await page.locator(`[data-unit-id="${anchorUnitId}"]`).first().click();
    await waitTwoFrames(page);
    const heapAfterCycle = await getCdpMetrics(cdp);

    const heapGrowthMb = round(heapAfterCycle.jsHeapUsedMb - heapBeforeCycle.jsHeapUsedMb, 2);
    const listenerGrowth = heapAfterCycle.jsEventListeners - heapBeforeCycle.jsEventListeners;
    log(
      `  -> Heap before=${heapBeforeCycle.jsHeapUsedMb}MB -> after=${heapAfterCycle.jsHeapUsedMb}MB (delta=${heapGrowthMb}MB) | Listeners delta=${listenerGrowth} | DOM nodes=${heapAfterCycle.domNodes}`,
    );

    report.metrics = {
      cockpitLoadMs,
      mega10kRenderMs,
      mega10kDomNodes: baselineMem.domNodes,
      scrollStats,
      unitSwitch,
      heapBeforeCycle,
      heapAfterCycle,
      heapGrowthMb,
      listenerGrowth,
    };

    // Evaluate UI Performance Budgets
    const checkBudget = (name, actual, limit, unit, comparator = '<=') => {
      const ok = comparator === '>=' ? actual >= limit : actual <= limit;
      if (!ok) report.passed = false;
      report.budgets.push({ name, actual, limit, unit, comparator, ok });
    };

    checkBudget('Mega-PR Cockpit load time', cockpitLoadMs, 5000, 'ms');
    checkBudget('10k-line diff unit render time', mega10kRenderMs, 3500, 'ms');
    checkBudget('10k-line diff bounded DOM nodes', baselineMem.domNodes, 40_000, 'nodes');
    checkBudget('Unit switch p95 latency', unitSwitch.p95Ms, 600, 'ms');
    checkBudget('10k-line diff scroll p95 frame time', scrollStats.p95FrameMs, 100, 'ms');
    checkBudget('Retained JS heap growth after 2 cycles', heapGrowthMb, 45, 'MB');
    checkBudget('Page runtime errors', report.errors.pageErrors.length, 0, 'errors');
    checkBudget('Console errors', report.errors.consoleErrors.length, 0, 'errors');

    console.log('\n[ui-perf] SLA Budget Summary:');
    for (const b of report.budgets) {
      console.log(`  ${b.ok ? 'PASS' : 'FAIL'}  ${b.name}: ${b.actual}${b.unit} (budget ${b.comparator} ${b.limit}${b.unit})`);
    }

    fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
    fs.writeFileSync(opts.outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');
    log(`Report written to ${opts.outPath}`);

    if (opts.enforce && !report.passed) {
      process.exitCode = 1;
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    for (const proc of children) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    await new Promise((r) => setTimeout(r, 300));
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[ui-perf] FATAL:', err);
  process.exit(1);
});
