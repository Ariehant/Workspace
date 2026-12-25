// The built-in server, for the Windows and macOS packages (src/main/builtin-server.ts): the
// server's build and the web app it serves, into build/server/, which electron-builder puts in
// the app's resources (electron-builder.yml). On Windows, also the Visual C++ runtime the
// PostgreSQL it downloads is built against (app-local, as Microsoft allows for these files).
//
//   node scripts/bundle-server.mjs            build the server and the web app, then copy them
//   node scripts/bundle-server.mjs --no-build copy what's built already
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const server = join(desktop, '..', 'server');
const web = join(desktop, '..', 'web');
const out = join(desktop, 'build', 'server');

const run = (args, cwd) => {
  const done = spawnSync('pnpm', args, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (done.status !== 0) throw new Error(`pnpm ${args.join(' ')} failed`);
};

if (!process.argv.includes('--no-build')) {
  run(['--filter', '@workspace/server', 'build'], desktop);
  run(['--filter', '@workspace/web', 'build'], desktop);
}
for (const file of [join(server, 'dist', 'main.js'), join(web, 'dist', 'index.html')]) {
  if (!existsSync(file)) throw new Error(`${file} is missing: build the server and the web app`);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
// The server's bundle is an ES module (and its admin commands, for help with a stuck account).
for (const name of ['main.js', 'admin.js'])
  copyFileSync(join(server, 'dist', name), join(out, name));
writeFileSync(join(out, 'package.json'), '{ "type": "module" }\n');
cpSync(join(web, 'dist'), join(out, 'web'), { recursive: true });

if (process.platform === 'win32') {
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  mkdirSync(join(out, 'vc'), { recursive: true });
  for (const name of ['vcruntime140.dll', 'msvcp140.dll', 'vcruntime140_1.dll']) {
    if (!existsSync(join(system, name))) throw new Error(`${name} isn't in ${system}`);
    copyFileSync(join(system, name), join(out, 'vc', name));
  }
}
console.log(`The built-in server is in ${out}`);
