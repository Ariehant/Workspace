import { formatDateTime } from '@workspace/core';
import { Button, cn } from '@workspace/ui';
import {
  AlertTriangle,
  Check,
  Circle,
  Cloud,
  CloudOff,
  CloudUpload,
  KeyRound,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCw,
  Server,
  Square,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import type {
  LocalServerInfo,
  LocalServerPlatform,
  LocalServerProgress,
  ServerAuto,
  SyncInfo,
  SyncPlatform,
  SyncServerInfo,
} from './platform';
import { SettingsShell } from './settings/shell';

/** The live sync status from the host. */
export function useSyncInfo(sync: SyncPlatform | undefined): SyncInfo | null {
  const [info, setInfo] = useState<SyncInfo | null>(null);
  useEffect(() => {
    if (!sync) return;
    let alive = true;
    void sync.status().then((next) => alive && setInfo(next));
    const off = sync.onChange(setInfo);
    return () => {
      alive = false;
      off();
    };
  }, [sync]);
  return info;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** One line for the sidebar: what sync is doing now. */
export function syncLabel(info: SyncInfo): string {
  if (info.syncing) return 'Syncing…';
  switch (info.state) {
    case 'off':
      return info.mode === 'account' ? 'Choose a workspace to sync' : 'Sync is off';
    case 'connecting':
      return 'Connecting…';
    case 'catching-up':
      return 'Syncing…';
    case 'live':
      // By hand: what waits for Sync now.
      if (info.manual && info.pending > 0) return `${plural(info.pending, 'change')} to sync`;
      if (info.pending > 0) return `Syncing ${plural(info.pending, 'change')}`;
      if (info.files > 0) return `Uploading ${plural(info.files, 'file')}`;
      return 'Synced';
    case 'offline':
      return info.pending > 0 ? `Offline · ${plural(info.pending, 'change')} to sync` : 'Offline';
    case 'unauthorized':
      return 'Signed out of sync';
    case 'error':
      return 'Sync error';
    case 'stopped':
    case 'paused':
      return info.pending > 0
        ? `Sync paused · ${plural(info.pending, 'change')} waiting`
        : 'Sync paused';
  }
}

function SyncIcon({ info, size = 14 }: { info: SyncInfo; size?: number }) {
  const busy =
    info.syncing ||
    info.state === 'connecting' ||
    info.state === 'catching-up' ||
    (info.state === 'live' && !info.manual && (info.pending > 0 || info.files > 0));
  if (busy) return <RefreshCw size={size} className="animate-spin text-accent" />;
  if (info.state === 'live' && info.manual && info.pending > 0) {
    return <CloudUpload size={size} className="text-accent" />;
  }
  if (info.state === 'live') return <Cloud size={size} className="text-success" />;
  if (info.state === 'unauthorized' || info.state === 'error') {
    return <AlertTriangle size={size} className="text-danger" />;
  }
  if (info.state === 'offline') return <CloudOff size={size} className="text-warning" />;
  if (info.state === 'paused') return <Pause size={size} className="text-muted" />;
  return <CloudOff size={size} className="text-faint" />;
}

/** The sidebar's sync line: opens Settings → Sync. */
export function SyncIndicator({
  info,
  onOpen,
  onSyncNow,
}: {
  info: SyncInfo;
  onOpen(): void;
  /** Sync now (a workspace that syncs by hand). */
  onSyncNow?(): void;
}) {
  const manual = info.manual && info.mode === 'on' && info.state !== 'paused' && onSyncNow;
  return (
    <>
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={onOpen}
          data-testid="sync-indicator"
          data-state={info.state}
          data-synced-at={info.lastSyncedAt ?? undefined}
          title={info.reason ?? undefined}
          className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-sm text-muted hover:bg-hover"
        >
          <SyncIcon info={info} size={16} />
          <span className="min-w-0 flex-1 truncate text-left">{syncLabel(info)}</span>
        </button>
        {manual && (
          <button
            type="button"
            onClick={onSyncNow}
            disabled={info.syncing}
            data-testid="sync-now"
            title="Send and get changes now (Ctrl+S)"
            className="h-7 shrink-0 rounded-md px-2 text-xs font-medium text-accent hover:bg-hover disabled:opacity-50"
          >
            Sync now
          </button>
        )}
      </div>
      {/* Screen readers hear when the state changes (not each change counted). */}
      <span role="status" className="sr-only">
        {syncAnnouncement(info)}
      </span>
    </>
  );
}

/** What to announce: the state, without the counts that change all the time. */
function syncAnnouncement(info: SyncInfo): string {
  switch (info.state) {
    case 'live':
      return info.pending > 0 || info.files > 0 ? '' : 'Synced';
    case 'offline':
      return 'Offline: changes are kept on this device';
    case 'unauthorized':
      return 'Signed out of sync';
    case 'error':
      return `Sync error${info.reason ? `: ${info.reason}` : ''}`;
    case 'stopped':
    case 'paused':
      return 'Sync paused';
    default:
      return '';
  }
}

const input =
  'h-8 w-full rounded-md border border-line bg-transparent px-2 text-sm text-fg outline-none placeholder:text-faint focus:border-accent';

/** Shown where the person signs in when the sign-in can't be saved (no secure keyring). */
export function KeyringNote() {
  return (
    <p className="text-xs text-warning" data-testid="keyring-note">
      This computer has no secure keyring, so you’ll need to sign in again after restarting
      Workspace.
    </p>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-xs font-medium text-muted">{label}</span>
      {children}
    </label>
  );
}

function ErrorText({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <p role="alert" data-testid="sync-error" className="text-sm text-danger">
      {error}
    </p>
  );
}

/** Settings → Sync: connect to a server, sign in, choose a workspace, then the status. */
export function SyncDialog({
  sync,
  info,
  onClose,
  onBackup,
}: {
  sync: SyncPlatform;
  info: SyncInfo;
  onClose(): void;
  onBackup(): void;
}) {
  const signedOut = info.mode === 'on' && info.state === 'unauthorized';
  return (
    <SettingsShell
      onClose={onClose}
      title="Sync"
      className="w-[min(520px,calc(100vw-32px))]"
      data-testid="sync-dialog"
    >
      <div className="flex flex-col gap-4 p-4 pt-2">
        {sync.localServer?.control && <ServerCard local={sync.localServer} />}
        {info.mode === 'off' && <SignIn sync={sync} secure={info.secureStorage} />}
        {info.mode === 'account' && (
          <ChooseWorkspace sync={sync} info={info} onBackup={onBackup} onDone={onClose} />
        )}
        {info.mode === 'on' && (
          <>
            <Status sync={sync} info={info} />
            {signedOut && (
              <SignIn sync={sync} server={info.server ?? undefined} secure={info.secureStorage} />
            )}
          </>
        )}
      </div>
    </SettingsShell>
  );
}

function SignIn({
  sync,
  server: known,
  secure,
}: {
  sync: SyncPlatform;
  server?: string;
  /** The sign-in will be saved (with the system keyring); else for this run only. */
  secure: boolean;
}) {
  const [address, setAddress] = useState(known ?? '');
  const [server, setServer] = useState<SyncServerInfo | null>(null);
  const [create, setCreate] = useState(false);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [invite, setInvite] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = async (event?: FormEvent, to = address) => {
    event?.preventDefault();
    setBusy(true);
    setError(null);
    const result = await sync.serverInfo(to);
    setBusy(false);
    if ('error' in result) return setError(result.error);
    setServer(result.ok);
    // A brand-new server: the first account made here becomes its admin.
    setCreate(result.ok.needsSetup);
  };
  // Signing in again (the session ended): the server is known, skip asking for it.
  useEffect(() => {
    if (!known) return;
    let alive = true;
    void sync.serverInfo(known).then((result) => {
      if (!alive) return;
      if ('error' in result) setError(result.error);
      else setServer(result.ok);
    });
    return () => {
      alive = false;
    };
  }, [known, sync]);

  const run = async (request: Parameters<SyncPlatform['signIn']>[0]) => {
    setBusy(true);
    setError(null);
    const result = await sync.signIn(request);
    setBusy(false);
    if ('error' in result) setError(result.error);
  };

  if (!server) {
    return (
      <form className="flex flex-col gap-3" onSubmit={connect}>
        <p className="text-muted">
          Keep this workspace on a server you run, and on every device you sign in on. Your pages
          stay on this computer too, and work offline.
        </p>
        <Field label="Server address">
          <input
            className={input}
            data-testid="sync-server"
            autoFocus
            placeholder="https://notes.example.com"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
          />
        </Field>
        <ErrorText error={error} />
        <div className="flex justify-end">
          <Button variant="primary" type="submit" disabled={busy || !address.trim()}>
            {busy && <Loader2 size={14} className="animate-spin" />}
            Continue
          </Button>
        </div>
        {sync.localServer && !known && (
          <LocalServerSetup
            local={sync.localServer}
            onReady={(url) => {
              setAddress(url);
              void connect(undefined, url);
            }}
          />
        )}
      </form>
    );
  }

  const canCreate = server.needsSetup || server.signup !== 'disabled';
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        void run(
          create
            ? {
                kind: 'signup',
                server: server.server,
                email,
                name,
                password,
                invite: invite || undefined,
              }
            : { kind: 'password', server: server.server, email, password },
        );
      }}
    >
      <p className="text-muted">
        {create ? 'Create an account on ' : 'Sign in to '}
        <span className="font-medium text-fg">{server.server}</span>
        {server.needsSetup && ' (a new server: this account becomes its admin)'}
      </p>
      {create && (
        <Field label="Name">
          <input
            className={input}
            data-testid="sync-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
      )}
      <Field label="Email">
        <input
          className={input}
          data-testid="sync-email"
          type="email"
          autoFocus
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </Field>
      <Field label="Password">
        <input
          className={input}
          data-testid="sync-password"
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      {create && server.signup === 'invite' && !server.needsSetup && (
        <Field label="Invite code">
          <input
            className={input}
            data-testid="sync-invite"
            value={invite}
            onChange={(e) => setInvite(e.target.value)}
          />
        </Field>
      )}
      <ErrorText error={error} />
      {!secure && <KeyringNote />}
      <div className="flex items-center justify-between gap-2">
        {canCreate && !server.needsSetup ? (
          <button
            type="button"
            className="text-sm text-accent hover:underline"
            onClick={() => setCreate(!create)}
          >
            {create ? 'I have an account' : 'Create an account'}
          </button>
        ) : (
          <span />
        )}
        <Button
          variant="primary"
          type="submit"
          data-testid="sync-sign-in"
          disabled={busy || !email || !password || (create && !name.trim())}
        >
          {busy && <Loader2 size={14} className="animate-spin" />}
          {create ? 'Create account' : 'Sign in'}
        </Button>
      </div>
      {server.providers.length > 0 && (
        <div className="flex flex-col gap-2 border-t border-line pt-3">
          {server.providers.map((provider) => (
            <Button
              key={provider.id}
              className="justify-center border border-line"
              disabled={busy}
              onClick={() =>
                void run({
                  kind: 'sso',
                  server: server.server,
                  provider: provider.id,
                  invite: invite || undefined,
                })
              }
            >
              <KeyRound size={14} />
              Continue with {provider.name}
            </Button>
          ))}
          {busy && (
            <p className="text-xs text-muted">Finish signing in in your browser, then come back.</p>
          )}
        </div>
      )}
    </form>
  );
}

