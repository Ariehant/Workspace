import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ADDON_FILE, addonError, loadAddon } from '@workspace/native/node';

/**
 * For `--smoke-test`: when the package ships the secure core addon
 * (`<resources>/native/ws_node.node`), it must load in this Electron and seal and open an
 * update. Nothing else loads it yet, so a normal start costs no memory for it.
 */
export function checkSecureCore(resourcesPath: string): string {
  if (!existsSync(join(resourcesPath, 'native', ADDON_FILE))) return 'not packaged';
  const core = loadAddon();
  if (!core) throw new Error(addonError() ?? 'the secure core did not load');
  const device = core.Device.generate();
  const key = core.ScopeKey.generate('smoke', 0);
  const ring = new core.Keyring();
  ring.insert(key);
  const sealed = core.sealUpdate(device, key, 'smoke', 'smoke', new Uint8Array([1, 2, 3]));
  const back = core.openUpdate(ring, 'smoke', 'smoke', sealed).update;
  if (back.length !== 3 || back[2] !== 3) throw new Error('the secure core round trip failed');
  return `ok (${core.kind})`;
}
