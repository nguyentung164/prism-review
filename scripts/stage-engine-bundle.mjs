#!/usr/bin/env node
/**
 * Stages a completely self-contained PrismReview Engine + Node 22 LTS runtime
 * into `apps/desktop/src-tauri/resources/engine` so PrismReview runs cleanly
 * on fresh macOS, Windows, and Linux machines with zero global Node / pnpm dependencies.
 *
 * Usage:
 *   node scripts/stage-engine-bundle.mjs [--platform darwin|win32|linux] [--arch arm64|x64] [--skip-node]
 */

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const NODE_VERSION = '22.14.0';
const NODE_TARGETS = {
  'darwin-arm64': {
    archive: `node-v${NODE_VERSION}-darwin-arm64.tar.gz`,
    sha256: 'e9404633bc02a5162c5c573b1e2490f5fb44648345d64a958b17e325729a5e42',
    innerPath: `node-v${NODE_VERSION}-darwin-arm64/bin/node`,
    outBinName: 'node',
    format: 'tar.gz'
  },
  'darwin-x64': {
    archive: `node-v${NODE_VERSION}-darwin-x64.tar.gz`,
    sha256: '6698587713ab565a94a360e091df9f6d91c8fadda6d00f0cf6526e9b40bed250',
    innerPath: `node-v${NODE_VERSION}-darwin-x64/bin/node`,
    outBinName: 'node',
    format: 'tar.gz'
  },
  'linux-x64': {
    archive: `node-v${NODE_VERSION}-linux-x64.tar.gz`,
    sha256: '9d942932535988091034dc94cc5f42b6dc8784d6366df3a36c4c9ccb3996f0c2',
    innerPath: `node-v${NODE_VERSION}-linux-x64/bin/node`,
    outBinName: 'node',
    format: 'tar.gz'
  },
  'linux-arm64': {
    archive: `node-v${NODE_VERSION}-linux-arm64.tar.gz`,
    sha256: '8cf30ff7250f9463b53c18f89c6c606dfda70378215b2c905d0a9a8b08bd45e0',
    innerPath: `node-v${NODE_VERSION}-linux-arm64/bin/node`,
    outBinName: 'node',
    format: 'tar.gz'
  },
  'win32-x64': {
    archive: `node-v${NODE_VERSION}-win-x64.zip`,
    sha256: '55b639295920b219bb2acbcfa00f90393a2789095b7323f79475c9f34795f217',
    innerPath: `node-v${NODE_VERSION}-win-x64/node.exe`,
    outBinName: 'node.exe',
    format: 'zip'
  },
  'win32-arm64': {
    archive: `node-v${NODE_VERSION}-win-arm64.zip`,
    sha256: '2d71f5f9b2fffa33baa108c07d74b0d24e0c3dd8f441d567772ae0e3dd4b1a22',
    innerPath: `node-v${NODE_VERSION}-win-arm64/node.exe`,
    outBinName: 'node.exe',
    format: 'zip'
  }
};

function parseArgs(argv) {
  let platform = process.platform;
  let arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  let skipNode = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--platform' && argv[i + 1]) {
      platform = argv[++i];
    } else if (arg.startsWith('--platform=')) {
      platform = arg.slice('--platform='.length);
    } else if (arg === '--arch' && argv[i + 1]) {
      arch = argv[++i];
    } else if (arg.startsWith('--arch=')) {
      arch = arg.slice('--arch='.length);
    } else if (arg === '--skip-node') {
      skipNode = true;
    }
  }
  if (platform === 'macos') platform = 'darwin';
  if (platform === 'windows' || platform === 'win') platform = 'win32';
  const targetKey = `${platform}-${arch}`;
  if (!NODE_TARGETS[targetKey]) {
    throw new Error(
      `Unsupported target "${targetKey}". Supported: ${Object.keys(NODE_TARGETS).join(', ')}`
    );
  }
  return { platform, arch, targetKey, skipNode };
}

function run(cmd, args, cwd = REPO_ROOT, extraEnv = {}) {
  execFileSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
    shell: process.platform === 'win32' && cmd === 'pnpm'
  });
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

