/**
 * Builds the extension into `dist/extension` (load it unpacked, or as a temporary add-on) and
 * `dist/workspace-clipper-<version>.zip` (the same files, for Chrome and Firefox alike).
 *
 * `CLIPPER_OUT=<dir>` builds elsewhere; `CLIPPER_TEST=1` also lets it read pages on
 * 127.0.0.1 and localhost without a click on its button (the end-to-end test opens the popup
 * itself, so the button's one-time access never comes).
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { zipSync } from 'fflate';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
const out = process.env.CLIPPER_OUT ?? join(here, 'dist');
const forTests = process.env.CLIPPER_TEST === '1';
const extension = join(out, 'extension');

rmSync(out, { recursive: true, force: true });
mkdirSync(join(extension, 'icons'), { recursive: true });

await build({
  entryPoints: [join(here, 'src/popup.ts')],
  bundle: true,
  format: 'iife',
  target: ['chrome110', 'firefox115'],
  minify: true,
  legalComments: 'none',
  outfile: join(extension, 'popup.js'),
  logLevel: 'warning',
});

for (const file of ['popup.html', 'popup.css']) {
  writeFileSync(join(extension, file), readFileSync(join(here, 'src', file)));
}
const ICON_SIZES = [16, 32, 48, 128];
for (const size of ICON_SIZES) {
  const name = `icons/icon-${size}.png`;
  writeFileSync(join(extension, name), readFileSync(join(here, 'src', name)));
}
const icons = Object.fromEntries(ICON_SIZES.map((s) => [String(s), `icons/icon-${s}.png`]));

const manifest = {
  manifest_version: 3,
  name: 'Workspace Clipper',
  description: 'Save articles and selections into your Workspace databases.',
  // Browsers take numbers only; the release's own name (1.0.0-rc.1) is shown beside it.
  version: pkg.version.replace(/-.*$/, ''),
  version_name: pkg.version,
  icons,
  action: {
    default_title: 'Save to Workspace',
    default_popup: 'popup.html',
    default_icon: { 16: icons[16], 32: icons[32] },
  },
  commands: {
    _execute_action: {
      suggested_key: { default: 'Alt+Shift+S' },
      description: 'Save this page to Workspace',
    },
  },
  // activeTab: the page you click the button on, only then; nothing runs in pages otherwise.
  permissions: ['activeTab', 'scripting', 'storage', 'identity'],
  ...(forTests && { host_permissions: ['http://127.0.0.1/*', 'http://localhost/*'] }),
  browser_specific_settings: {
    gecko: { id: 'clipper@workspace.app', strict_min_version: '115.0' },
  },
};
writeFileSync(join(extension, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

const files = {};
const walk = (dir) => {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else files[relative(extension, path).split('\\').join('/')] = readFileSync(path);
  }
};
walk(extension);
const zip = join(out, `workspace-clipper-${pkg.version}.zip`);
writeFileSync(zip, zipSync(files, { level: 9, mtime: new Date('2026-01-01T00:00:00Z') }));
const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
console.log(
  `clipper: ${Object.keys(files).length} files, popup.js ${kb(statSync(join(extension, 'popup.js')).size)}, zip ${kb(statSync(zip).size)}`,
);
