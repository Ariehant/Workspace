// Bundle the server (and the workspace packages it uses) into one file for production,
// so the Docker image needs only Node and dist/.
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

/**
 * The editor (its schema, for the API's page content) loads more code-highlighting
 * grammars with Vite's `import.meta.glob`; the server never highlights, so it gets none.
 */
const noViteGlob = {
  name: 'no-vite-glob',
  setup(b) {
    b.onLoad({ filter: /editor[\\/]src[\\/]nodes[\\/]languages\.ts$/ }, async (args) => {
      const source = await readFile(args.path, 'utf8');
      return {
        contents: source.replace(/import\.meta\.glob<[^>]+>\([\s\S]*?\n\);/, '({});'),
        loader: 'ts',
      };
    });
  },
};

const { version } = JSON.parse(await readFile('package.json', 'utf8'));

/**
 * The maintainers' installed-app OAuth clients (docs/oauth-apps.md), from the release's
 * secrets when the image is built; none otherwise (people bring their own, or set
 * BUILTIN_OAUTH_* at run time).
 */
const builtinOauth = {};
for (const provider of ['google', 'microsoft', 'github']) {
  const upper = provider.toUpperCase();
  const clientId = process.env[`BUILTIN_OAUTH_${upper}_CLIENT_ID`]?.trim();
  const clientSecret = process.env[`BUILTIN_OAUTH_${upper}_CLIENT_SECRET`]?.trim() || null;
  if (clientId) builtinOauth[provider] = { clientId, clientSecret };
}

await build({
  entryPoints: ['src/main.ts', 'src/admin.ts'],
  define: {
    __WORKSPACE_VERSION__: JSON.stringify(version),
    __BUILTIN_OAUTH__: JSON.stringify(builtinOauth),
  },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  // pg's optional native binding isn't used, nor ssh2's optional native helpers.
  external: ['pg-native', 'cpu-features', '*.node'],
  // Bundled CommonJS dependencies still call require(), and some use __dirname (ssh2).
  banner: {
    js: [
      "import { createRequire as __createRequire } from 'node:module';",
      "import { fileURLToPath as __fileURLToPath } from 'node:url';",
      "import { dirname as __pathDirname } from 'node:path';",
      'const require = __createRequire(import.meta.url);',
      'const __filename = __fileURLToPath(import.meta.url);',
      'const __dirname = __pathDirname(__filename);',
    ].join(' '),
  },
  plugins: [noViteGlob],
  logLevel: 'warning',
});
