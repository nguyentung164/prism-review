import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const host = process.env.TAURI_DEV_HOST || '127.0.0.1';

export default defineConfig({
  plugins: [react(), tailwindcss()],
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
    outDir: 'dist'
  }
});
