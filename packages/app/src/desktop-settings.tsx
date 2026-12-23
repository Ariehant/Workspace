/**
 * Settings → This computer (the desktop app): keep running in the tray, start at login, the
 * morning summary, and quick capture's shortcut (or the command to bind where apps can't
 * listen for keys everywhere, as on GNOME's Wayland).
 */
import { Button } from '@workspace/ui';
import { Check, Copy, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useState, type KeyboardEvent } from 'react';
import { LockSettings } from './app-lock';
import type {
  DesktopPlatform,
  DesktopSettingsChange,
  DesktopSettingsInfo,
  LockPlatform,
} from './platform';
import { acceleratorLabel, isMac } from './keys';

export const DEFAULT_CAPTURE_SHORTCUT = 'CommandOrControl+Alt+N';
const DEFAULT_SUMMARY = '09:00';

/** `CommandOrControl+Alt+N` as people read it: `Ctrl+Alt+N`, or `⌥⌘N` on a Mac. */
export function shortcutLabel(accelerator: string, mac: boolean = isMac()): string {
  return acceleratorLabel(accelerator, mac);
}

const KEY_NAMES: Record<string, string> = {
  ' ': 'Space',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Enter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
};

/**
 * The accelerator for a key press, or null while only modifiers are down (or the key needs
 * one and has none: a letter alone would fire while typing anywhere).
 */
export function acceleratorFor(
  event: {
    key: string;
    code: string;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    metaKey: boolean;
  },
  mac: boolean = isMac(),
): string | null {
  // On a Mac, ⌘ is the CommandOrControl key and Control is its own; elsewhere Ctrl is, and the
  // Windows (Super) key its own.
  const modifiers = (
    mac
      ? [
          event.metaKey && 'CommandOrControl',
          event.ctrlKey && 'Control',
          event.altKey && 'Alt',
          event.shiftKey && 'Shift',
        ]
      : [
          event.ctrlKey && 'CommandOrControl',
          event.altKey && 'Alt',
          event.shiftKey && 'Shift',
          event.metaKey && 'Super',
        ]
  ).filter((m): m is string => Boolean(m));
  let key: string | null = null;
  if (/^Key[A-Z]$/.test(event.code)) key = event.code.slice(3);
  else if (/^Digit\d$/.test(event.code)) key = event.code.slice(5);
  else if (/^F([1-9]|1\d|2[0-4])$/.test(event.key)) key = event.key;
  else if (KEY_NAMES[event.key]) key = KEY_NAMES[event.key]!;
  if (!key) return null;
  const functionKey = /^F\d+$/.test(key);
  const realModifiers = modifiers.filter((m) => m !== 'Shift');
  if (!functionKey && realModifiers.length === 0) return null;
  return [...modifiers, key].join('+');
}

const STATE_TEXT: Record<DesktopSettingsInfo['shortcutState'], string> = {
  works: 'Works from any app.',
  taken: 'Another app already uses this shortcut. Choose another, or use the command below.',
  invalid: 'This shortcut can’t be used. Choose another.',
  off: 'No shortcut. The tray and the command below still open it.',
  wayland:
    'On Wayland, apps can’t always listen for keys in other apps. If the shortcut does nothing, add the command below as a custom shortcut in your system’s keyboard settings.',
};

