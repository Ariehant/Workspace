import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';
import type { Plugin } from 'vite';

/** Strict CSP for production builds (the dev server needs inline scripts for HMR). */
const csp = (): Plugin => ({
  name: 'workspace-csp',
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
          "img-src 'self' data: blob: https: http: ws-file:",
          "media-src 'self' blob: https: ws-file:",
          // PDFs (ws-file:), and embeds: any https page, each in a frame as narrow as its kind
          // allows (embedFrame in the editor's embeds.ts).
          'frame-src ws-file: https:',
          "font-src 'self' data:",
          "connect-src 'self' ws-file:",
          "object-src 'none'",
          "base-uri 'none'",
          // Forms never submit anywhere (the app's own handle submit in script).
          "form-action 'none'",
        ].join('; '),
      },
      injectTo: 'head-prepend',
    },
  ],
});

export default defineConfig({
  main: {
    define: {
      // The key updates must be signed with (scripts/update-sign.mjs); without it, no updates.
      __UPDATE_PUBLIC_KEY__: JSON.stringify(process.env.UPDATE_PUBLIC_KEY ?? ''),
    },
    build: {
      rollupOptions: {
        // The local hub's process runs out/main/hub.js (see src/main/sync/hub.ts).
        // …and AI apps on this computer start out/main/mcp.js (src/main/mcp-entry.ts).
        input: {
          index: 'src/main/index.ts',
          hub: 'src/main/hub-entry.ts',
          mcp: 'src/main/mcp-entry.ts',
        },
        external: [
          'node:sqlite',
          // The import worker uses the editor's schema, never its Mermaid preview: keep that out.
          'mermaid',
          // ws's optional native helpers: left as real (failing) requires, so ws falls back
          // to its JavaScript versions. Bundled, they'd become empty objects and break it.
          'bufferutil',
          'utf-8-validate',
          // ssh2's optional native helpers (CPU features, its crypto binding): the same, so
          // it uses its JavaScript ciphers (no node_modules are shipped).
          'cpu-features',
          /\.node$/,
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
    build: { minify: !process.env.WORKSPACE_NO_MINIFY },
  },
});