async function ensureNodeBinary(targetKey) {
  const spec = NODE_TARGETS[targetKey];
  const cacheDir = path.join(REPO_ROOT, 'apps/desktop/.cache', `node-v${NODE_VERSION}-${targetKey}`);
  const cachedNodeBin = path.join(cacheDir, 'bin', spec.outBinName);

  if (fs.existsSync(cachedNodeBin)) {
    if (process.platform !== 'win32' && spec.outBinName === 'node') {
      fs.chmodSync(cachedNodeBin, 0o755);
    }
    console.log(`[stage-engine] Using cached Node v${NODE_VERSION} (${targetKey}): ${cachedNodeBin}`);
    return { nodeSrc: cachedNodeBin, outBinName: spec.outBinName };
  }

  const url = `https://nodejs.org/dist/v${NODE_VERSION}/${spec.archive}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-node-dl-'));
  const archivePath = path.join(tmpDir, spec.archive);

  try {
    console.log(`[stage-engine] Downloading ${url} ...`);
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Failed to download Node binary (${res.status} ${res.statusText})`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(archivePath, buf);

    const actualHash = sha256File(archivePath);
    if (actualHash !== spec.sha256) {
      throw new Error(
        `SHA-256 mismatch for ${spec.archive}!\n  expected: ${spec.sha256}\n  actual:   ${actualHash}`
      );
    }
    console.log(`[stage-engine] Verified SHA-256 (${actualHash.slice(0, 12)}...)`);

    fs.mkdirSync(path.join(cacheDir, 'bin'), { recursive: true });

    if (spec.format === 'tar.gz') {
      run('tar', ['-xzf', archivePath, '-C', tmpDir, spec.innerPath], tmpDir);
    } else if (spec.format === 'zip') {
      // Windows 10/11 bsdtar and macOS/Linux tar or unzip/PowerShell
      try {
        run('tar', ['-xf', archivePath, '-C', tmpDir, spec.innerPath], tmpDir);
      } catch {
        if (process.platform === 'win32') {
          run(
            'powershell',
            [
              '-NoProfile',
              '-Command',
              `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${tmpDir.replace(/'/g, "''")}' -Force`
            ],
            tmpDir
          );
        } else {
          run('unzip', ['-q', archivePath, spec.innerPath, '-d', tmpDir], tmpDir);
        }
      }
    }

    const extractedPath = path.join(tmpDir, ...spec.innerPath.split('/'));
    if (!fs.existsSync(extractedPath)) {
      throw new Error(`Expected extracted Node binary not found at ${extractedPath}`);
    }
    fs.copyFileSync(extractedPath, cachedNodeBin);
    if (process.platform !== 'win32' && spec.outBinName === 'node') {
      fs.chmodSync(cachedNodeBin, 0o755);
    }
    return { nodeSrc: cachedNodeBin, outBinName: spec.outBinName };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Flattens & dereferences pnpm's virtual store (.pnpm) into a clean, symlink-free
 * standard `node_modules/` tree so Node's ESM/CJS resolver finds all transitive and
 * platform-native optional packages (like `@ast-grep/napi-*`) and signing/bundling
 * never encounters broken or out-of-bundle symlinks.
 */
function dereferenceNodeModules(nmDir) {
  if (!fs.existsSync(nmDir)) return;
  const tmpOut = `${nmDir}.deref`;
  fs.rmSync(tmpOut, { recursive: true, force: true });
  fs.mkdirSync(tmpOut, { recursive: true });

  const copyPkg = (srcDir, destDir) => {
    if (fs.existsSync(destDir)) return;
    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    fs.cpSync(srcDir, destDir, {
      recursive: true,
      dereference: true,
      filter: (src) => {
        const base = path.basename(src);
        return base !== '.bin' && base !== '.modules.yaml';
      }
    });
  };

  // 1. Copy direct top-level packages first
  for (const entry of fs.readdirSync(nmDir, { withFileTypes: true })) {
    if (entry.name === '.pnpm' || entry.name === '.bin' || entry.name === '.modules.yaml') continue;
    const full = path.join(nmDir, entry.name);
    if (entry.name.startsWith('@')) {
      for (const scoped of fs.readdirSync(full, { withFileTypes: true })) {
        copyPkg(path.join(full, scoped.name), path.join(tmpOut, entry.name, scoped.name));
      }
    } else {
      copyPkg(full, path.join(tmpOut, entry.name));
    }
  }

  // 2. Hoist transitive & platform-specific optional dependencies from `.pnpm/*/node_modules/*`
  const pnpmDir = path.join(nmDir, '.pnpm');
  if (fs.existsSync(pnpmDir)) {
    for (const storeEntry of fs.readdirSync(pnpmDir, { withFileTypes: true })) {
      if (!storeEntry.isDirectory()) continue;
      const nestedNm = path.join(pnpmDir, storeEntry.name, 'node_modules');
      if (!fs.existsSync(nestedNm)) continue;
      for (const pkg of fs.readdirSync(nestedNm, { withFileTypes: true })) {
        if (pkg.name === '.bin') continue;
        const pkgPath = path.join(nestedNm, pkg.name);
        if (pkg.name.startsWith('@')) {
          if (!fs.statSync(pkgPath).isDirectory()) continue;
          for (const scoped of fs.readdirSync(pkgPath, { withFileTypes: true })) {
            copyPkg(path.join(pkgPath, scoped.name), path.join(tmpOut, pkg.name, scoped.name));
          }
        } else {
          copyPkg(pkgPath, path.join(tmpOut, pkg.name));
        }
      }
    }
  }

  fs.rmSync(nmDir, { recursive: true, force: true });
  fs.renameSync(tmpOut, nmDir);
}

/**
 * Removes unnecessary bloat (source maps, docs, non-matching native addons)
 * to keep signed macOS/Windows/Linux bundles compact and clean.
 */
function pruneStagedNodeModules(nmDir, targetPlatform, targetArch) {
  const dropNames = new Set(['.DS_Store', 'README.md', 'CHANGELOG.md', 'HISTORY.md']);
  const otherArch = targetArch === 'arm64' ? 'x64' : 'arm64';
  const foreignOsTokens = ['darwin', 'linux', 'win32', 'freebsd', 'android'].filter(
    (tok) => tok !== targetPlatform
  );

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const lower = entry.name.toLowerCase();
        const isForeignOs = foreignOsTokens.some((tok) => lower.includes(tok));
        const isWrongArch = lower.includes(targetPlatform) && lower.includes(otherArch);
        if (isForeignOs || isWrongArch) {
          fs.rmSync(full, { recursive: true, force: true });
          continue;
        }
        walk(full);
      } else {
        if (
          dropNames.has(entry.name) ||
          entry.name.endsWith('.map') ||
          entry.name.endsWith('.d.ts') ||
          entry.name.endsWith('.d.cts') ||
          entry.name.endsWith('.d.mts')
        ) {
          fs.rmSync(full, { force: true });
        }
      }
    }
  }

  walk(nmDir);
}

