/**
 * The WASM build of the secure core (`ws_wasm`), made by wasm-bindgen.
 *
 * - `fromWasmBindings(mod)` adapts an already-imported wasm-bindgen module (the web app
 *   imports the `--target web` build itself, lazily, so the ~370 KB file is fetched only
 *   when an encrypted teamspace is opened).
 * - `loadWasmNode(dir)` loads the `--target nodejs` build with `require`, for the server
 *   (pure WASM: one build for every CPU the server image runs on).
 *
 * WASM objects hold secrets in WASM memory; call `.free()` on them when done where you can,
 * as finalizers are not guaranteed to run.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { SecureCore } from './types';
import { fromWasmBindings } from './wasm-bindings';

export { fromWasmBindings };

/** Where `build:native` puts the Node-targeted WASM build. */
export function defaultWasmNodeDir(): string | null {
  try {
    return join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'wasm-node');
  } catch {
    return null;
  }
}

/** The Node-targeted WASM build from `dir`, or null if it isn't there. */
export function loadWasmNode(dir: string | null = defaultWasmNodeDir()): SecureCore | null {
  if (!dir) return null;
  const glue = join(dir, 'ws_wasm.js');
  if (!existsSync(glue)) return null;
  return fromWasmBindings(createRequire(import.meta.url)(glue));
}