const SERVER_STATE: Record<
  Exclude<LocalServerInfo['state'], 'not-set-up'>,
  { label: string; tone: string }
> = {
  running: { label: 'Running', tone: 'bg-success/15 text-success' },
  starting: { label: 'Starting…', tone: 'bg-accent/15 text-accent' },
  stopped: { label: 'Stopped', tone: 'bg-hover text-muted' },
  unhealthy: { label: 'Not answering', tone: 'bg-danger/15 text-danger' },
};

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** Monday first, as most calendars here show it. */
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

/**
 * The server on this computer (once set up): its status, Start / Stop / Restart, and when it
 * starts and stops by itself. Separate from syncing: pausing sync leaves it running, and
 * stopping it leaves this device's pages and sync settings alone.
 */
function ServerCard({ local }: { local: LocalServerPlatform }) {
  const [info, setInfo] = useState<LocalServerInfo | null>(null);
  const [auto, setAuto] = useState<ServerAuto | null>(null);
  const [busy, setBusy] = useState<'start' | 'stop' | 'restart' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const next = await local.check();
    setInfo(next);
    return next;
  }, [local]);
  useEffect(() => {
    let alive = true;
    void local.check().then((next) => alive && setInfo(next));
    void local.auto?.().then((next) => alive && setAuto(next));
    // While it's open: every 10 s, or every 2 s while it's starting.
    const timer = setInterval(
      () => void local.check().then((next) => alive && setInfo(next)),
      10_000,
    );
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [local]);
  useEffect(() => {
    if (info?.state !== 'starting') return;
    const timer = setTimeout(() => void refresh(), 2000);
    return () => clearTimeout(timer);
  }, [info, refresh]);

  if (!info || info.state === 'not-set-up') return null;

  const control = async (action: 'start' | 'stop' | 'restart') => {
    setBusy(action);
    setError(null);
    const result = await local.control!(action);
    setBusy(null);
    if ('error' in result) setError(result.error);
    await refresh();
  };
  const change = async (next: ServerAuto) => {
    setAuto(next);
    setError(null);
    setNote(null);
    const result = await local.setAuto?.(next);
    if (!result) return;
    if ('error' in result) return setError(result.error);
    setAuto(result.ok.auto);
    if (!result.ok.applied && next.withComputer !== auto?.withComputer) {
      setNote('This takes effect the next time the server starts.');
    }
  };
  const state = SERVER_STATE[info.state];
  const up = info.state !== 'stopped';
  const schedule = auto?.schedule;
  return (
    <section
      className="flex flex-col gap-3 rounded-lg border border-line p-3"
      data-testid="server-card"
      data-state={info.state}
      aria-label="Server on this computer"
    >
      <div className="flex items-center gap-2">
        <Server size={16} className="shrink-0 text-muted" />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="font-medium">Server on this computer</span>
          {info.url && <span className="truncate text-xs text-muted">{info.url}</span>}
        </div>
        <span
          className={cn('rounded-full px-2 py-0.5 text-xs font-medium', state.tone)}
          data-testid="server-state"
        >
          {state.label}
        </span>
      </div>
      {info.detail && (
        <pre
          className="max-h-24 overflow-auto rounded bg-hover p-2 font-mono text-xs whitespace-pre-wrap text-muted"
          data-testid="server-detail"
        >
          {info.detail}
        </pre>
      )}
      <div className="flex flex-wrap gap-2">
        {up ? (
          <Button
            data-testid="server-stop"
            disabled={busy !== null}
            onClick={() => void control('stop')}
          >
            {busy === 'stop' ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Square size={14} />
            )}
            Stop
          </Button>
        ) : (
          <Button
            variant="primary"
            data-testid="server-start"
            disabled={busy !== null}
            onClick={() => void control('start')}
          >
            {busy === 'start' ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
            Start
          </Button>
        )}
        <Button
          data-testid="server-restart"
          disabled={busy !== null || !up}
          onClick={() => void control('restart')}
        >
          {busy === 'restart' ? (
            <Loader2 size={14} className="animate-spin" />
          ) : (
            <RotateCw size={14} />
          )}
          Restart
        </Button>
      </div>
      {info.docker === 'no-access' && (
        <p className="text-xs text-muted">
          This account can’t use Docker, so your computer asks for your password each time.
        </p>
      )}
      <ErrorText error={error} />
      {auto && schedule && (
        <fieldset className="flex flex-col gap-2 border-t border-line pt-3 text-sm">
          <legend className="sr-only">Start and stop by itself</legend>
          <span className="text-xs font-medium text-muted">Start and stop by itself</span>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              data-testid="server-auto-computer"
              checked={auto.withComputer}
              onChange={(e) => void change({ ...auto, withComputer: e.target.checked })}
            />
            Start with the computer
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              data-testid="server-auto-open"
              checked={auto.startWithApp}
              onChange={(e) => void change({ ...auto, startWithApp: e.target.checked })}
            />
            Start when Workspace opens
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              data-testid="server-auto-quit"
              checked={auto.stopOnQuit}
              onChange={(e) => void change({ ...auto, stopOnQuit: e.target.checked })}
            />
            Stop when Workspace quits
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              data-testid="server-auto-schedule"
              checked={schedule.on}
              onChange={(e) =>
                void change({ ...auto, schedule: { ...schedule, on: e.target.checked } })
              }
            />
            Only at these times
          </label>
          {schedule.on && (
            <div className="flex flex-col gap-2 pl-6" data-testid="server-schedule">
              <div className="flex flex-wrap gap-1" role="group" aria-label="Days">
                {DAY_ORDER.map((day) => {
                  const on = schedule.days.includes(day);
                  return (
                    <button
                      key={day}
                      type="button"
                      aria-pressed={on}
                      className={cn(
                        'h-7 rounded-md border px-2 text-xs',
                        on ? 'border-accent bg-accent/10 text-fg' : 'border-line text-muted',
                      )}
                      onClick={() =>
                        void change({
                          ...auto,
                          schedule: {
                            ...schedule,
                            days: on
                              ? schedule.days.filter((d) => d !== day)
                              : [...schedule.days, day].sort(),
                          },
                        })
                      }
                    >
                      {DAYS[day]}
                    </button>
                  );
                })}
              </div>
              <div className="flex items-center gap-2 text-xs">
                <label className="flex items-center gap-1">
                  From
                  <input
                    type="time"
                    className={cn(input, 'h-7 w-28')}
                    data-testid="server-schedule-from"
                    value={schedule.from}
                    onChange={(e) =>
                      e.target.value &&
                      void change({ ...auto, schedule: { ...schedule, from: e.target.value } })
                    }
                  />
                </label>
                <label className="flex items-center gap-1">
                  to
                  <input
                    type="time"
                    className={cn(input, 'h-7 w-28')}
                    data-testid="server-schedule-to"
                    value={schedule.to}
                    onChange={(e) =>
                      e.target.value &&
                      void change({ ...auto, schedule: { ...schedule, to: e.target.value } })
                    }
                  />
                </label>
              </div>
              <p className="text-xs text-muted">
                Checked while Workspace is open or in the tray (it can start at login: Settings →
                This computer). Starting or stopping it by hand holds until the next change.
              </p>
            </div>
          )}
          {note && <p className="text-xs text-muted">{note}</p>}
        </fieldset>
      )}
    </section>
  );
}

