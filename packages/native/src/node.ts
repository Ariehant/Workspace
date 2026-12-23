/**
 * Loads the napi addon (`ws_node.node`) in Node or Electron, only when first asked: nothing is
 * loaded (or mapped into memory) until something needs the secure core.
 *
 * Where it looks, in order:
 * 1. `WORKSPACE_NATIVE_ADDON` (a path), for development and tests;
 * 2. `<resources>/native/ws_node.node` in a packaged Electron app (electron-builder
 *    `extraResources`);
 * 3. `packages/native/dist/ws_node.node`, where `pnpm --filter @workspace/native build:native`
 *    puts it.
 *
 * Without it the app still runs; `loadAddon()` returns null and `addonError()` says why.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { NodeSecureCore } from './types';

export const ADDON_FILE = 'ws_node.node';

/** The paths tried, in order (only existing files are loaded). */
export function addonCandidates(): string[] {
  const out: string[] = [];
  const env = process.env.WORKSPACE_NATIVE_ADDON;
  if (env) out.push(env);
  const resources = (process as { resourcesPath?: string }).resourcesPath;
  if (resources) out.push(join(resources, 'native', ADDON_FILE));
  // Next to this package's source (not `new URL(…, import.meta.url)`, which bundlers would
  // copy into their output as an asset).
  try {
    out.push(join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', ADDON_FILE));
  } catch {
    // Bundled into a file whose URL isn't a file: URL; the other candidates still apply.
  }
  return out;
}

let loaded: NodeSecureCore | null | undefined;
let failure: string | null = null;

/** The addon, or null when it isn't there or won't load (see `addonError()`). */
export function loadAddon(): NodeSecureCore | null {
  if (loaded !== undefined) return loaded;
  const require = createRequire(import.meta.url);
  const tried: string[] = [];
  for (const path of addonCandidates()) {
    if (!existsSync(path)) {
      tried.push(`${path} (missing)`);
      continue;
    }
    try {
      const mod = require(path) as Omit<NodeSecureCore, 'kind'>;
      loaded = Object.freeze({ ...mod, kind: 'addon' as const });
      failure = null;
      return loaded;
    } catch (error) {
      tried.push(`${path} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  failure = `The secure core addon isn't available: ${tried.join('; ') || 'no paths to try'}`;
  loaded = null;
  return loaded;
}

/** Why `loadAddon()` returned null, if it did. */
export function addonError(): string | null {
  return failure;
}

/** Forgets a cached result (tests). */
export function resetAddonForTests(): void {
  loaded = undefined;
  failure = null;
}
