import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const host = process.env.TAURI_DEV_HOST || '127.0.0.1';

function readCompanionVersion(): string {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')
    ) as { version?: string };
    return pkg.version?.trim() || '0.1.10';
  } catch {
    return '0.1.10';
  }
}

/**
 * Stamps `dist/sw.js` with a content-addressed cache key per build so Safari / Chrome PWAs
 * automatically evict stale precached chunks after upgrades.
 */
function stampServiceWorkerVersion(): Plugin {
  return {
    name: 'prism-companion-sw-version',
    apply: 'build',
    closeBundle() {
      const distDir = path.resolve(__dirname, 'dist');
      const swPath = path.join(distDir, 'sw.js');
      if (!fs.existsSync(swPath)) return;

      const version = readCompanionVersion();
      const indexHtmlPath = path.join(distDir, 'index.html');
      const indexSeed = fs.existsSync(indexHtmlPath)
        ? fs.readFileSync(indexHtmlPath, 'utf8')
        : '';
      const shortHash = crypto
        .createHash('sha256')
        .update(`${version}:${indexSeed}`)
        .digest('hex')
        .slice(0, 8);
      const cacheName = `prism-companion-v${version}-${shortHash}`;

      const rawSw = fs.readFileSync(swPath, 'utf8');
      if (rawSw.includes('__SW_CACHE_NAME__')) {
        fs.writeFileSync(swPath, rawSw.replaceAll('__SW_CACHE_NAME__', cacheName), 'utf8');
      }
    }
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), stampServiceWorkerVersion()],
  clearScreen: false,
  server: {
    port: 1421,
    strictPort: true,
    host
  },
  preview: {
    port: 1421,
    strictPort: true
  },
  resolve: {
    alias: {
      '@prism/shared': path.resolve(__dirname, '../../packages/shared/src/index.ts')
    }
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    outDir: 'dist',
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normId = id.replace(/\\/g, '/');
          if (!normId.includes('/node_modules/')) return undefined;
          if (
            normId.includes('/node_modules/react/') ||
            normId.includes('/node_modules/react-dom/') ||
            normId.includes('/node_modules/scheduler/')
          ) {
            return 'vendor-react';
          }
          if (
            normId.includes('/node_modules/motion/') ||
            normId.includes('/node_modules/motion-dom/') ||
            normId.includes('/node_modules/motion-utils/') ||
            normId.includes('/node_modules/framer-motion/')
          ) {
            return 'vendor-motion';
          }
          if (normId.includes('/node_modules/lucide-react/')) {
            return 'vendor-lucide';
          }
          if (normId.includes('/node_modules/jsqr/')) {
            return 'vendor-jsqr';
          }
          return undefined;
        }
      }
    }
  }
});
