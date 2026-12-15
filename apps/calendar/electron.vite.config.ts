import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';
import type { Plugin } from 'vite';

/**
 * Strict CSP for production builds (the dev server needs inline scripts for HMR). The
 * renderer makes no network requests: everything goes through the main process.
 */
const csp = (): Plugin => ({
  name: 'calendar-csp',
  apply: 'build',
  transformIndexHtml: () => [
    {
      tag: 'meta',
      attrs: {
        'http-equiv': 'Content-Security-Policy',
        content: [
          "default-src 'self'",
          "script-src 'self'",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data:",
          "font-src 'self' data:",
          "connect-src 'self'",
          "object-src 'none'",
          "base-uri 'none'",
          "form-action 'none'",
        ].join('; '),
      },
      injectTo: 'head-prepend',
    },
  ],
});

/**
 * The app's own Google OAuth client (docs/google-oauth.md), from the build's environment (the
 * GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET secrets in CI). Empty without them: people then use
 * their own client.
 */
const googleClient = {
  __GOOGLE_CLIENT_ID__: JSON.stringify(process.env.GOOGLE_CLIENT_ID ?? ''),
  __GOOGLE_CLIENT_SECRET__: JSON.stringify(process.env.GOOGLE_CLIENT_SECRET ?? ''),
};

export default defineConfig({
  main: {
    define: {
      ...googleClient,
      // The key updates must be signed with (scripts/update-sign.mjs); without it, no updates.
      __UPDATE_PUBLIC_KEY__: JSON.stringify(process.env.UPDATE_PUBLIC_KEY ?? ''),
    },
    build: {
      rollupOptions: {
        // The local hub's process runs out/main/hub.js (see src/main/hub.ts).
        input: { index: 'src/main/index.ts', hub: 'src/main/hub-entry.ts' },
        external: [
          'node:sqlite',
          // The hub's API brings the editor's schema (when asked for page content), never its
          // Mermaid preview: keep that out.
          'mermaid',
          // ws's optional native helpers: left as real (failing) requires, so ws falls back to
          // its JavaScript versions. Bundled, they'd become empty objects and break it.
          'bufferutil',
          'utf-8-validate',
        ],
      },
    },
  },
  preload: {
    build: {
      // Sandboxed preloads must be a single CommonJS file.
      rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } },
    },
  },
  renderer: {
    plugins: [react(), tailwindcss(), csp()],
    // electron-vite doesn't minify by default.
    build: { minify: true },
  },
});
