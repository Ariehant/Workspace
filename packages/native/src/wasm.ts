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

import type { SecureCore, UpdateHeader } from './types';

/** The binding's `Header` (a wasm-bindgen object: read, then freed). */
interface WasmHeader extends UpdateHeader {
  readonly update: Uint8Array | undefined;
  free?(): void;
}

interface WasmBindings extends Omit<
  SecureCore,
  'kind' | 'unbundle' | 'openUpdate' | 'verifyUpdate'
> {
  bundleCount(sealed: Uint8Array): number;
  bundleItem(sealed: Uint8Array, index: number): Uint8Array;
  openUpdate(...args: Parameters<SecureCore['openUpdate']>): WasmHeader;
  verifyUpdate(...args: Parameters<SecureCore['verifyUpdate']>): WasmHeader;
}

function readHeader(h: WasmHeader): UpdateHeader & { update: Uint8Array | undefined } {
  try {
    return { scope: h.scope, epoch: h.epoch, author: h.author, update: h.update };
  } finally {
    h.free?.();
  }
}

/** Adapts a wasm-bindgen module to `SecureCore`. */
export function fromWasmBindings(mod: unknown): SecureCore {
  const m = mod as WasmBindings;
  return Object.freeze({
    ...m,
    kind: 'wasm' as const,
    // The binding returns one flat `Header` (with the update): shaped as the addon's.
    openUpdate(...args: Parameters<SecureCore['openUpdate']>) {
      const { update, ...header } = readHeader(m.openUpdate(...args));
      return { header, update: update! };
    },
    verifyUpdate(...args: Parameters<SecureCore['verifyUpdate']>) {
      const { scope, epoch, author } = readHeader(m.verifyUpdate(...args));
      return { scope, epoch, author };
    },
    unbundle(sealed: Uint8Array): Uint8Array[] {
      const n = m.bundleCount(sealed);
      const out: Uint8Array[] = [];
      for (let i = 0; i < n; i++) out.push(m.bundleItem(sealed, i));
      return out;
    },
  });
}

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