const SETUP_STEPS: { step: LocalServerProgress['step']; label: string }[] = [
  { step: 'docker', label: 'Get Docker ready' },
  { step: 'download', label: 'Download the server' },
  { step: 'start', label: 'Start it' },
  { step: 'ready', label: 'Wait until it answers' },
];

const DOCKER_DESKTOP = 'https://www.docker.com/products/docker-desktop/';

/**
 * "Set up a server on this computer": the server and its database in Docker, at
 * http://localhost, started with the computer. Then the person makes the admin account.
 */
function LocalServerSetup({
  local,
  onReady,
}: {
  local: LocalServerPlatform;
  onReady(url: string): void;
}) {
  const [info, setInfo] = useState<LocalServerInfo | null>(null);
  const [running, setRunning] = useState(false);
  const [checking, setChecking] = useState(false);
  const [progress, setProgress] = useState<LocalServerProgress | null>(null);
  const [needsDocker, setNeedsDocker] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void local.check().then((next) => alive && setInfo(next));
    const off = local.onProgress(setProgress);
    return () => {
      alive = false;
      off();
    };
  }, [local]);

  const start = async () => {
    setError(null);
    setChecking(true);
    const now = await local.check();
    setChecking(false);
    setInfo(now);
    if (now.running && now.url) return onReady(now.url);
    if (now.docker !== 'ready' && !now.canInstall) return setNeedsDocker(true);
    setNeedsDocker(false);
    setRunning(true);
    setProgress({ step: 'docker' });
    const result = await local.setup();
    setRunning(false);
    if ('error' in result) return setError(result.error);
    onReady(result.ok.url);
  };

  const current = SETUP_STEPS.findIndex((s) => s.step === progress?.step);
  return (
    <div
      className="flex flex-col gap-3 border-t border-line pt-4"
      data-testid="local-server"
      data-docker={info?.docker}
    >
      <div className="flex items-start gap-3">
        <Server size={18} className="mt-0.5 shrink-0 text-muted" />
        <div className="flex min-w-0 flex-col gap-1">
          <span className="font-medium">
            {info?.url ? 'The server on this computer' : 'No server yet?'}
          </span>
          {info?.running && info.url ? (
            <span className="text-xs text-muted">
              A server runs on this computer, at {info.url}.
            </span>
          ) : (
            <span className="text-xs text-muted">
              Run one on this computer: Workspace downloads it, starts it, and starts it again with
              your computer. Your apps and browser here reach it at http://localhost.
              {info?.canInstall &&
                info.docker !== 'ready' &&
                ' Docker is installed first; your computer asks for your password.'}
            </span>
          )}
        </div>
      </div>

      {running && (
        <ol className="flex flex-col gap-1.5 pl-1" data-testid="local-server-steps">
          {SETUP_STEPS.map((s, i) => (
            <li
              key={s.step}
              className={cn(
                'flex items-center gap-2 text-sm',
                i > current ? 'text-faint' : 'text-fg',
              )}
              data-state={i < current ? 'done' : i === current ? 'running' : 'waiting'}
            >
              {i < current ? (
                <Check size={14} className="text-success" />
              ) : i === current ? (
                <Loader2 size={14} className="animate-spin text-accent" />
              ) : (
                <Circle size={14} />
              )}
              {s.label}
            </li>
          ))}
          {progress?.detail && (
            <li
              className="truncate pl-6 font-mono text-xs text-muted"
              data-testid="local-server-detail"
              title={progress.detail}
            >
              {progress.detail}
            </li>
          )}
        </ol>
      )}

      {needsDocker && info && (
        <div
          className="rounded-lg border border-line p-3 text-sm"
          data-testid="local-server-docker"
        >
          {info.docker === 'missing' ? (
            <>
              Workspace runs its server in Docker. Install{' '}
              <a
                href={DOCKER_DESKTOP}
                target="_blank"
                rel="noreferrer"
                className="text-accent hover:underline"
              >
                Docker Desktop
              </a>{' '}
              (free for personal use), open it once, then come back here.
            </>
          ) : info.docker === 'not-running' ? (
            'Docker is installed but not running. Open Docker Desktop, wait until it says it’s running, then try again.'
          ) : (
            'This account can’t use Docker. Ask whoever set it up to add you to the “docker” group, then sign out and in again.'
          )}
        </div>
      )}

      <ErrorText error={error} />
      <div className="flex justify-end">
        <Button
          type="button"
          className="border border-line"
          data-testid="local-server-setup"
          disabled={running || checking}
          onClick={() => void start()}
        >
          {(running || checking) && <Loader2 size={14} className="animate-spin" />}
          {info?.running
            ? 'Use the server on this computer'
            : info?.url && !needsDocker && !error
              ? 'Start the server on this computer'
              : needsDocker
                ? 'Check again'
                : error
                  ? 'Try again'
                  : 'Set up a server on this computer'}
        </Button>
      </div>
    </div>
  );
}

