#!/usr/bin/env node
/**
 * Cross-Platform Clean-Room ("Máy Trắng") Standalone Bundle Verifier
 *
 * Verifies that PrismReview's bundled Node 22 LTS + @prism/engine + @prism/fixtures
 * runs 100% standalone on fresh macOS, Windows, and Linux machines with NO system
 * Node.js, NO pnpm, and NO source repo:
 *   1. Validates bundle structure: bundled Node 22 binary (`bin/node` or `bin/node.exe`),
 *      `dist/server.js`, `fixtures-pkg/dist/index.js`, matching `@ast-grep/napi-*`
 *      native addon, ZERO symlinks inside `engine/`, and ZERO Google Fonts URLs.
 *   2. Copies the app bundle (macOS `.app`) or standalone engine dir (Windows/Linux)
 *      into an isolated temporary folder completely outside this git workspace.
 *   3. Boots ONLY the bundled Node runtime with stripped PATH (no Node in PATH),
 *      isolated HOME/USERPROFILE, PRISM_DB_PATH, PRISM_DEMO_REPO_DIR, and 256-bit
 *      PRISM_ENGINE_TOKEN.
 *   4. Verifies `/api/ping` (`authRequired: true`), `401` without token, `200` with
 *      `X-Prism-Token`, and runs `POST /api/runs/demo` to completion — proving
 *      `@ast-grep/napi`, `node:sqlite`, Angular compiler, and external demo repo
 *      generation all work cleanly without mutating the app bundle!
 *
 * Usage:
 *   node scripts/verify-standalone-bundle.mjs [--app <PrismReview.app>] [--engine-dir <dir>]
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
  let appPath = null;
  let engineDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--app' && argv[i + 1]) {
      appPath = path.resolve(argv[++i]);
    } else if (argv[i] === '--engine-dir' && argv[i + 1]) {
      engineDir = path.resolve(argv[++i]);
    }
  }

  if (!appPath && !engineDir) {
    if (process.platform === 'darwin') {
      appPath = path.join(
        REPO_ROOT,
        'apps/desktop/src-tauri/target/release/bundle/macos/PrismReview.app'
      );
    } else {
      engineDir = path.join(REPO_ROOT, 'apps/desktop/src-tauri/resources/engine');
    }
  }
  return { appPath, engineDir };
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

function buildMinimalCleanRoomPath() {
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const candidates = [
      path.join(sysRoot, 'System32'),
      sysRoot,
      'C:\\Program Files\\Git\\cmd',
      'C:\\Program Files\\Git\\usr\\bin',
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'cmd')
    ].filter((p) => p && fs.existsSync(p));
    return candidates.join(';');
  }
  return '/usr/bin:/bin';
}

async function main() {
  const { appPath, engineDir: explicitEngineDir } = parseArgs(process.argv.slice(2));
  const isWin = process.platform === 'win32';
  const nodeBinName = isWin ? 'node.exe' : 'node';

  const sourceEngineDir = appPath
    ? path.join(appPath, 'Contents/Resources/engine')
    : explicitEngineDir;

  if (appPath) {
    log(`Inspecting macOS app bundle: ${appPath}`);
    assert(fs.existsSync(appPath), `App bundle not found at ${appPath}`);
    const macosBin = path.join(appPath, 'Contents/MacOS/prism-review');
    assert(fs.existsSync(macosBin), `Missing main executable: ${macosBin}`);
  } else {
    log(`Inspecting standalone engine bundle (${process.platform}-${process.arch}): ${sourceEngineDir}`);
  }

  assert(sourceEngineDir && fs.existsSync(sourceEngineDir), `Engine dir not found: ${sourceEngineDir}`);

  const bundledNode = path.join(sourceEngineDir, 'bin', nodeBinName);
  const serverEntry = path.join(sourceEngineDir, 'dist', 'server.js');
  const fixturesEntry = path.join(sourceEngineDir, 'fixtures-pkg', 'dist', 'index.js');
  const astGrepScopeDir = path.join(sourceEngineDir, 'node_modules', '@ast-grep');

  assert(fs.existsSync(bundledNode), `Missing bundled Node binary: ${bundledNode}`);
  assert(fs.existsSync(serverEntry), `Missing bundled engine server: ${serverEntry}`);
  assert(fs.existsSync(fixturesEntry), `Missing bundled fixtures module: ${fixturesEntry}`);
  assert(fs.existsSync(astGrepScopeDir), `Missing @ast-grep in bundled node_modules`);

  const astGrepEntries = await fsp.readdir(astGrepScopeDir);
  const nativePrefix = `napi-${process.platform}-`;
  const matchingAddon = astGrepEntries.find((name) => name.startsWith(nativePrefix));
  assert(
    Boolean(matchingAddon),
    `Missing native @ast-grep/${nativePrefix}* addon in ${astGrepScopeDir} (found: ${astGrepEntries.join(', ')})`
  );
  log(`Verified native AST addon: @ast-grep/${matchingAddon}`);

  const symlinkCount = await countSymlinks(sourceEngineDir);
  assert(symlinkCount === 0, `Found ${symlinkCount} symlink(s) inside engine bundle`);
  log('Verified 0 symlinks inside engine bundle.');

  const builtIndexHtml = path.join(REPO_ROOT, 'apps/desktop/dist/index.html');
  if (fs.existsSync(builtIndexHtml)) {
    const html = await fsp.readFile(builtIndexHtml, 'utf8');
    assert(!html.includes('fonts.googleapis.com'), 'index.html still references Google Fonts CDN!');
    assert(!/<script(?![^>]*\bsrc=)/i.test(html), 'index.html contains an inline <script> tag!');
    log('Verified built index.html has zero CDN fonts and zero inline scripts.');
  }

  // Clean-room copy completely outside the git workspace
  const cleanRoom = await fsp.mkdtemp(path.join(os.tmpdir(), 'prism-cleanroom-'));
  const fakeHome = path.join(cleanRoom, 'home');
  const dbPath = path.join(fakeHome, 'prism-data', 'prism.db');
  const demoRepoDir = path.join(fakeHome, '.prismreview', 'demo-angular-repo');
  const token = crypto.randomBytes(32).toString('hex');
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  let child = null;

  try {
    await fsp.mkdir(fakeHome, { recursive: true });
    let cleanEngineDir;
    if (appPath) {
      const copiedApp = path.join(cleanRoom, 'PrismReview.app');
      log(`Copying PrismReview.app to clean-room ${copiedApp}...`);
      await fsp.cp(appPath, copiedApp, { recursive: true });
      cleanEngineDir = path.join(copiedApp, 'Contents/Resources/engine');
    } else {
      cleanEngineDir = path.join(cleanRoom, 'engine');
      log(`Copying standalone engine to clean-room ${cleanEngineDir}...`);
      await fsp.cp(sourceEngineDir, cleanEngineDir, { recursive: true });
    }

    const cleanNode = path.join(cleanEngineDir, 'bin', nodeBinName);
    const cleanServer = path.join(cleanEngineDir, 'dist', 'server.js');
    const strippedPath = buildMinimalCleanRoomPath();

    log(`Booting bundled Node 22 engine with stripped PATH (${strippedPath}) on ${baseUrl}...`);
    const cleanEnv = {
      PATH: strippedPath,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
      APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
      TMPDIR: cleanRoom,
      TEMP: cleanRoom,
      TMP: cleanRoom,
      ...(isWin && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      ...(isWin && process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
      NODE_NO_WARNINGS: '1',
      PRISM_PORT: String(port),
      PRISM_DB_PATH: dbPath,
      PRISM_DEMO_REPO_DIR: demoRepoDir,
      PRISM_ENGINE_TOKEN: token
    };

    // On Windows, Tauri's resource_dir() can produce verbatim `\\?\` paths; verify server.js starts even with one!
    const serverArg =
      isWin && !cleanServer.startsWith('\\\\?\\') ? `\\\\?\\${cleanServer}` : cleanServer;
    child = spawn(cleanNode, [serverArg], {
      cwd: cleanEngineDir,
      env: cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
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

    const pingDeadline = Date.now() + 25000;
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

    // Verify full Demo PR scan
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

    let run = null;
    const scanDeadline = Date.now() + 60000;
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

    assert(
      run && run.status === 'completed',
      `Expected completed demo scan, got ${run?.status} (${run?.error ?? stderrBuf})`
    );
    assert(Array.isArray(run.units) && run.units.length > 0, 'Expected demo run to produce Angular units');
    assert(Array.isArray(run.findings) && run.findings.length > 0, 'Expected demo run to produce findings');

    assert(fs.existsSync(demoRepoDir), `Expected demo repo at isolated ${demoRepoDir}`);
    assert(
      !fs.existsSync(path.join(cleanEngineDir, 'fixtures-pkg', 'demo-angular-repo')),
      'Demo repo leaked inside engine bundle!'
    );

    log(
      `CLEAN-ROOM VERIFICATION PASSED (${process.platform}-${process.arch})! (${run.units.length} units, ${run.findings.length} findings, isolated demo repo & SQLite verified).`
    );
  } finally {
    if (child && !child.killed) {
      child.kill('SIGTERM');
    }
    await new Promise((r) => setTimeout(r, 400));
    await fsp.rm(cleanRoom, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[verify-bundle] FAILED:', err);
  process.exit(1);
});