export function DesktopSettingsPanel({
  desktop,
  lock,
}: {
  desktop: DesktopPlatform;
  lock?: LockPlatform;
}) {
  const [info, setInfo] = useState<DesktopSettingsInfo | null>(null);
  const [recording, setRecording] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    desktop.get().then(setInfo, () => setError('Couldn’t read this computer’s settings.'));
  }, [desktop]);

  const change = useCallback(
    async (next: DesktopSettingsChange) => {
      setError(null);
      // Shown at once; the app's answer follows (and puts it back if it didn't take).
      const before = info;
      if (before) setInfo({ ...before, [next.kind]: next.value });
      try {
        setInfo(await desktop.set(next));
      } catch {
        setInfo(before);
        setError('Couldn’t change that. Try again.');
      }
    },
    [desktop, info],
  );

  const record = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!recording) return;
    event.preventDefault();
    if (event.key === 'Escape') {
      setRecording(false);
      return;
    }
    const accelerator = acceleratorFor(event);
    if (!accelerator) return;
    setRecording(false);
    void change({ kind: 'captureShortcut', value: accelerator });
  };

  if (!info) {
    return (
      <div className="p-4 text-sm text-muted">
        {error ?? <Loader2 size={16} className="animate-spin text-muted" />}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-5 p-4" data-testid="desktop-settings">
      <section className="flex flex-col gap-3">
        <h3 className="text-sm font-semibold">In the tray</h3>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={info.keepInTray}
            onChange={(e) => void change({ kind: 'keepInTray', value: e.target.checked })}
            data-testid="desktop-keep-in-tray"
          />
          <span>
            Keep running in the tray when its windows are closed
            <span className="block text-xs text-faint">
              Reminders, sync and automations go on, and the tray lists today’s events and
              reminders. Off: closing the last window quits Workspace.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={info.openAtLogin}
            disabled={info.loginUnsupported !== null}
            onChange={(e) => void change({ kind: 'openAtLogin', value: e.target.checked })}
            data-testid="desktop-open-at-login"
          />
          <span>
            Start Workspace when you sign in to this computer
            <span className="block text-xs text-faint">
              {info.loginUnsupported ??
                (info.keepInTray
                  ? 'It starts in the tray, without a window.'
                  : 'It opens its window (keep it in the tray to start without one).')}
            </span>
          </span>
        </label>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={info.morningSummary !== null}
              onChange={(e) =>
                void change({
                  kind: 'morningSummary',
                  value: e.target.checked ? DEFAULT_SUMMARY : null,
                })
              }
              data-testid="desktop-summary"
            />
            A summary of the day at
          </label>
          <input
            type="time"
            className="h-8 rounded-md border border-line bg-surface px-1.5 text-sm text-fg disabled:opacity-50"
            value={info.morningSummary ?? DEFAULT_SUMMARY}
            disabled={info.morningSummary === null}
            aria-label="Summary time"
            onChange={(e) => {
              if (/^\d{2}:\d{2}$/.test(e.target.value)) {
                void change({ kind: 'morningSummary', value: e.target.value });
              }
            }}
            data-testid="desktop-summary-time"
          />
          <span className="basis-full text-xs text-faint">
            One notification: how many events and reminders today, and the first ones.
          </span>
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <h3 className="text-sm font-semibold">Quick capture</h3>
        <p className="text-sm text-muted">
          A small window over your other apps: type a title, press Enter, and it’s a new page or a
          row of a database. Open it from the tray, with the shortcut, or with the command.
        </p>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>Shortcut</span>
          <button
            type="button"
            className="h-8 min-w-36 rounded-md border border-line bg-surface px-2 font-mono text-sm text-fg focus:outline-none focus:ring-2 focus:ring-accent"
            onClick={() => setRecording(true)}
            onBlur={() => setRecording(false)}
            onKeyDown={record}
            data-testid="desktop-shortcut"
          >
            {recording
              ? 'Press the keys…'
              : info.captureShortcut
                ? shortcutLabel(info.captureShortcut)
                : 'None'}
          </button>
          {info.captureShortcut !== DEFAULT_CAPTURE_SHORTCUT && (
            <Button
              variant="ghost"
              onClick={() =>
                void change({ kind: 'captureShortcut', value: DEFAULT_CAPTURE_SHORTCUT })
              }
            >
              Use {shortcutLabel(DEFAULT_CAPTURE_SHORTCUT)}
            </Button>
          )}
          {info.captureShortcut && (
            <Button
              variant="ghost"
              onClick={() => void change({ kind: 'captureShortcut', value: null })}
            >
              Turn off
            </Button>
          )}
        </div>
        <p
          className={`text-xs ${info.shortcutState === 'works' || info.shortcutState === 'off' ? 'text-faint' : 'text-warning'}`}
          data-testid="desktop-shortcut-state"
        >
          {STATE_TEXT[info.shortcutState]}
        </p>
        <div className="flex items-center gap-2">
          <code
            className="min-w-0 flex-1 truncate rounded-md border border-line bg-sidebar px-2 py-1 text-xs"
            data-testid="desktop-capture-command"
          >
            {info.captureCommand}
          </code>
          <Button
            variant="ghost"
            aria-label="Copy the command"
            onClick={() => {
              void navigator.clipboard.writeText(info.captureCommand).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
          </Button>
          <Button variant="ghost" onClick={() => desktop.openCapture()}>
            Try it
          </Button>
        </div>
      </section>
      {lock && <LockSettings lock={lock} />}
      {error && <p className="text-sm text-danger">{error}</p>}
    </div>
  );
}
