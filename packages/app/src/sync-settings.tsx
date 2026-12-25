import { decodeInviteCode, formatDateTime } from '@workspace/core';
import { Button, cn } from '@workspace/ui';
import {
  AlertTriangle,
  Check,
  Circle,
  Cloud,
  CloudOff,
  CloudUpload,
  ArrowDown,
  ArrowUp,
  KeyRound,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCw,
  Server,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import type {
  LocalServerInfo,
  LocalServerPlatform,
  LocalServerProgress,
  RemotePlatform,
  RemoteServerInfo,
  SavedServerInfo,
  ServerAuto,
  SyncInfo,
  SyncPlatform,
  SyncServerInfo,
  TeammatesSsh,
  TransferItem,
  TransfersInfo,
  TeammatesSshDraft,
} from './platform';
import { SettingsShell } from './settings/shell';
import { SEAT_LABELS } from './team';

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

/** 1.2 MB, 340 KB. */
function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** How far a file got, when its size is known. */
const percent = (item: TransferItem) =>
  item.size ? Math.min(100, Math.floor((item.done / item.size) * 100)) : null;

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
      {
        const moving = info.transfers?.active[0];
        if (moving) {
          const done = percent(moving);
          return `${moving.direction === 'up' ? 'Sending' : 'Receiving'} ${moving.name}${done === null ? '' : ` (${done}%)`}`;
        }
      }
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

/**
 * Join a server over SSH with the invite code someone sent: what it's for, then a name and
 * password for the account there. The app checks the server's SSH key against the code's.
 */
function JoinWithCode({
  join,
  onBack,
}: {
  join: NonNullable<SyncPlatform['join']>;
  onBack(): void;
}) {
  const [text, setText] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const code = text.trim() ? decodeInviteCode(text) : null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const result = await join({ code: text, name, password });
    setBusy(false);
    if ('error' in result) setError(result.error);
  };

  return (
    <form className="flex flex-col gap-3" onSubmit={submit} data-testid="sync-join-form">
      <p className="text-muted">
        Paste the invite code you were sent. Workspace connects to that server over SSH, checks that
        it’s the right one, and makes your account there. The code works once.
      </p>
      <Field label="Invite code">
        <textarea
          className={cn(input, 'h-20 resize-none font-mono text-xs')}
          data-testid="sync-join-code"
          autoFocus
          placeholder="wsinv1:…"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </Field>
      {text.trim() && !code && (
        <p className="text-sm text-danger">That isn’t an invite code. Copy all of it.</p>
      )}
      {code && (
        <>
          <div
            className="flex flex-col gap-0.5 rounded-md bg-hover px-3 py-2 text-sm"
            data-testid="sync-join-summary"
          >
            <span>
              Join <b>{code.workspace || 'a workspace'}</b>
              {code.owner && (
                <span data-testid="sync-join-owner">{` (${code.owner}’s workspace)`}</span>
              )}
              {code.role
                ? ` as ${SEAT_LABELS[code.role as keyof typeof SEAT_LABELS] ?? code.role}`
                : ''}
              , as {code.email}
            </span>
            <span className="text-xs text-muted">
              {code.relay
                ? `Over SSH through the relay ${code.relay.host}:${code.relay.port}`
                : `Over SSH to ${code.host}:${code.port}`}{' '}
              · its key {code.fingerprint}
            </span>
          </div>
          <Field label="Your name">
            <input
              className={input}
              data-testid="sync-join-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field label="Password (new, or your account’s there)">
            <input
              className={input}
              type="password"
              data-testid="sync-join-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </Field>
        </>
      )}
      <ErrorText error={error} />
      <div className="flex justify-between gap-2">
        <Button type="button" onClick={onBack} disabled={busy}>
          Back
        </Button>
        <Button
          variant="primary"
          type="submit"
          data-testid="sync-join"
          disabled={busy || !code || !name.trim() || !password}
        >
          {busy && <Loader2 size={14} className="animate-spin" />}
          Join
        </Button>
      </div>
    </form>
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
  // A saved server chosen whose sign-in isn't kept: sign in to it.
  const [signInTo, setSignInTo] = useState<string | undefined>(undefined);
  const pendingSignIn = info.mode === 'off' ? signInTo : undefined;
  const servers = info.servers ?? [];
  return (
    <SettingsShell
      onClose={onClose}
      title="Sync"
      className="w-[min(520px,calc(100vw-32px))]"
      data-testid="sync-dialog"
    >
      <div className="flex flex-col gap-4 p-4 pt-2">
        {sync.localServer?.control && (
          <ServerCard local={sync.localServer} probe={sync.remote?.probe} />
        )}
        {info.mode === 'off' && (
          <SignIn
            key={pendingSignIn ?? ''}
            sync={sync}
            server={pendingSignIn}
            secure={info.secureStorage}
          />
        )}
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
        {sync.switchServer && servers.length > 0 && (
          <SavedServers sync={sync} info={info} servers={servers} onSignIn={setSignInTo} />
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
  const [joining, setJoining] = useState(false);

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

  if (joining && sync.join) {
    return <JoinWithCode join={sync.join} onBack={() => setJoining(false)} />;
  }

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
        <div className="flex items-center justify-between gap-2">
          {sync.join && !known ? (
            <button
              type="button"
              className="text-sm text-accent hover:underline"
              data-testid="sync-join-open"
              onClick={() => setJoining(true)}
            >
              Join with an invite code…
            </button>
          ) : (
            <span />
          )}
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
  Exclude<RemoteServerInfo['state'], 'not-set-up'>,
  { label: string; tone: string }
> = {
  running: { label: 'Running', tone: 'bg-success/15 text-success' },
  starting: { label: 'Starting…', tone: 'bg-accent/15 text-accent' },
  stopped: { label: 'Stopped', tone: 'bg-hover text-muted' },
  unhealthy: { label: 'Not answering', tone: 'bg-danger/15 text-danger' },
  unreachable: { label: 'Can’t connect', tone: 'bg-warning/15 text-warning' },
};

/**
 * A server's name for people: "This computer" for the one set up here, else its host (and
 * port). Another address on this computer (a tunnel, say) is named by its address.
 */
function serverName(url: string, localUrl: string | null): string {
  try {
    const { origin, host } = new URL(url);
    return localUrl && origin === new URL(localUrl).origin ? 'This computer' : host;
  } catch {
    return url;
  }
}

/** This computer's own server: the one set up here (not a teammate's or a team's). */
const isOwnServer = (server: SavedServerInfo, localUrl: string | null) =>
  !server.ssh && serverName(server.url, localUrl) === 'This computer';

/**
 * What a saved server is called: "This computer"; else the workspace on it (a teammate's,
 * joined over SSH, or the team's), else its address (a server whose workspace isn't known
 * yet).
 */
function serverTitle(server: SavedServerInfo, localUrl: string | null): string {
  if (isOwnServer(server, localUrl)) return 'This computer';
  if (server.workspace?.name) return server.workspace.name;
  return server.ssh
    ? server.ssh.host || server.ssh.relay || 'Over SSH'
    : serverName(server.url, localUrl);
}

/**
 * The servers this workspace has signed in to: switch between them (the current one stops
 * syncing, its pages stay here, and its sign-in is kept), add one, forget one, and reach a
 * server's machine over SSH.
 */
function SavedServers({
  sync,
  info,
  servers,
  onSignIn,
}: {
  sync: SyncPlatform;
  info: SyncInfo;
  servers: SavedServerInfo[];
  onSignIn(url: string | undefined): void;
}) {
  const [confirm, setConfirm] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  // The server set up on this computer has its own card (above), not SSH.
  const [localUrl, setLocalUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void sync.localServer?.check().then((local) => alive && setLocalUrl(local.url));
    return () => {
      alive = false;
    };
  }, [sync]);

  const go = async (id: string | null) => {
    setBusy(true);
    setError(null);
    const result = await sync.switchServer!(id);
    setBusy(false);
    setConfirm(undefined);
    if ('error' in result) return setError(result.error);
    if (!result.ok.signedIn) onSignIn(result.ok.server ?? undefined);
  };
  // Leaving a workspace that syncs: say what happens first.
  const ask = (id: string | null) => (info.mode === 'on' ? setConfirm(id) : void go(id));
  const target = confirm === undefined ? null : servers.find((s) => s.id === confirm);
  // This computer's own server (and its own address) first; everyone else's under the team.
  const mine = servers.filter((server) => isOwnServer(server, localUrl));
  const team = servers.filter((server) => !isOwnServer(server, localUrl));
  const row = (server: SavedServerInfo) => (
    <div
      key={server.id}
      className="flex flex-col gap-2 rounded-lg border border-line p-2"
      data-testid="saved-server"
    >
      <div className="flex items-center gap-2">
        <Cloud size={14} className="shrink-0 text-muted" />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-medium" data-testid="saved-server-name">
            {serverTitle(server, localUrl)}
          </span>
          <span className="truncate text-xs text-muted">
            {server.workspace?.owner && server.url !== localUrl && (
              <span data-testid="saved-server-owner">
                {server.account?.name === server.workspace.owner
                  ? 'Your workspace · '
                  : `${server.workspace.owner}’s workspace · `}
              </span>
            )}
            {server.url === localUrl && server.workspace?.name && `${server.workspace.name} · `}
            {server.ssh
              ? server.ssh.relay
                ? `Over SSH, through the relay ${server.ssh.relay}`
                : `Over SSH, port ${server.ssh.port}`
              : server.url}
            {' · '}
            {server.account && server.signedIn
              ? server.account.email
              : server.account
                ? `${server.account.email} (signed out)`
                : 'Not signed in'}
          </span>
        </div>
        {server.current ? (
          <span
            className="rounded-full border border-accent/40 px-2 py-0.5 text-xs font-medium text-accent"
            data-testid="saved-server-current"
          >
            In use
          </span>
        ) : (
          <>
            <Button
              data-testid="saved-server-switch"
              disabled={busy}
              onClick={() => ask(server.id)}
            >
              Switch
            </Button>
            <button
              type="button"
              className="rounded p-1 text-muted hover:bg-hover hover:text-danger"
              aria-label={`Forget ${serverTitle(server, localUrl)}`}
              data-testid="saved-server-remove"
              disabled={busy}
              onClick={() =>
                void sync.removeServer?.(server.id).then((result) => {
                  if ('error' in result) setError(result.error);
                })
              }
            >
              <Trash2 size={14} />
            </button>
          </>
        )}
      </div>
      {server.ssh && (
        <span
          className={cn(
            'self-start text-xs',
            server.ssh.state === 'offline' ? 'text-warning' : 'text-muted',
          )}
          data-testid="saved-server-ssh"
          data-state={server.ssh.state}
        >
          {server.ssh.state === 'connected'
            ? 'Connected over SSH'
            : server.ssh.state === 'connecting'
              ? 'Connecting over SSH…'
              : server.current
                ? (server.ssh.error ?? 'Not connected')
                : 'Not connected (switch to it to connect)'}
        </span>
      )}
      {sync.remote && server.url !== localUrl && !server.ssh && (
        <>
          <button
            type="button"
            className="flex items-center gap-1 self-start text-xs text-accent hover:underline"
            data-testid="saved-server-machine"
            aria-expanded={open === server.id}
            onClick={() => setOpen(open === server.id ? null : server.id)}
          >
            <Terminal size={12} />
            {server.remote ? 'Its machine (over SSH)' : 'Control its machine over SSH…'}
          </button>
          {open === server.id && <RemoteMachine remote={sync.remote} server={server} />}
        </>
      )}
    </div>
  );

  return (
    <section
      className="flex flex-col gap-2 border-t border-line pt-3"
      data-testid="saved-servers"
      aria-label="Servers"
    >
      {mine.length > 0 && <span className="text-xs font-medium text-muted">Servers</span>}
      {mine.map(row)}
      {team.length > 0 && (
        <div className="flex flex-col gap-0.5" data-testid="team-servers-heading">
          <span className="text-xs font-medium text-muted">
            Team shared connections & workspaces
          </span>
          <span className="text-xs text-muted">
            Teammates’ workspaces you joined (over SSH or at their address), and servers your team
            runs elsewhere.
          </span>
        </div>
      )}
      {team.length > 0 && (
        <div className="flex flex-col gap-2" data-testid="team-servers">
          {team.map(row)}
        </div>
      )}
      {confirm !== undefined && (
        <div
          className="flex flex-col gap-2 rounded-lg bg-hover p-3 text-xs"
          data-testid="saved-server-confirm"
        >
          <span>
            Stop syncing <b>{info.workspace?.name}</b> with{' '}
            {serverName(info.server ?? '', localUrl)} and switch to{' '}
            {target ? serverTitle(target, localUrl) : 'another server'}? Your pages stay on this
            computer
            {info.pending > 0 &&
              `, and the ${plural(info.pending, 'change')} not synced yet stay here only`}
            . You stay signed in there, to switch back.
          </span>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirm(undefined)}>Cancel</Button>
            <Button
              variant="primary"
              data-testid="saved-server-confirm-switch"
              disabled={busy}
              onClick={() => void go(confirm)}
            >
              {busy && <Loader2 size={14} className="animate-spin" />}
              Switch
            </Button>
          </div>
        </div>
      )}
      <ErrorText error={error} />
      {info.mode !== 'off' && confirm === undefined && (
        <Button className="self-start" data-testid="saved-server-add" onClick={() => ask(null)}>
          Add another server…
        </Button>
      )}
    </section>
  );
}

/**
 * A saved server's machine over SSH: set up access (check its host key, then the password once
 * or a key file), then its status and Start / Stop / Restart, like the server on this computer.
 */
function RemoteMachine({ remote, server }: { remote: RemotePlatform; server: SavedServerInfo }) {
  const [host, setHost] = useState(() => {
    try {
      return new URL(server.url).hostname;
    } catch {
      return '';
    }
  });
  const [port, setPort] = useState('22');
  const [username, setUsername] = useState('root');
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [useKey, setUseKey] = useState(false);
  const [password, setPassword] = useState('');
  const [keyPath, setKeyPath] = useState('~/.ssh/id_ed25519');
  const [info, setInfo] = useState<RemoteServerInfo | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const id = server.id;
  const ready = !!server.remote;

  const refresh = useCallback(async () => {
    const result = await remote.check(id);
    if ('error' in result) setError(result.error);
    else setInfo(result.ok);
  }, [remote, id]);
  useEffect(() => {
    if (!ready) return;
    let alive = true;
    const check = () =>
      void remote.check(id).then((result) => {
        if (!alive) return;
        if ('error' in result) setError(result.error);
        else setInfo(result.ok);
      });
    check();
    // While it's open: every 15 s (each check signs in over SSH).
    const timer = setInterval(check, 15_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [ready, remote, id]);

  const run = async (label: string, task: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    setNote(null);
    await task();
    setBusy(null);
  };
  const spinner = (label: string) =>
    busy === label ? <Loader2 size={14} className="animate-spin" /> : null;

  if (!ready) {
    const portNumber = Number(port);
    const loginOk = host.trim() && username.trim() && portNumber > 0 && portNumber < 65536;
    return (
      <div className="flex flex-col gap-2 text-sm" data-testid="remote-setup-form">
        <p className="text-xs text-muted">
          Start, stop and restart this server from here: the app signs in to its machine over SSH
          and runs Docker there. That account must be able to use Docker (the docker group, or sudo
          without a password).
        </p>
        <div className="grid grid-cols-[1fr_5rem] gap-2">
          <Field label="Host">
            <input
              className={input}
              data-testid="remote-host"
              value={host}
              onChange={(e) => {
                setHost(e.target.value);
                setFingerprint(null);
              }}
            />
          </Field>
          <Field label="Port">
            <input
              className={input}
              data-testid="remote-port"
              inputMode="numeric"
              value={port}
              onChange={(e) => {
                setPort(e.target.value);
                setFingerprint(null);
              }}
            />
          </Field>
        </div>
        <Field label="User">
          <input
            className={input}
            data-testid="remote-user"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
          />
        </Field>
        {!fingerprint ? (
          <Button
            className="self-start"
            data-testid="remote-probe"
            disabled={!loginOk || busy !== null}
            onClick={() =>
              void run('probe', async () => {
                const result = await remote.probe(host.trim(), portNumber);
                if ('error' in result) setError(result.error);
                else setFingerprint(result.ok.fingerprint);
              })
            }
          >
            {spinner('probe')}
            Connect
          </Button>
        ) : (
          <>
            <div className="flex flex-col gap-1 rounded-md bg-hover p-2 text-xs">
              <span>Its host key:</span>
              <code className="font-mono break-all" data-testid="remote-fingerprint">
                SHA256:{fingerprint}
              </code>
              <span className="text-muted">
                Check that it’s the machine’s (on it: ssh-keygen -lf
                /etc/ssh/ssh_host_ed25519_key.pub). It’s kept, and a different one is refused later.
              </span>
            </div>
            <div className="flex gap-4 text-xs">
              <label className="flex items-center gap-1">
                <input type="radio" checked={!useKey} onChange={() => setUseKey(false)} />
                Password (once)
              </label>
              <label className="flex items-center gap-1">
                <input
                  type="radio"
                  data-testid="remote-auth-key"
                  checked={useKey}
                  onChange={() => setUseKey(true)}
                />
                A key file on this computer
              </label>
            </div>
            {useKey ? (
              <Field label="Private key file">
                <input
                  className={input}
                  data-testid="remote-key-path"
                  value={keyPath}
                  onChange={(e) => setKeyPath(e.target.value)}
                />
              </Field>
            ) : (
              <Field label="Password">
                <input
                  className={input}
                  type="password"
                  data-testid="remote-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </Field>
            )}
            {!useKey && (
              <p className="text-xs text-muted">
                Used once to add a key this app makes to that account’s authorized_keys; the
                password isn’t kept.
              </p>
            )}
            <Button
              variant="primary"
              className="self-start"
              data-testid="remote-setup"
              disabled={busy !== null || (useKey ? !keyPath.trim() : !password)}
              onClick={() =>
                void run('setup', async () => {
                  const result = await remote.setup(id, {
                    host: host.trim(),
                    port: portNumber,
                    username: username.trim(),
                    fingerprint,
                    auth: useKey
                      ? { kind: 'key', path: keyPath.trim() }
                      : { kind: 'password', password },
                  });
                  setPassword('');
                  if ('error' in result) setError(result.error);
                })
              }
            >
              {spinner('setup')}
              Set up access
            </Button>
          </>
        )}
        <ErrorText error={error} />
      </div>
    );
  }

  const state = info && info.state !== 'not-set-up' ? SERVER_STATE[info.state] : null;
  const up = info?.state === 'running' || info?.state === 'starting' || info?.state === 'unhealthy';
  const control = (action: 'start' | 'stop' | 'restart') =>
    run(action, async () => {
      const result = await remote.control(id, action);
      if ('error' in result) setError(result.error);
      await refresh();
    });
  return (
    <div className="flex flex-col gap-2 text-sm" data-testid="remote-card">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-xs text-muted">
          {server.remote!.username}@{server.remote!.host}
          {server.remote!.port !== 22 && `:${server.remote!.port}`}
        </span>
        <span
          className={cn(
            'rounded-full px-2 py-0.5 text-xs font-medium',
            state?.tone ?? 'bg-hover text-muted',
          )}
          data-testid="remote-state"
        >
          {state?.label ?? 'Checking…'}
        </span>
      </div>
      {info?.detail && (
        <pre
          className="max-h-24 overflow-auto rounded bg-hover p-2 font-mono text-xs whitespace-pre-wrap text-muted"
          data-testid="remote-detail"
        >
          {info.detail}
        </pre>
      )}
      <div className="flex flex-wrap gap-2">
        {up ? (
          <Button
            data-testid="remote-stop"
            disabled={busy !== null}
            onClick={() => void control('stop')}
          >
            {spinner('stop') ?? <Square size={14} />}
            Stop
          </Button>
        ) : (
          <Button
            variant="primary"
            data-testid="remote-start"
            disabled={busy !== null || info?.state === 'unreachable'}
            onClick={() => void control('start')}
          >
            {spinner('start') ?? <Play size={14} />}
            Start
          </Button>
        )}
        <Button
          data-testid="remote-restart"
          disabled={busy !== null || !up}
          onClick={() => void control('restart')}
        >
          {spinner('restart') ?? <RotateCw size={14} />}
          Restart
        </Button>
        <Button
          className="ml-auto"
          data-testid="remote-forget"
          disabled={busy !== null}
          onClick={() =>
            void run('forget', async () => {
              const result = await remote.forget(id);
              if ('error' in result) setError(result.error);
              else if (!result.ok.keyRemoved) {
                setNote('Forgotten here. Its key may still be in that account’s authorized_keys.');
              }
            })
          }
        >
          Forget SSH access
        </Button>
      </div>
      {note && <p className="text-xs text-muted">{note}</p>}
      <ErrorText error={error} />
    </div>
  );
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** Monday first, as most calendars here show it. */
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

/**
 * The server on this computer (once set up): its status, Start / Stop / Restart, and when it
 * starts and stops by itself. Separate from syncing: pausing sync leaves it running, and
 * stopping it leaves this device's pages and sync settings alone.
 */
type Probe = RemotePlatform['probe'];

function ServerCard({ local, probe }: { local: LocalServerPlatform; probe?: Probe }) {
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
      {info.engine === 'builtin' && (
        <p className="text-xs text-muted" data-testid="server-builtin-note">
          It runs inside Workspace, so it stops when Workspace quits. To keep it up for your
          teammates, keep Workspace in the tray when its windows close (Settings → This computer).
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
            {info.engine === 'builtin'
              ? 'Start with the computer (Workspace opens in the tray when you sign in)'
              : 'Start with the computer'}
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
          {info.engine !== 'builtin' && (
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                data-testid="server-auto-quit"
                checked={auto.stopOnQuit}
                onChange={(e) => void change({ ...auto, stopOnQuit: e.target.checked })}
              />
              Stop when Workspace quits
            </label>
          )}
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
      {local.ssh && local.setSsh && <TeammatesOverSsh local={local} probe={probe} />}
    </section>
  );
}

type SshDraft = TeammatesSshDraft;
const portInput = cn(input.replace('w-full ', ''), 'h-7 w-20');
const sshDraft = (ssh: TeammatesSsh): SshDraft => ({
  enabled: ssh.enabled,
  listenPort: ssh.listenPort,
  publicHost: ssh.publicHost,
  publicPort: ssh.publicPort,
  upnp: ssh.upnp,
});

/**
 * Teammates over SSH: the server's SSH gateway on a port here, the address teammates use (in
 * invite codes), and the router forwarding it (UPnP), or how to forward it by hand.
 */
function TeammatesOverSsh({ local, probe }: { local: LocalServerPlatform; probe?: Probe }) {
  const [ssh, setSsh] = useState<TeammatesSsh | null>(null);
  const [draft, setDraft] = useState<SshDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void local.ssh!().then((next) => {
      if (!alive) return;
      setSsh(next);
      setDraft(sshDraft(next));
    });
    return () => {
      alive = false;
    };
  }, [local]);
  if (!ssh || !draft) return null;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNote(null);
    const result = await local.setSsh!(draft);
    setBusy(false);
    if ('error' in result) return setError(result.error);
    setSsh(result.ok.ssh);
    setDraft(sshDraft(result.ok.ssh));
    if (!result.ok.applied) setNote('The server takes this when it starts.');
  };
  const changed = JSON.stringify(draft) !== JSON.stringify(sshDraft(ssh));
  const port = (value: string) => Math.max(0, Math.min(65535, Number(value) || 0));
  const router = ssh.router;
  return (
    <>
      <form
        className="flex flex-col gap-2 border-t border-line pt-3 text-sm"
        data-testid="server-ssh"
        data-enabled={ssh.enabled}
        onSubmit={(e) => void save(e)}
      >
        <span className="text-xs font-medium text-muted">Teammates over SSH</span>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            data-testid="server-ssh-on"
            checked={draft.enabled}
            onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
          />
          Let teammates reach this server over SSH
        </label>
        <p className="text-xs text-muted">
          Encrypted, from anywhere, with no service in between. Teammates join with the Workspace
          desktop app and an invite code from Members; each one still signs in.
        </p>
        {draft.enabled && (
          <div className="flex flex-col gap-2 pl-6">
            <label className="flex flex-col gap-1 text-xs">
              Address teammates use
              <input
                className={input}
                data-testid="server-ssh-host"
                placeholder="Your public IP, or a name like home.example.com"
                value={draft.publicHost}
                onChange={(e) => setDraft({ ...draft, publicHost: e.target.value })}
              />
            </label>
            <div className="flex flex-wrap gap-3 text-xs">
              <label className="flex items-center gap-1.5 whitespace-nowrap">
                Port on this computer
                <input
                  className={portInput}
                  inputMode="numeric"
                  data-testid="server-ssh-listen"
                  value={draft.listenPort || ''}
                  onChange={(e) => setDraft({ ...draft, listenPort: port(e.target.value) })}
                />
              </label>
              <label className="flex items-center gap-1.5 whitespace-nowrap">
                Port teammates use
                <input
                  className={portInput}
                  inputMode="numeric"
                  data-testid="server-ssh-public-port"
                  value={draft.publicPort || ''}
                  onChange={(e) => setDraft({ ...draft, publicPort: port(e.target.value) })}
                />
              </label>
            </div>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                data-testid="server-ssh-upnp"
                checked={draft.upnp}
                onChange={(e) => setDraft({ ...draft, upnp: e.target.checked })}
              />
              Ask the router to forward the port (UPnP)
            </label>
            {!draft.upnp && !draft.publicHost.trim() && (
              <p className="text-xs text-muted">
                Without UPnP, give the address teammates use: your public IP, or a dynamic DNS name
                if it changes.
              </p>
            )}
          </div>
        )}
        {ssh.enabled && router.state !== 'off' && <RouterStatus router={router} ssh={ssh} />}
        {ssh.enabled && (
          <details className="text-xs text-muted" data-testid="server-ssh-manual">
            <summary className="cursor-pointer">Forward the port by hand</summary>
            <ol className="mt-1 flex list-decimal flex-col gap-1 pl-5">
              <li>Open your router’s settings (often http://192.168.1.1 or http://192.168.0.1).</li>
              <li>
                Forward TCP port {ssh.publicPort} to{' '}
                {router.localAddress ? <b>{router.localAddress}</b> : 'this computer'}, port{' '}
                {ssh.listenPort}.
              </li>
              <li>Allow port {ssh.listenPort} in this computer’s firewall, if it has one.</li>
              <li>
                Put your public IP (or a dynamic DNS name) in “Address teammates use”, then send new
                invite codes.
              </li>
            </ol>
          </details>
        )}
        <ErrorText error={error} />
        {note && <p className="text-xs text-muted">{note}</p>}
        {changed && (
          <div>
            <Button type="submit" variant="primary" data-testid="server-ssh-save" disabled={busy}>
              {busy && <Loader2 size={14} className="animate-spin" />}
              Save
            </Button>
          </div>
        )}
      </form>
      {probe && local.setRelay && local.removeRelay && local.checkRelay && (
        <RelaySection local={local} probe={probe} ssh={ssh} onChange={setSsh} />
      )}
    </>
  );
}

/**
 * Through your own VPS: for a server teammates can't reach directly (carrier-grade NAT, no
 * port open at home). Set up once with the VPS account's login, which isn't kept.
 */
function RelaySection({
  local,
  probe,
  ssh,
  onChange,
}: {
  local: LocalServerPlatform;
  probe: Probe;
  ssh: TeammatesSsh;
  onChange(ssh: TeammatesSsh): void;
}) {
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState('');
  const [port, setPort] = useState('22');
  const [username, setUsername] = useState('root');
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [useKey, setUseKey] = useState(false);
  const [password, setPassword] = useState('');
  const [keyPath, setKeyPath] = useState('~/.ssh/id_ed25519');
  /** The last check, for the relay it was made for (none yet: "Checking…"). */
  const [checked, setChecked] = useState<{
    relay: string;
    result: { state: 'connected' } | { state: 'offline'; error: string } | null;
  } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [command, setCommand] = useState<string | null>(null);
  const relay = ssh.relay;
  const relayId = relay ? `${relay.host}:${relay.port}:${relay.remotePort}` : null;

  const check = relayId && checked?.relay === relayId ? checked.result : null;

  const refresh = useCallback(async () => {
    if (!relayId) return;
    setChecked({ relay: relayId, result: (await local.checkRelay!()) ?? null });
  }, [local, relayId]);
  useEffect(() => {
    if (!relayId) return;
    let alive = true;
    const run = () =>
      void local.checkRelay!().then(
        (result) => alive && setChecked({ relay: relayId, result: result ?? null }),
      );
    run();
    // While it's open: every 30 s (each check signs in to the VPS).
    const timer = setInterval(run, 30_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [local, relayId]);

  const act = async (label: string, task: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    setNote(null);
    await task();
    setBusy(null);
  };
  const spinner = (label: string) =>
    busy === label ? <Loader2 size={14} className="animate-spin" /> : null;

  const removed = command && (
    <div
      className="flex flex-col gap-1 rounded bg-hover p-2 text-xs"
      data-testid="server-relay-removed"
    >
      <span>
        The server no longer uses the relay. To take its keys off the VPS too, run this there (as
        the same user):
      </span>
      <code className="font-mono break-all select-all" data-testid="server-relay-command">
        {command}
      </code>
    </div>
  );

  if (relay) {
    const pill =
      check?.state === 'connected'
        ? { label: 'Connected', className: 'bg-green-600/15 text-green-800 dark:text-green-300' }
        : check?.state === 'offline'
          ? { label: 'Offline', className: 'bg-red-600/15 text-red-700 dark:text-red-300' }
          : { label: 'Checking…', className: 'bg-hover text-muted' };
    return (
      <div
        className="flex flex-col gap-2 border-t border-line pt-3 text-sm"
        data-testid="server-relay"
        data-state={check?.state ?? 'checking'}
      >
        <span className="text-xs font-medium text-muted">Through your own VPS</span>
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-xs" data-testid="server-relay-host">
            {relay.user}@{relay.host}
            {relay.port !== 22 && `:${relay.port}`}
          </span>
          <span
            className={cn('rounded-full px-2 py-0.5 text-xs font-medium', pill.className)}
            data-testid="server-relay-state"
          >
            {pill.label}
          </span>
        </div>
        {check?.state === 'offline' && (
          <p className="flex items-start gap-1 text-xs text-red-600">
            <AlertTriangle size={12} className="mt-0.5 shrink-0" /> {check.error}
          </p>
        )}
        <p className="text-xs text-muted">
          Invite codes from Members go through it. The VPS only passes encrypted bytes along: it
          can’t read your pages or sign anyone in.
        </p>
        <div className="flex gap-2">
          <Button
            data-testid="server-relay-check"
            disabled={busy !== null}
            onClick={() => void act('check', refresh)}
          >
            {spinner('check')}
            Check
          </Button>
          <Button
            data-testid="server-relay-remove"
            disabled={busy !== null}
            onClick={() =>
              void act('remove', async () => {
                const result = await local.removeRelay!();
                if ('error' in result) return setError(result.error);
                onChange(result.ok.ssh);
                setCommand(result.ok.command);
                if (!result.ok.applied) setNote('The server takes this when it starts.');
              })
            }
          >
            {spinner('remove')}
            Stop using it
          </Button>
        </div>
        <ErrorText error={error} />
        {note && <p className="text-xs text-muted">{note}</p>}
      </div>
    );
  }

  const portNumber = Number(port);
  const loginOk = host.trim() && username.trim() && portNumber > 0 && portNumber < 65536;
  return (
    <div
      className="flex flex-col gap-2 border-t border-line pt-3 text-sm"
      data-testid="server-relay"
    >
      <span className="text-xs font-medium text-muted">Through your own VPS</span>
      {removed}
      <p className="text-xs text-muted">
        Teammates can’t reach this computer (shared address from your provider, no port open at
        home)? A VPS of yours can pass the connection along. The server keeps a connection out to
        it, so nothing needs to be open here. Needs OpenSSH 7.8 or later there.
      </p>
      {!open ? (
        <Button
          className="self-start"
          data-testid="server-relay-open"
          onClick={() => setOpen(true)}
        >
          Use a VPS…
        </Button>
      ) : (
        <div className="flex flex-col gap-2" data-testid="server-relay-form">
          <div className="grid grid-cols-[1fr_5rem] gap-2">
            <Field label="VPS host">
              <input
                className={input}
                data-testid="server-relay-host-input"
                placeholder="vps.example.com"
                value={host}
                onChange={(e) => {
                  setHost(e.target.value);
                  setFingerprint(null);
                }}
              />
            </Field>
            <Field label="Port">
              <input
                className={input}
                inputMode="numeric"
                data-testid="server-relay-port"
                value={port}
                onChange={(e) => {
                  setPort(e.target.value);
                  setFingerprint(null);
                }}
              />
            </Field>
          </div>
          <Field label="User">
            <input
              className={input}
              data-testid="server-relay-user"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </Field>
          {!fingerprint ? (
            <Button
              className="self-start"
              data-testid="server-relay-probe"
              disabled={!loginOk || busy !== null}
              onClick={() =>
                void act('probe', async () => {
                  const result = await probe(host.trim(), portNumber);
                  if ('error' in result) setError(result.error);
                  else setFingerprint(result.ok.fingerprint);
                })
              }
            >
              {spinner('probe')}
              Connect
            </Button>
          ) : (
            <>
              <div className="flex flex-col gap-1 rounded-md bg-hover p-2 text-xs">
                <span>Its host key:</span>
                <code className="font-mono break-all" data-testid="server-relay-fingerprint">
                  SHA256:{fingerprint}
                </code>
                <span className="text-muted">
                  Check that it’s the VPS’s (on it: ssh-keygen -lf
                  /etc/ssh/ssh_host_ed25519_key.pub). It goes into invite codes, and a different one
                  is refused.
                </span>
              </div>
              <div className="flex gap-4 text-xs">
                <label className="flex items-center gap-1">
                  <input type="radio" checked={!useKey} onChange={() => setUseKey(false)} />
                  Password (once)
                </label>
                <label className="flex items-center gap-1">
                  <input
                    type="radio"
                    data-testid="server-relay-auth-key"
                    checked={useKey}
                    onChange={() => setUseKey(true)}
                  />
                  A key file on this computer
                </label>
              </div>
              {useKey ? (
                <Field label="Private key file">
                  <input
                    className={input}
                    data-testid="server-relay-key-path"
                    value={keyPath}
                    onChange={(e) => setKeyPath(e.target.value)}
                  />
                </Field>
              ) : (
                <Field label="Password">
                  <input
                    className={input}
                    type="password"
                    data-testid="server-relay-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </Field>
              )}
              <p className="text-xs text-muted">
                Used once to add two keys to that account’s authorized_keys, each allowed only to
                pass connections along on one port (no shell). The login isn’t kept.
              </p>
              <Button
                variant="primary"
                className="self-start"
                data-testid="server-relay-setup"
                disabled={busy !== null || (useKey ? !keyPath.trim() : !password)}
                onClick={() =>
                  void act('setup', async () => {
                    const result = await local.setRelay!({
                      host: host.trim(),
                      port: portNumber,
                      username: username.trim(),
                      fingerprint,
                      auth: useKey
                        ? { kind: 'key', path: keyPath.trim() }
                        : { kind: 'password', password },
                    });
                    setPassword('');
                    if ('error' in result) return setError(result.error);
                    setCommand(null);
                    setOpen(false);
                    setFingerprint(null);
                    onChange(result.ok.ssh);
                    if (!result.ok.applied) setNote('The server takes this when it starts.');
                  })
                }
              >
                {spinner('setup')}
                {busy === 'setup' ? 'Setting up and trying it…' : 'Set up the relay'}
              </Button>
            </>
          )}
        </div>
      )}
      <ErrorText error={error} />
      {note && <p className="text-xs text-muted">{note}</p>}
    </div>
  );
}

function RouterStatus({ router, ssh }: { router: TeammatesSsh['router']; ssh: TeammatesSsh }) {
  if (router.state === 'mapping') {
    return (
      <p className="flex items-center gap-1 text-xs text-muted" data-testid="server-ssh-router">
        <Loader2 size={12} className="animate-spin" /> Asking the router…
      </p>
    );
  }
  const unreachable =
    router.kind === 'cgnat'
      ? `The router’s outside address (${router.externalAddress}) is shared by your internet provider (carrier-grade NAT), so the internet can’t reach it. Ask your provider for a public IP, or use a VPS of your own as a relay.`
      : router.kind === 'private'
        ? `The router’s outside address (${router.externalAddress}) is private: there’s another router in front of it. Forward the port on that one too, or use a VPS of your own as a relay.`
        : null;
  return (
    <div
      className="flex flex-col gap-1 rounded bg-hover p-2 text-xs"
      data-testid="server-ssh-router"
      data-state={router.state}
    >
      {router.state === 'mapped' ? (
        <span className="flex items-center gap-1">
          <Check size={12} className="text-green-600" /> The router forwards port {ssh.publicPort}{' '}
          to this computer
          {router.externalAddress && router.kind === 'public'
            ? `; teammates reach it at ${router.externalAddress}.`
            : '.'}
        </span>
      ) : (
        <span className="flex items-start gap-1 text-red-600">
          <AlertTriangle size={12} className="mt-0.5 shrink-0" /> {router.error}
        </span>
      )}
      {unreachable && (
        <span className="flex items-start gap-1 text-amber-700 dark:text-amber-400">
          <AlertTriangle size={12} className="mt-0.5 shrink-0" /> {unreachable}
        </span>
      )}
    </div>
  );
}

const SETUP_STEPS: { step: LocalServerProgress['step']; label: string }[] = [
  { step: 'docker', label: 'Get Docker ready' },
  { step: 'download', label: 'Download the server' },
  { step: 'start', label: 'Start it' },
  { step: 'ready', label: 'Wait until it answers' },
];

/** The built-in server (Windows, macOS): no Docker; the app downloads its database once. */
const BUILTIN_STEPS: typeof SETUP_STEPS = [
  { step: 'docker', label: 'Get its folder ready' },
  { step: 'download', label: 'Download the database (once)' },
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

  const builtin = info?.engine === 'builtin';
  const steps = builtin ? BUILTIN_STEPS : SETUP_STEPS;
  const current = steps.findIndex((s) => s.step === progress?.step);
  return (
    <div
      className="flex flex-col gap-3 border-t border-line pt-4"
      data-testid="local-server"
      data-docker={info?.docker}
      data-engine={info?.engine ?? 'docker'}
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
          ) : builtin ? (
            <span className="text-xs text-muted">
              Run one on this computer, inside Workspace: nothing else to install. Workspace
              downloads its database once, starts it, and starts it whenever Workspace opens. Your
              apps and browser here reach it at http://localhost.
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
          {steps.map((s, i) => (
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

function TransferRow({ item, now }: { item: TransferItem; now: number }) {
  const done = percent(item);
  const Arrow = item.direction === 'up' ? ArrowUp : ArrowDown;
  return (
    <li
      className="flex flex-col gap-1"
      data-testid="sync-transfer"
      data-state={item.state}
      data-direction={item.direction}
    >
      <div className="flex items-center gap-2 text-sm">
        <Arrow size={14} className="shrink-0 text-muted" aria-hidden />
        <span className="sr-only">{item.direction === 'up' ? 'Sending' : 'Receiving'}</span>
        <span className="min-w-0 flex-1 truncate">{item.name}</span>
        <span className="shrink-0 text-xs text-muted">
          {item.state === 'active'
            ? item.size
              ? `${bytes(item.done)} of ${bytes(item.size)}`
              : bytes(item.done)
            : item.size
              ? bytes(item.size)
              : ''}
        </span>
      </div>
      {item.state === 'active' && (
        <div
          className="h-1 overflow-hidden rounded bg-hover"
          role="progressbar"
          aria-label={item.name}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={done ?? undefined}
        >
          <div
            className={cn('h-full bg-accent', done === null && 'w-1/3 animate-pulse')}
            style={done === null ? undefined : { width: `${done}%` }}
          />
        </div>
      )}
      {item.state === 'retrying' && (
        <span className="text-xs text-muted">
          {item.error ?? 'Failed'}
          {item.retryAt && item.retryAt > now
            ? ` · tries again in ${Math.ceil((item.retryAt - now) / 1000)} s`
            : ''}
        </span>
      )}
    </li>
  );
}

/**
 * The file queue: what's moving now, what's next, and what failed and waits to try again.
 * Changes go before any file; a file being opened goes before the rest.
 */
function Transfers({
  sync,
  transfers,
  now,
}: {
  sync: SyncPlatform;
  transfers: TransfersInfo;
  now: number;
}) {
  const { active, next, retrying, queued } = transfers;
  if (active.length === 0 && queued.up + queued.down === 0) return null;
  return (
    <section
      className="flex flex-col gap-2 rounded-lg border border-line p-3"
      data-testid="sync-transfers"
      aria-label="File queue"
    >
      <div className="flex items-center gap-2">
        <span className="flex-1 text-sm font-medium">File queue</span>
        <span className="text-xs text-muted" data-testid="sync-transfers-counts">
          {queued.up} to send · {queued.down} to receive
        </span>
      </div>
      <p className="text-xs text-muted">
        Changes go first, then files in the order they were added. A file you open goes ahead of the
        rest.
      </p>
      {active.length > 0 && (
        <ul className="flex flex-col gap-2" aria-label="Moving now">
          {active.map((item) => (
            <TransferRow key={`${item.direction}:${item.key}`} item={item} now={now} />
          ))}
        </ul>
      )}
      {next.length > 0 && (
        <>
          <span className="text-xs font-medium text-muted">Next</span>
          <ol className="flex flex-col gap-1" aria-label="Next in line">
            {next.map((item) => (
              <TransferRow key={`${item.direction}:${item.key}`} item={item} now={now} />
            ))}
          </ol>
        </>
      )}
      {retrying.length > 0 && (
        <>
          <div className="flex items-center gap-2">
            <span className="flex-1 text-xs font-medium text-muted">Waiting to try again</span>
            <Button data-testid="sync-transfers-retry" onClick={() => sync.retry()}>
              <RotateCw size={14} /> Try again now
            </Button>
          </div>
          <ul className="flex flex-col gap-1" aria-label="Waiting to try again">
            {retrying.map((item) => (
              <TransferRow key={`${item.direction}:${item.key}`} item={item} now={now} />
            ))}
          </ul>
        </>
      )}
    </section>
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
      {info.transfers && <Transfers sync={sync} transfers={info.transfers} now={now} />}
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
