/**
 * Adapts a wasm-bindgen build of the secure core (`ws_wasm`) to `SecureCore`. No Node
 * imports: the web app uses it with the `--target web` build it imports itself.
 */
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
