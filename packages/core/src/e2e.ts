/**
 * End-to-end encrypted teamspaces: what the server tells devices about keys over sync's
 * `notify` (not stored notifications: a device that wasn't connected asks when it is).
 *
 * - `keys`: a device needs a scope's key (a new member, a new device): hand it over if you can.
 * - `rotate`: someone lost access, or a device was revoked: a full member makes a new key.
 * - `device`: a device was added to your account (show it, with its safety code), or revoked.
 * - `epoch`: a scope's key changed: fetch your envelope for the new one.
 */
export type E2eSignal =
  | { e2e: 'keys'; scopeId: string }
  | { e2e: 'rotate'; scopeId: string }
  | { e2e: 'device'; deviceId: string; name: string; revoked: boolean }
  | { e2e: 'epoch'; scopeId: string; epoch: number };

/** An `E2eSignal` from a `notify` payload, or null if it isn't one. */
export function parseE2eSignal(json: string): E2eSignal | null {
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  const str = (x: unknown) => (typeof x === 'string' && x.length > 0 && x.length <= 200 ? x : null);
  switch (v.e2e) {
    case 'keys':
    case 'rotate': {
      const scopeId = str(v.scopeId);
      return scopeId ? { e2e: v.e2e, scopeId } : null;
    }
    case 'device': {
      const deviceId = str(v.deviceId);
      return deviceId
        ? { e2e: 'device', deviceId, name: str(v.name) ?? '', revoked: v.revoked === true }
        : null;
    }
    case 'epoch': {
      const scopeId = str(v.scopeId);
      const epoch = typeof v.epoch === 'number' && Number.isInteger(v.epoch) ? v.epoch : null;
      return scopeId && epoch !== null && epoch > 0 ? { e2e: 'epoch', scopeId, epoch } : null;
    }
    default:
      return null;
  }
}

/** Attachments in an encrypted scope: `e2e-` and a keyed hash (the server can't check it). */
export const E2E_FILE_ID = /^e2e-[0-9a-f]{64}$/;
