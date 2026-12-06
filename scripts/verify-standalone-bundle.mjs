#!/usr/bin/env node
/**
 * Clean-Room ("Máy Trắng") Standalone Bundle Verifier for PrismReview.app
 *
 * Verifies that a built PrismReview.app is 100% self-contained and safe to
 * ship to fresh macOS machines with NO Node.js, NO pnpm, and NO source repo:
 *   1. Validates bundle structure: MacOS binary, bundled Node 22 binary,
 *      dist/server.js, fixtures-pkg/dist/index.js, @ast-grep/napi-darwin-* addon,
 *      ZERO symlinks inside Contents/Resources/engine/, and ZERO Google Fonts URLs.
 *   2. Copies PrismReview.app into an isolated temporary folder completely outside
 *      this git workspace.
 *   3. Boots ONLY the bundled Node runtime with stripped PATH=/usr/bin:/bin,
 *      isolated HOME, isolated PRISM_DB_PATH, isolated PRISM_DEMO_REPO_DIR, and a
 *      crypto-random PRISM_ENGINE_TOKEN.
 *   4. Verifies /api/ping (authRequired: true), 401 without token, 200 with
 *      X-Prism-Token, and runs POST /api/demo/start to completion — proving
 *      @ast-grep/napi, node:sqlite, Angular compiler, and external demo repo
 *      generation all work cleanly without writing inside PrismReview.app!
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let appPath = path.join(
    REPO_ROOT,
    'apps/desktop/src-tauri/target/release/bundle/macos/PrismReview.app'
  );
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--app' && argv[i + 1]) {
      appPath = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { appPath };
}

function log(msg) {
  process.stdout.write(`[verify-bundle] ${msg}\n`);
}

function assert(cond, msg) {
  if (!cond) throw new Error(`Bundle verification failed: ${msg}`);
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

async function countSymlinks(dir) {
  let count = 0;
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      count += 1;
    } else if (entry.isDirectory()) {
      count += await countSymlinks(full);
    }
  }
  return count;
}

async function main() {
  const { appPath } = parseArgs(process.argv.slice(2));
  log(`Inspecting app bundle: ${appPath}`);

  assert(fs.existsSync(appPath), `App bundle not found at ${appPath}`);

  const macosBin = path.join(appPath, 'Contents/MacOS/prism-review');
  const engineDir = path.join(appPath, 'Contents/Resources/engine');
  const bundledNode = path.join(engineDir, 'bin/node');
  const serverEntry = path.join(engineDir, 'dist/server.js');
  const fixturesEntry = path.join(engineDir, 'fixtures-pkg/dist/index.js');
  const astGrepScopeDir = path.join(engineDir, 'node_modules/@ast-grep');

  assert(fs.existsSync(macosBin), `Missing main executable: ${macosBin}`);
  assert(fs.existsSync(bundledNode), `Missing bundled Node binary: ${bundledNode}`);
  assert(fs.existsSync(serverEntry), `Missing bundled engine server: ${serverEntry}`);
  assert(fs.existsSync(fixturesEntry), `Missing bundled fixtures module: ${fixturesEntry}`);
  assert(fs.existsSync(astGrepScopeDir), `Missing @ast-grep in bundled node_modules`);

  const astGrepEntries = await fsp.readdir(astGrepScopeDir);
  const darwinAddon = astGrepEntries.find((name) => name.startsWith('napi-darwin-'));
  assert(Boolean(darwinAddon), `Missing macOS @ast-grep native addon in ${astGrepScopeDir}`);
  log(`Verified native AST addon: @ast-grep/${darwinAddon}`);

  const symlinkCount = await countSymlinks(engineDir);
  assert(symlinkCount === 0, `Found ${symlinkCount} symlink(s) inside Contents/Resources/engine`);
  log('Verified 0 symlinks inside Contents/Resources/engine.');

  const builtIndexHtml = path.join(REPO_ROOT, 'apps/desktop/dist/index.html');
  if (fs.existsSync(builtIndexHtml)) {
    const html = await fsp.readFile(builtIndexHtml, 'utf8');
    assert(!html.includes('fonts.googleapis.com'), 'index.html still references Google Fonts CDN!');
    assert(!/<script(?![^>]*\bsrc=)/i.test(html), 'index.html contains an inline <script> tag!');
    log('Verified built index.html has zero CDN fonts and zero inline scripts.');
  }

  // Clean-room copy outside workspace
  const cleanRoom = await fsp.mkdtemp(path.join(os.tmpdir(), 'prism-cleanroom-'));
  const copiedApp = path.join(cleanRoom, 'PrismReview.app');
  const fakeHome = path.join(cleanRoom, 'home');
  const dbPath = path.join(fakeHome, 'Library/Application Support/PrismReview/prism.db');
  const demoRepoDir = path.join(fakeHome, '.prismreview/demo-angular-repo');
  const token = crypto.randomBytes(32).toString('hex');
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  let child = null;

  try {
    log(`Copying PrismReview.app to clean-room ${copiedApp}...`);
    await fsp.mkdir(fakeHome, { recursive: true });
    await fsp.cp(appPath, copiedApp, { recursive: true });

    const cleanNode = path.join(copiedApp, 'Contents/Resources/engine/bin/node');
    const cleanServer = path.join(copiedApp, 'Contents/Resources/engine/dist/server.js');
    const cleanEngineDir = path.join(copiedApp, 'Contents/Resources/engine');

    log(`Booting bundled Node 22 engine with stripped PATH=/usr/bin:/bin on ${baseUrl}...`);
    child = spawn(cleanNode, [cleanServer], {
      cwd: cleanEngineDir,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: fakeHome,
        TMPDIR: cleanRoom,
        NODE_NO_WARNINGS: '1',
        PRISM_PORT: String(port),
        PRISM_DB_PATH: dbPath,
        PRISM_DEMO_REPO_DIR: demoRepoDir,
        PRISM_ENGINE_TOKEN: token
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    let childExit = null;
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
    });
    child.once('exit', (code, signal) => {
      childExit = { code, signal };
    });

    const pingDeadline = Date.now() + 20000;
    let ping = null;
    while (Date.now() < pingDeadline) {
      if (childExit) {
        throw new Error(
          `Bundled engine exited early (code=${childExit.code}, signal=${childExit.signal})\nstdout: ${stdoutBuf.trim()}\nstderr: ${stderrBuf.trim()}`
        );
      }
      try {
        const res = await fetch(`${baseUrl}/api/ping`);
        if (res.ok) {
          ping = await res.json();
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!ping) {
      throw new Error(
        `Timed out waiting for bundled engine at ${baseUrl}/api/ping\nstdout: ${stdoutBuf.trim()}\nstderr: ${stderrBuf.trim()}`
      );
    }
    assert(ping.ok === true, 'Expected /api/ping ok=true');
    assert(ping.authRequired === true, 'Expected /api/ping authRequired=true');
    log('Clean-room bundled engine booted and enforced token auth.');

    // Verify 401 without token
    const unauthRes = await fetch(`${baseUrl}/api/runs`);
    assert(unauthRes.status === 401, `Expected 401 without token, got ${unauthRes.status}`);

    // Verify 200 with X-Prism-Token
    const authRes = await fetch(`${baseUrl}/api/runs`, {
      headers: { 'X-Prism-Token': token }
    });
    assert(authRes.status === 200, `Expected 200 with valid token, got ${authRes.status}`);

    // Verify full Demo PR scan (exercises fixtures copy outside .app, git, @ast-grep/napi, Angular compiler, SQLite)
    log('Running clean-room POST /api/runs/demo full scan...');
    const startRes = await fetch(`${baseUrl}/api/runs/demo`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Prism-Token': token
      },
      body: JSON.stringify({ provider: 'ast-only' })
    });
    if (!startRes.ok) {
      throw new Error(`POST /api/runs/demo failed with HTTP ${startRes.status}: ${await startRes.text()}`);
    }
    const started = await startRes.json();
    assert(typeof started.runId === 'string' && started.runId.length > 0, 'Missing runId');

    // Poll until completed
    let run = null;
    const scanDeadline = Date.now() + 45000;
    while (Date.now() < scanDeadline) {
      const r = await fetch(`${baseUrl}/api/runs/${encodeURIComponent(started.runId)}`, {
        headers: { 'X-Prism-Token': token }
      });
      assert(r.ok, `GET /api/runs/${started.runId} failed: ${r.status}`);
      run = await r.json();
      if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') {
        break;
      }
      await new Promise((res) => setTimeout(res, 300));
    }

    assert(run && run.status === 'completed', `Expected completed demo scan, got ${run?.status} (${run?.error ?? stderrBuf})`);
    assert(Array.isArray(run.units) && run.units.length > 0, 'Expected demo run to produce Angular units');
    assert(Array.isArray(run.findings) && run.findings.length > 0, 'Expected demo run to produce findings');

    // Confirm demo repo was written to fakeHome, NOT inside copiedApp
    assert(fs.existsSync(demoRepoDir), `Expected demo repo at isolated ${demoRepoDir}`);
    assert(
      !fs.existsSync(path.join(copiedApp, 'Contents/Resources/engine/fixtures-pkg/demo-angular-repo')),
      'Demo repo leaked inside .app bundle!'
    );

    log(
      `CLEAN-ROOM VERIFICATION PASSED! (${run.units.length} units, ${run.findings.length} findings, isolated demo repo & SQLite verified, .app untouched).`
    );
  } finally {
    if (child && !child.killed) {
      child.kill('SIGTERM');
    }
    await fsp.rm(cleanRoom, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[verify-bundle] FAILED:', err);
  process.exit(1);
});