function ChooseWorkspace({
  sync,
  info,
  onBackup,
  onDone,
}: {
  sync: SyncPlatform;
  info: SyncInfo;
  onBackup(): void;
  onDone(): void;
}) {
  const [remote, setRemote] = useState<{ id: string; name: string }[] | null>(null);
  const [choice, setChoice] = useState<string>('upload');
  const [name, setName] = useState('My workspace');
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void sync.workspaces().then((result) => {
      if ('error' in result) setError(result.error);
      else setRemote(result.ok);
    });
  }, [sync]);

  const start = async () => {
    setBusy(true);
    setError(null);
    const result = await sync.enable(
      choice === 'upload'
        ? { mode: 'upload', name }
        : { mode: replace ? 'replace' : 'merge', workspaceId: choice },
    );
    setBusy(false);
    if ('error' in result) setError(result.error);
    else onDone();
  };

  const option = (value: string, title: ReactNode, detail: ReactNode, testId: string) => (
    <label
      data-testid={testId}
      className={cn(
        'flex cursor-pointer gap-3 rounded-lg border p-3',
        choice === value ? 'border-accent bg-accent/5' : 'border-line hover:bg-hover',
      )}
    >
      <input
        type="radio"
        name="sync-choice"
        className="mt-1"
        checked={choice === value}
        onChange={() => setChoice(value)}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="font-medium">{title}</span>
        <span className="text-xs text-muted">{detail}</span>
      </span>
    </label>
  );

  return (
    <div className="flex flex-col gap-3">
      <p className="text-muted">
        Signed in as <span className="font-medium text-fg">{info.account?.email}</span> on{' '}
        {info.server}. What should this device sync?
      </p>
      {option(
        'upload',
        <span className="flex items-center gap-2">
          <CloudUpload size={14} /> Upload this workspace
        </span>,
        choice === 'upload' ? (
          <input
            className={cn(input, 'mt-1')}
            data-testid="sync-workspace-name"
            aria-label="Name of the new workspace"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && name.trim() && !busy) void start();
            }}
          />
        ) : (
          'Creates a workspace on the server with everything on this device.'
        ),
        'sync-upload',
      )}
      {remote === null && !error && (
        <p className="flex items-center gap-2 text-muted">
          <Loader2 size={14} className="animate-spin" /> Loading the server’s workspaces…
        </p>
      )}
      {remote?.map((w) =>
        option(
          w.id,
          <span className="flex items-center gap-2">
            <Cloud size={14} /> {w.name}
          </span>,
          'Use this workspace from the server on this device.',
          `sync-remote-${w.name}`,
        ),
      )}
      {choice !== 'upload' && (
        <div className="flex flex-col gap-2 rounded-lg bg-hover p-3 text-xs">
          <label className="flex items-start gap-2">
            <input
              type="radio"
              name="sync-join"
              checked={!replace}
              onChange={() => setReplace(false)}
            />
            <span>
              <span className="font-medium">Merge with this device’s pages.</span> Both sets of
              pages end up on every device.
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="radio"
              name="sync-join"
              data-testid="sync-replace"
              checked={replace}
              onChange={() => setReplace(true)}
            />
            <span>
              <span className="font-medium">Replace this device’s pages</span> with the server’s.
              The current ones are set aside in the data folder, and the app restarts.
            </span>
          </label>
          <button
            type="button"
            className="self-start text-accent hover:underline"
            onClick={onBackup}
          >
            Back up this device first…
          </button>
        </div>
      )}
      <ErrorText error={error} />
      <div className="flex items-center justify-between">
        <Button onClick={() => void sync.disable()}>Sign out</Button>
        <Button
          variant="primary"
          data-testid="sync-start"
          disabled={busy || (choice === 'upload' && !name.trim())}
          onClick={() => void start()}
        >
          {busy && <Loader2 size={14} className="animate-spin" />}
          Start syncing
        </Button>
      </div>
    </div>
  );
}

