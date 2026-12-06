#!/usr/bin/env node
/**
 * Stages a completely self-contained PrismReview Engine + Node 22 LTS runtime
 * into `apps/desktop/src-tauri/resources/engine` so PrismReview.app runs cleanly
 * on fresh macOS machines with zero global Node / workspace dependencies.
 *
 * Usage:
 *   node scripts/stage-engine-bundle.mjs [--arch arm64|x64] [--skip-node]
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
const NODE_SHA256 = {
  arm64: 'e9404633bc02a5162c5c573b1e2490f5fb44648345d64a958b17e325729a5e42',
  x64: '6698587713ab565a94a360e091df9f6d91c8fadda6d00f0cf6526e9b40bed250'
};

function parseArgs(argv) {
  let arch = process.arch === 'x64' ? 'x64' : 'arm64';
  let skipNode = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--arch' && argv[i + 1]) {
      arch = argv[++i];
    } else if (arg.startsWith('--arch=')) {
      arch = arg.slice('--arch='.length);
    } else if (arg === '--skip-node') {
      skipNode = true;
    }
  }
  if (arch !== 'arm64' && arch !== 'x64') {
    throw new Error(`Unsupported macOS arch "${arch}". Expected "arm64" or "x64".`);
  }
  return { arch, skipNode };
}

function run(cmd, args, cwd = REPO_ROOT, extraEnv = {}) {
  execFileSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv }
  });
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

async function ensureNodeBinary(arch) {
  const cacheDir = path.join(REPO_ROOT, 'apps/desktop/.cache', `node-v${NODE_VERSION}-darwin-${arch}`);
  const cachedNodeBin = path.join(cacheDir, 'bin', 'node');

  if (fs.existsSync(cachedNodeBin)) {
    fs.chmodSync(cachedNodeBin, 0o755);
    console.log(`[stage-engine] Using cached Node v${NODE_VERSION} (${arch}): ${cachedNodeBin}`);
    return cachedNodeBin;
  }

  const tarballName = `node-v${NODE_VERSION}-darwin-${arch}.tar.gz`;
  const url = `https://nodejs.org/dist/v${NODE_VERSION}/${tarballName}`;
  const expectedHash = NODE_SHA256[arch];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-node-dl-'));
  const tarballPath = path.join(tmpDir, tarballName);

  try {
    console.log(`[stage-engine] Downloading ${url} ...`);
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Failed to download Node binary (${res.status} ${res.statusText})`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(tarballPath, buf);

    const actualHash = sha256File(tarballPath);
    if (actualHash !== expectedHash) {
      throw new Error(
        `SHA-256 mismatch for ${tarballName}!\n  expected: ${expectedHash}\n  actual:   ${actualHash}`
      );
    }
    console.log(`[stage-engine] Verified SHA-256 (${actualHash.slice(0, 12)}...)`);

    fs.mkdirSync(path.join(cacheDir, 'bin'), { recursive: true });
    const innerNodePath = `node-v${NODE_VERSION}-darwin-${arch}/bin/node`;
    run('tar', ['-xzf', tarballPath, '-C', tmpDir, innerNodePath], tmpDir);
    fs.copyFileSync(path.join(tmpDir, innerNodePath), cachedNodeBin);
    fs.chmodSync(cachedNodeBin, 0o755);
    return cachedNodeBin;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Flattens & dereferences pnpm's virtual store (.pnpm) into a clean, symlink-free
 * standard `node_modules/` tree so Node's ESM/CJS resolver finds all transitive and
 * platform-native optional packages (like `@ast-grep/napi-darwin-*`) and macOS
 * codesign/notarization never encounters broken or out-of-bundle symlinks.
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

  // 1. Copy direct top-level packages first (so direct deps always take precedence)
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
 * to keep the signed macOS bundle compact and Apple Notarization clean.
 */
