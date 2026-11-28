import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// `npm run dev:web` proxies to a daemon on 7420 (start one with `flocode serve`).
const daemon = process.env.FLOCODE_DAEMON ?? 'http://127.0.0.1:7420';

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 4000 },
  server: {
    proxy: {
      '/rpc': { target: daemon.replace(/^http/, 'ws'), ws: true },
      '/api': daemon,
      '/mcp': daemon,
      '/otlp': daemon,
    },
  },
});
