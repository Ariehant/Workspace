#!/usr/bin/env node
/**
 * Builds the secure core for the app from ../../native:
 *
 * - the napi addon → dist/ws_node.node (desktop main process, hub, tests);
 * - the WASM build → dist/wasm-node (server) and dist/wasm-web (browser), with wasm-bindgen.
 *
 * Usage: node scripts/build-native.mjs [--addon] [--wasm] [--debug] [--universal]
 *   (neither flag: both). Packaging jobs pass --addon only. On a Mac, --universal builds the
 *   addon for Apple Silicon and Intel and joins them with lipo, for the universal app (needs
 *   `rustup target add aarch64-apple-darwin x86_64-apple-darwin`).
 *
 * Without cargo (or wasm-bindgen for --wasm) it warns and exits 0, so contributors without
 * Rust can still build and run the app; with WORKSPACE_NATIVE=required (CI, releases) a
 * missing tool or a failed build is an error.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, '..');
const native = resolve(pkg, '../../native');
const dist = join(pkg, 'dist');
const args = new Set(process.argv.slice(2));
const both = !args.has('--addon') && !args.has('--wasm');
const wantAddon = both || args.has('--addon');
const wantWasm = both || args.has('--wasm');
const profile = args.has('--debug') ? 'debug' : 'release';
const required = process.env.WORKSPACE_NATIVE === 'required';
/** wasm-bindgen's CLI must match the crate's pinned wasm-bindgen exactly. */
const WASM_BINDGEN = '0.2.130';

function skip(reason) {
  if (required) {
    console.error(`build-native: ${reason} (WORKSPACE_NATIVE=required)`);
    process.exit(1);
  }
  console.warn(`build-native: skipped, ${reason}. The app runs without the secure core.`);
}

function run(cmd, cmdArgs, opts = {}) {
  console.log(`build-native: ${cmd} ${cmdArgs.join(' ')}`);
  const r = spawnSync(cmd, cmdArgs, { stdio: 'inherit', cwd: native, ...opts });
  if (r.error || r.status !== 0) {
    console.error(`build-native: ${cmd} failed`);
    process.exit(r.status || 1);
  }
}

function has(cmd, versionArgs = ['--version']) {
  const r = spawnSync(cmd, versionArgs, { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

const cargoFlags = ['--locked', ...(profile === 'release' ? ['--release'] : [])];

if (!has('cargo')) {
  skip('cargo was not found (install Rust from https://rustup.rs)');
  process.exit(0);
}
mkdirSync(dist, { recursive: true });

if (wantAddon && args.has('--universal')) {
  if (process.platform !== 'darwin') {
    console.error('build-native: --universal is for macOS');
    process.exit(1);
  }
  const libs = ['aarch64-apple-darwin', 'x86_64-apple-darwin'].map(target => {
    run('cargo', ['build', '-p', 'ws-node', '--target', target, ...cargoFlags]);
    return join(native, 'target', target, profile, 'libws_node.dylib');
  });
  const out = join(dist, 'ws_node.node');
  run('lipo', ['-create', '-output', out, ...libs]);
  console.log(`build-native: ${out} (arm64 and x86_64)`);
} else if (wantAddon) {
  run('cargo', ['build', '-p', 'ws-node', ...cargoFlags]);
  const lib =
    process.platform === 'win32'
      ? 'ws_node.dll'
      : process.platform === 'darwin'
        ? 'libws_node.dylib'
        : 'libws_node.so';
  copyFileSync(join(native, 'target', profile, lib), join(dist, 'ws_node.node'));
  console.log(`build-native: ${join(dist, 'ws_node.node')}`);
}

if (wantWasm) {
  const version = has('wasm-bindgen');
  if (!version || !version.includes(WASM_BINDGEN)) {
    skip(
      `wasm-bindgen ${WASM_BINDGEN} was not found (cargo install wasm-bindgen-cli --version ${WASM_BINDGEN} --locked)`,
    );
  } else {
    run('cargo', ['build', '-p', 'ws-wasm', '--target', 'wasm32-unknown-unknown', ...cargoFlags]);
    const wasm = join(native, 'target', 'wasm32-unknown-unknown', profile, 'ws_wasm.wasm');
    for (const [target, dir] of [
      ['nodejs', 'wasm-node'],
      ['web', 'wasm-web'],
    ]) {
      const out = join(dist, dir);
      rmSync(out, { recursive: true, force: true });
      run('wasm-bindgen', ['--target', target, '--out-dir', out, wasm]);
      // The repo's package.json says "type": "module"; the nodejs glue is CommonJS.
      if (target === 'nodejs') writeFileSync(join(out, 'package.json'), '{"type":"commonjs"}\n');
    }
    console.log(`build-native: ${join(dist, 'wasm-node')}, ${join(dist, 'wasm-web')}`);
  }
}