function pruneStagedNodeModules(nmDir, targetArch) {
  const dropNames = new Set(['.DS_Store', 'README.md', 'CHANGELOG.md', 'HISTORY.md']);
  const otherArch = targetArch === 'arm64' ? 'x64' : 'arm64';

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // Drop foreign OS or wrong-arch native N-API prebuilt packages
        if (
          entry.name.includes('linux') ||
          entry.name.includes('win32') ||
          entry.name.includes('freebsd') ||
          entry.name.includes('android') ||
          (entry.name.includes('darwin') && entry.name.includes(otherArch))
        ) {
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

function ensureTargetNativeAstGrep(stageDir, targetArch) {
  const expectedDir = path.join(stageDir, 'node_modules', '@ast-grep', `napi-darwin-${targetArch}`);
  if (fs.existsSync(expectedDir)) {
    return;
  }
  // Check if host pnpm store already has the target arch optional dep; otherwise note for native runner
  const astGrepPkgJsonPath = path.join(stageDir, 'node_modules', '@ast-grep', 'napi', 'package.json');
  if (!fs.existsSync(astGrepPkgJsonPath)) return;
  const astGrepPkg = JSON.parse(fs.readFileSync(astGrepPkgJsonPath, 'utf8'));
  const ver = astGrepPkg.optionalDependencies?.[`@ast-grep/napi-darwin-${targetArch}`];
  if (!ver) return;

  console.log(
    `[stage-engine] Note: @ast-grep/napi-darwin-${targetArch}@${ver} not present on host; ensure CI builds on matching macOS ${targetArch} runner.`
  );
}

async function main() {
  const { arch, skipNode } = parseArgs(process.argv.slice(2));
  const stageDir = path.join(REPO_ROOT, 'apps/desktop/src-tauri/resources/engine');

  console.log(`[stage-engine] Staging self-contained PrismReview engine (darwin-${arch})...`);

  // 1. Ensure shared, engine, and fixtures are built
  run('pnpm', ['--filter', '@prism/shared', 'build']);
  run('pnpm', ['--filter', '@prism/engine', 'build']);
  run('pnpm', ['--filter', '@prism/fixtures', 'build']);

  // 2. Clean stage dir and deploy @prism/engine production dependencies
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(stageDir), { recursive: true });

  run('pnpm', ['--filter', '@prism/engine', 'deploy', '--prod', '--legacy', stageDir]);

  // 3. Copy compiled dist/ (deploy skips gitignored dist/ unless included in package files)
  fs.cpSync(path.join(REPO_ROOT, 'packages/engine/dist'), path.join(stageDir, 'dist'), {
    recursive: true
  });

  // Remove src/ and test artifacts if copied by deploy
  for (const unwanted of ['src', 'tsconfig.json', 'vitest.config.ts']) {
    fs.rmSync(path.join(stageDir, unwanted), { recursive: true, force: true });
  }

  // 4. Dereference workspace/pnpm symlinks & ensure @prism/shared dist is present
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

  pruneStagedNodeModules(nmDir, arch);
  ensureTargetNativeAstGrep(stageDir, arch);

  // 5. Bundle @prism/fixtures dist so "Mở PR mẫu" works 100% standalone on fresh Macs
  const fixturesTarget = path.join(stageDir, 'fixtures-pkg');
  fs.mkdirSync(fixturesTarget, { recursive: true });
  fs.writeFileSync(
    path.join(fixturesTarget, 'package.json'),
    JSON.stringify({ name: '@prism/fixtures', version: '0.1.0', type: 'module', main: './dist/index.js' }, null, 2)
  );
  fs.cpSync(
    path.join(REPO_ROOT, 'packages/fixtures/dist'),
    path.join(fixturesTarget, 'dist'),
    { recursive: true }
  );

  // 6. Bundle official Node 22 LTS runtime binary
  let bundledNodeVersion = null;
  if (!skipNode) {
    const nodeSrc = await ensureNodeBinary(arch);
    const binDir = path.join(stageDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const nodeDst = path.join(binDir, 'node');
    fs.copyFileSync(nodeSrc, nodeDst);
    fs.chmodSync(nodeDst, 0o755);
    bundledNodeVersion = NODE_VERSION;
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
        arch,
        nodeVersion: bundledNodeVersion,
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