function ensureTargetNativeAstGrep(stageDir, targetPlatform, targetArch) {
  const astGrepScope = path.join(stageDir, 'node_modules', '@ast-grep');
  if (!fs.existsSync(astGrepScope)) return;
  const entries = fs.readdirSync(astGrepScope);
  const matching = entries.find(
    (name) => name.startsWith(`napi-${targetPlatform}-`) && name.includes(targetArch)
  );
  if (matching) {
    console.log(`[stage-engine] Verified native addon: @ast-grep/${matching}`);
    return;
  }
  console.log(
    `[stage-engine] Note: native @ast-grep/napi-${targetPlatform}-${targetArch}* not present on host; build on matching ${targetPlatform}-${targetArch} runner.`
  );
}

async function main() {
  const { platform, arch, targetKey, skipNode } = parseArgs(process.argv.slice(2));
  const stageDir = path.join(REPO_ROOT, 'apps/desktop/src-tauri/resources/engine');

  console.log(`[stage-engine] Staging self-contained PrismReview engine (${targetKey})...`);

  // 1. Ensure shared, engine, fixtures, and companion PWA are built
  run('pnpm', ['--filter', '@prism/shared', 'build']);
  run('pnpm', ['--filter', '@prism/engine', 'build']);
  run('pnpm', ['--filter', '@prism/fixtures', 'build']);
  run('pnpm', ['--filter', '@prism/companion', 'build']);

  // 2. Clean stage dir and deploy @prism/engine production dependencies
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(stageDir), { recursive: true });

  run('pnpm', ['--filter', '@prism/engine', 'deploy', '--prod', '--legacy', stageDir]);

  // 3. Copy compiled dist/ (deploy skips gitignored dist/)
  fs.cpSync(path.join(REPO_ROOT, 'packages/engine/dist'), path.join(stageDir, 'dist'), {
    recursive: true
  });

  for (const unwanted of ['src', 'tsconfig.json', 'vitest.config.ts']) {
    fs.rmSync(path.join(stageDir, unwanted), { recursive: true, force: true });
  }

  // 4. Dereference pnpm symlinks & ensure @prism/shared dist is present
  const nmDir = path.join(stageDir, 'node_modules');
  dereferenceNodeModules(nmDir);

  const sharedTarget = path.join(nmDir, '@prism', 'shared');
  fs.mkdirSync(sharedTarget, { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, 'packages/shared/package.json'),
    path.join(sharedTarget, 'package.json')
  );
  fs.cpSync(path.join(REPO_ROOT, 'packages/shared/dist'), path.join(sharedTarget, 'dist'), {
    recursive: true
  });

  pruneStagedNodeModules(nmDir, platform, arch);
  ensureTargetNativeAstGrep(stageDir, platform, arch);

  // 5. Bundle @prism/fixtures dist so "Mở PR mẫu" works 100% standalone
  const fixturesTarget = path.join(stageDir, 'fixtures-pkg');
  fs.mkdirSync(fixturesTarget, { recursive: true });
  fs.writeFileSync(
    path.join(fixturesTarget, 'package.json'),
    JSON.stringify(
      { name: '@prism/fixtures', version: '0.1.0', type: 'module', main: './dist/index.js' },
      null,
      2
    )
  );
  fs.cpSync(
    path.join(REPO_ROOT, 'packages/fixtures/dist'),
    path.join(fixturesTarget, 'dist'),
    { recursive: true }
  );

  // 5b. Bundle @prism/companion PWA dist so Remote Companion works offline from packaged Desktop apps
  const companionDistSrc = path.join(REPO_ROOT, 'apps/companion/dist');
  if (fs.existsSync(path.join(companionDistSrc, 'index.html'))) {
    const companionTarget = path.join(stageDir, 'companion-dist');
    fs.cpSync(companionDistSrc, companionTarget, { recursive: true });
    console.log(`[stage-engine] Bundled Companion PWA assets into ${companionTarget}`);
  }

  // 6. Bundle official Node 22 LTS runtime binary
  let bundledNodeVersion = null;
  let bundledNodeBin = null;
  if (!skipNode) {
    const { nodeSrc, outBinName } = await ensureNodeBinary(targetKey);
    const binDir = path.join(stageDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const nodeDst = path.join(binDir, outBinName);
    fs.copyFileSync(nodeSrc, nodeDst);
    if (process.platform !== 'win32' && outBinName === 'node') {
      fs.chmodSync(nodeDst, 0o755);
    }
    bundledNodeVersion = NODE_VERSION;
    bundledNodeBin = `bin/${outBinName}`;
  }

  // 7. Write bundle manifest for diagnostics & verification
  const enginePkg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'packages/engine/package.json'), 'utf8')
  );
  fs.writeFileSync(
    path.join(stageDir, 'bundle-manifest.json'),
    JSON.stringify(
      {
        version: enginePkg.version,
        platform,
        arch,
        nodeVersion: bundledNodeVersion,
        nodeBin: bundledNodeBin,
        stagedAt: new Date().toISOString()
      },
      null,
      2
    )
  );

  console.log(`[stage-engine] Done! Staged at: ${stageDir}`);
}

main().catch((err) => {
  console.error('[stage-engine] Fatal error:', err);
  process.exit(1);
});
