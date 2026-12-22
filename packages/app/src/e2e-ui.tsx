/**
 * End-to-end encrypted teamspaces in the UI: this device's state (`useE2e`), what such a
 * teamspace can't do (`ENCRYPTED_LIMITS`), and Settings → Security (the person's devices,
 * each with its safety code, and revoking one).
 */
import { Button } from '@workspace/ui';
import { Loader2, ShieldCheck } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { E2eStatus, Platform } from './platform';
import type { DeviceInfo, TeamApi } from './team';
import { SettingsShell } from './settings/shell';

/** What an encrypted teamspace can't do: the server can't read its pages. */
export const ENCRYPTED_LIMITS = [
  'Search from the server (each device searches what it holds)',
  'AI apps and the MCP connection',
  'Automations, forms, publishing and share links',
  'Row and field permissions',
  'Version history on the server',
  'Moving pages in or out (duplicate them instead)',
];

/**
 * This device and the encrypted teamspaces, kept current: `undefined` while loading, `null`
 * when this app can't open them.
 */
export function useE2e(platform: Platform): E2eStatus | null | undefined {
  const [status, setStatus] = useState<E2eStatus | null | undefined>(
    platform.e2e ? undefined : null,
  );
  useEffect(() => {
    const source = platform.e2e;
    if (!source) return;
    let alive = true;
    let last = '';
    const update = (next: E2eStatus | null) => {
      const key = JSON.stringify(next);
      if (!alive || key === last) return;
      last = key;
      setStatus(next);
    };
    source.get().then(update, () => update(null));
    const off = source.onChange(update);
    return () => {
      alive = false;
      off();
    };
  }, [platform]);
  return status;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const dateText = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

/** Settings → Security: the person's devices for encrypted teamspaces. */
export function SecuritySettings({
  team,
  status,
  onClose,
}: {
  team: TeamApi;
  status: E2eStatus | null | undefined;
  onClose(): void;
}) {
  const [devices, setDevices] = useState<DeviceInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(() => {
    team.devices().then(
      ({ devices }) => {
        setDevices(devices.filter((d) => d.revokedAt === null));
        setError(null);
      },
      (e: unknown) => setError(errorText(e)),
    );
  }, [team]);
  useEffect(load, [load]);

  const revoke = async (device: DeviceInfo) => {
    if (
      !window.confirm(
        `Revoke “${device.name}”? It can no longer open encrypted teamspaces, and their keys are changed so it can’t read what’s written from now on.`,
      )
    )
      return;
    setBusy(device.id);
    try {
      await team.revokeDevice(device.id);
      load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <SettingsShell onClose={onClose} title="Security" data-testid="security-settings">
      <div className="flex flex-col gap-4 p-4 pt-3 text-sm">
        <p className="text-muted">
          Pages in encrypted teamspaces are sealed on your devices; the server only stores what it
          can’t read. Each device has its own keys. A device gets a teamspace’s key from a
          teammate’s device once you’re given access.
        </p>
        {status && status.waiting.length > 0 && (
          <p data-testid="security-waiting" className="rounded-md bg-surface px-3 py-2">
            This device is waiting for the key of {status.waiting.length}{' '}
            {status.waiting.length === 1 ? 'teamspace' : 'teamspaces'}: a teammate’s device hands it
            over when it’s next online.
          </p>
        )}
        {status?.error && <p className="text-danger">{status.error}</p>}
        <div>
          <h3 className="mb-1.5 font-medium">Your devices</h3>
          {!devices && !error && (
            <p className="flex items-center gap-2 text-muted">
              <Loader2 size={14} className="animate-spin" /> Loading…
            </p>
          )}
          {devices?.length === 0 && (
            <p className="text-muted">
              None yet: a device appears here once it opens an encrypted teamspace.
            </p>
          )}
          <ul className="flex flex-col divide-y divide-line">
            {devices?.map((device) => (
              <li
                key={device.id}
                data-testid="security-device"
                className="flex items-center gap-3 py-2"
              >
                <ShieldCheck size={16} className="shrink-0 text-muted" aria-hidden />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{device.name}</div>
                  <div className="text-xs text-muted">Added {dateText(device.createdAt)}</div>
                  <div className="text-xs text-muted">
                    Safety code{' '}
                    <span data-testid="security-safety-code" className="font-mono">
                      {device.safetyCode}
                    </span>
                  </div>
                </div>
                <Button
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() => void revoke(device)}
                >
                  {busy === device.id ? 'Revoking…' : 'Revoke'}
                </Button>
              </li>
            ))}
          </ul>
        </div>
        {error && <p className="text-danger">{error}</p>}
      </div>
    </SettingsShell>
  );
}