function Status({ sync, info }: { sync: SyncPlatform; info: SyncInfo }) {
  const [confirm, setConfirm] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const rows: [string, ReactNode][] = [
    ['Server', info.server],
    ['Account', info.account ? `${info.account.name} (${info.account.email})` : '—'],
    ['Workspace', info.workspace?.name],
    ['Changes to send', info.pending],
    ['Files to upload', info.files],
    ['Last synced', info.lastSyncedAt ? formatDateTime(info.lastSyncedAt) : 'Not yet'],
  ];
  return (
    <div className="flex flex-col gap-3">
      <div
        className="flex items-center gap-2 rounded-lg bg-hover p-3"
        data-testid="sync-status"
        data-state={info.state}
      >
        <SyncIcon info={info} size={18} />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="font-medium">{syncLabel(info)}</span>
          {info.reason && <span className="text-xs text-muted">{info.reason}</span>}
          {info.retryAt && info.retryAt > now && (
            <span className="text-xs text-muted">
              Retrying in {Math.ceil((info.retryAt - now) / 1000)} s
            </span>
          )}
        </div>
        {(info.state === 'offline' || info.state === 'error') && (
          <Button onClick={() => sync.retry()}>Retry now</Button>
        )}
        {info.state === 'paused' && sync.resume && (
          <Button variant="primary" data-testid="sync-resume" onClick={() => void sync.resume!()}>
            <Play size={14} /> Resume
          </Button>
        )}
        {info.state !== 'paused' && info.state !== 'unauthorized' && sync.pause && (
          <Button data-testid="sync-pause" onClick={() => void sync.pause!()}>
            <Pause size={14} /> Pause
          </Button>
        )}
        {info.manual && sync.syncNow && info.state !== 'paused' && (
          <Button
            variant="primary"
            disabled={info.syncing}
            data-testid="sync-settings-now"
            onClick={() => void sync.syncNow!()}
          >
            Sync now
          </Button>
        )}
      </div>
      {info.state === 'paused' && (
        <p className="text-xs text-muted" data-testid="sync-paused-note">
          Paused: you’re still signed in, and your changes are kept on this computer. Nothing is
          sent to the server or comes from it until you resume. Stop syncing (below) signs out
          instead.
        </p>
      )}
      {info.manual && info.state !== 'paused' && (
        <p className="text-xs text-muted">
          Your changes stay on this computer (shared with its other Workspace apps) until you sync:
          press <b>Sync now</b> or Ctrl+S to send them to the server and get everyone else’s. Who’s
          online, cursors and notifications stay live.
        </p>
      )}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted">{label}</dt>
            <dd
              className="min-w-0 truncate"
              data-testid={`sync-${label.toLowerCase().replace(/ /g, '-')}`}
            >
              {value}
            </dd>
          </div>
        ))}
      </dl>
      {!info.secureStorage && info.state !== 'unauthorized' && <KeyringNote />}
      <div className="flex justify-end gap-2 border-t border-line pt-3">
        {confirm ? (
          <>
            <span className="mr-auto self-center text-xs text-muted">
              Stop syncing and sign out? Your pages stay on this device.
            </span>
            <Button onClick={() => setConfirm(false)}>Cancel</Button>
            <Button
              variant="primary"
              data-testid="sync-stop-confirm"
              onClick={() => void sync.disable()}
            >
              Stop syncing
            </Button>
          </>
        ) : (
          <Button data-testid="sync-stop" onClick={() => setConfirm(true)}>
            Stop syncing
          </Button>
        )}
      </div>
    </div>
  );
}
