import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { computeAutoVersion } from './scripts/version.mjs';

const rootDir = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root: 'web',
  define: {
    __APP_VERSION__: JSON.stringify(computeAutoVersion(rootDir)),
  },
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8787',
      '/v1': 'http://127.0.0.1:8787',
    },
  },
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
  },
});
