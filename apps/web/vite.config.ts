import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

/**
 * Strict CSP for builds (the dev server needs inline scripts for HMR). The server adds what a
 * <meta> policy can't hold (frame-ancestors) in a header of its own (apps/server/src/web.ts).
 */
const csp = (app: boolean): Plugin => ({
  name: 'workspace-csp',
  apply: 'build',
  transformIndexHtml: () => [
    {
      tag: 'meta',
      attrs: {
        'http-equiv': 'Content-Security-Policy',
        content: [
          "default-src 'self'",
          // WASM: the secure core of encrypted teamspaces (compiled, never eval'd script).
          "script-src 'self' 'wasm-unsafe-eval'",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: blob: https: http:",
          "media-src 'self' blob: https:",
          // PDFs (attachments, same origin), and embeds: any https page, each in a frame as
          // narrow as its kind allows (embedFrame in the editor's embeds.ts).
          "frame-src 'self' https:",
          "font-src 'self' data:",
          // The API and the sync socket, on this origin ('self' covers ws/wss in CSP3). The
          // phone apps load these files themselves and talk to whichever server the person
          // connects to, so any address (the apps' own network rules still apply).
          app ? "connect-src 'self' https: wss: http: ws:" : "connect-src 'self'",
          "object-src 'none'",
          "base-uri 'none'",
          "form-action 'self'",
        ].join('; '),
      },
      injectTo: 'head-prepend',
    },
    // Wherever the page is served from (the server sends the same header): other sites' images
    // and links get no referrer, so they don't learn this server's address.
    { tag: 'meta', attrs: { name: 'referrer', content: 'no-referrer' }, injectTo: 'head-prepend' },
  ],
});

const { version } = JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8')) as {
  version: string;
};

// `vite build --mode app`: the phone apps' copy (apps/mobile wraps dist-app).
export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss(), csp(mode === 'app')],
  define: { __WORKSPACE_VERSION__: JSON.stringify(version) },
  build: { outDir: mode === 'app' ? 'dist-app' : 'dist', emptyOutDir: true },
  server: {
    // `pnpm dev` against a local server: VITE_SERVER=http://127.0.0.1:3000 pnpm dev
    proxy: process.env.VITE_SERVER
      ? { '/api': { target: process.env.VITE_SERVER, ws: true, changeOrigin: false } }
      : undefined,
  },
}));
