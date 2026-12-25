import { Button, cn } from '@workspace/ui';
import { Cloud, KeyRound, Loader2, Plus } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import {
  ApiError,
  api,
  nextAfterSignIn,
  type InviteInfo,
  type Me,
  type RemoteWorkspace,
  type ServerInfo,
} from './api';
import { apiBase, chooseServer, isAppBuild, normalizeServer, saveSession } from './transport';

const input =
  'h-9 w-full rounded-md border border-line bg-transparent px-2.5 text-sm text-fg outline-none placeholder:text-faint focus:border-accent';

/** A centered card on the page (sign-in, workspace picker). */
export function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="flex min-h-screen items-start justify-center bg-sidebar px-4 pt-[12vh] text-fg">
      <div className="w-full max-w-sm rounded-xl bg-surface p-6 shadow-menu">
        <div className="mb-5 flex items-center gap-2">
          <span className="flex size-7 items-center justify-center rounded bg-active text-sm font-semibold">
            W
          </span>
          <h1 className="text-lg font-semibold">{title}</h1>
        </div>
        {children}
      </div>
    </main>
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
  return error ? (
    <p role="alert" className="text-sm text-danger" data-testid="auth-error">
      {error}
    </p>
  ) : null;
}

/**
 * Sign in, or create an account (the first one on a new server becomes its admin).
 * From an invite link, it's for the invited address, with the invite filled in.
 */
/** A name for this phone in the server's list of sign-ins. */
function deviceName(): string {
  const ua = navigator.userAgent;
  if (/iPad/.test(ua)) return 'iPad';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/Android/.test(ua)) return 'Android phone';
  return 'Phone';
}

/** How long Connect waits for the server to answer. */
const CONNECT_TIMEOUT_MS = 10_000;

/**
 * The phone apps' first screen: which server to connect to. Checks it answers like a
 * Workspace server before going on to sign in.
 */
export function ConnectServer({ onConnected }: { onConnected(): void }) {
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const server = normalizeServer(address);
      // A request that never answers (a wrong address that swallows packets, a network that's
      // waking up) shouldn't leave Connect spinning: give up after a while and say so.
      const response = await fetch(`${server}/api/auth/config`, {
        credentials: 'omit',
        signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS),
      }).catch(() => null);
      const config = response?.ok
        ? ((await response.json().catch(() => null)) as { signup?: unknown } | null)
        : null;
      if (!config || !('signup' in config)) {
        throw new Error(`No Workspace server answered at ${server}. Check the address.`);
      }
      chooseServer(server);
      onConnected();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="Connect to your server">
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => void submit(e)}
        data-testid="connect-server"
      >
        <p className="text-sm text-muted">
          The address of your Workspace server, the one you open in a browser.
        </p>
        <Field label="Server address">
          <input
            className={input}
            name="server"
            type="text"
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            placeholder="notes.example.com"
            autoFocus
            value={address}
            onChange={(e) => setAddress(e.target.value)}
          />
        </Field>
        <ErrorText error={error} />
        <Button
          variant="primary"
          type="submit"
          className="h-9 justify-center"
          disabled={busy || !address.trim()}
        >
          {busy && <Loader2 size={14} className="animate-spin" />}
          Connect
        </Button>
      </form>
    </Card>
  );
}

export function SignIn({
  onSignedIn,
  onChangeServer,
  invited,
}: {
  onSignedIn(): void;
  /** The phone apps: back to choosing a server. */
  onChangeServer?(): void;
  invited?: { token: string; email: string; title: string; intro: ReactNode };
}) {
  const [info, setInfo] = useState<ServerInfo | null>(null);
  const [create, setCreate] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState(invited?.email ?? '');
  const [password, setPassword] = useState('');
  const [invite, setInvite] = useState(
    () => invited?.token ?? new URLSearchParams(location.search).get('invite') ?? '',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void api<ServerInfo>('GET', '/api/auth/config').then(
      (next) => {
        setInfo(next);
        if (next.needsSetup || invite) setCreate(true);
      },
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      // The phone apps sign in with a token, kept by the app (transport.ts).
      const app = isAppBuild();
      const client = app ? { client: 'mobile', deviceName: deviceName() } : {};
      const result = create
        ? await api<{ token?: string }>('POST', '/api/auth/signup', {
            email,
            name,
            password,
            ...(invite ? { invite } : {}),
            ...client,
          })
        : await api<{ token?: string }>('POST', '/api/auth/login', { email, password, ...client });
      if (app && result.token) await saveSession({ server: apiBase(), token: result.token });
      onSignedIn();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!info) {
    return (
      <Card title="Workspace">
        {error ? <ErrorText error={error} /> : <Loader2 className="animate-spin text-muted" />}
      </Card>
    );
  }
  const canCreate = info.needsSetup || info.signup !== 'disabled' || !!invited;
  return (
    <Card title={invited?.title ?? (create ? 'Create your account' : 'Sign in')}>
      {isAppBuild() && onChangeServer && (
        <p className="-mt-2 mb-3 text-sm text-muted">
          {new URL(apiBase()).host} ·{' '}
          <button type="button" className="text-accent hover:underline" onClick={onChangeServer}>
            Change server
          </button>
          {apiBase().startsWith('http://') && (
            <span className="mt-1 block text-xs text-danger" data-testid="unencrypted-server">
              Not encrypted (http://): use this server only on a network you trust.
            </span>
          )}
        </p>
      )}
      <form className="flex flex-col gap-3" onSubmit={(e) => void submit(e)} data-testid="sign-in">
        {invited?.intro}
        {info.needsSetup && (
          <p className="text-sm text-muted">A new server: the first account becomes its admin.</p>
        )}
        {create && (
          <Field label="Name">
            <input
              className={input}
              value={name}
              onChange={(e) => setName(e.target.value)}
              name="name"
              autoFocus
            />
          </Field>
        )}
        <Field label="Email">
          <input
            className={input}
            type="email"
            name="email"
            autoComplete="email"
            autoFocus={!create}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </Field>
        <Field label="Password">
          <input
            className={input}
            type="password"
            name="password"
            autoComplete={create ? 'new-password' : 'current-password'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        {create && info.signup === 'invite' && !info.needsSetup && !invited && (
          <Field label="Invite code">
            <input
              className={input}
              name="invite"
              value={invite}
              onChange={(e) => setInvite(e.target.value)}
            />
          </Field>
        )}
        <ErrorText error={error} />
        <Button
          variant="primary"
          type="submit"
          className="h-9 justify-center"
          disabled={busy || !email || !password || (create && !name.trim())}
        >
          {busy && <Loader2 size={14} className="animate-spin" />}
          {create ? 'Create account' : 'Sign in'}
        </Button>
        {/* Single sign-on comes back to a browser; not yet to the phone apps. */}
        {info.providers.length > 0 && !isAppBuild() && (
          <div className="flex flex-col gap-2 border-t border-line pt-3">
            {info.providers.map((p) => (
              <a
                key={p.id}
                href={`/api/auth/oidc/${encodeURIComponent(p.id)}/start?client=web${invite ? `&invite=${encodeURIComponent(invite)}` : ''}${nextAfterSignIn() ? `&next=${encodeURIComponent(nextAfterSignIn()!)}` : ''}`}
                className="flex h-9 items-center justify-center gap-2 rounded-md border border-line text-sm font-medium hover:bg-hover"
              >
                <KeyRound size={14} /> Continue with {p.name}
              </a>
            ))}
          </div>
        )}
        {canCreate && !info.needsSetup && (
          <button
            type="button"
            className="text-sm text-accent hover:underline"
            onClick={() => {
              setCreate(!create);
              setError(null);
            }}
          >
            {create ? 'I have an account' : 'Create an account'}
          </button>
        )}
      </form>
    </Card>
  );
}

/** Choose (or create) the workspace to open. */
export function WorkspacePicker({
  onOpen,
  onSignOut,
  email,
}: {
  onOpen(workspace: RemoteWorkspace): void;
  onSignOut(): void;
  email: string;
}) {
  const [list, setList] = useState<RemoteWorkspace[] | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api<{ workspaces: RemoteWorkspace[] }>('GET', '/api/workspaces').then(
      (r) => setList(r.workspaces),
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  }, []);
  const create = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const { workspace } = await api<{ workspace: RemoteWorkspace }>('POST', '/api/workspaces', {
        name: name.trim(),
      });
      onOpen(workspace);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  return (
    <Card title="Choose a workspace">
      <div className="flex flex-col gap-3" data-testid="workspace-picker">
        <p className="text-sm text-muted">Signed in as {email}.</p>
        {list === null && !error && <Loader2 className="animate-spin text-muted" />}
        {list && list.length > 0 && (
          <ul className="flex flex-col gap-1">
            {list.map((w) => (
              <li key={w.id}>
                <button
                  type="button"
                  onClick={() => onOpen(w)}
                  className="flex h-10 w-full items-center gap-2 rounded-md border border-line px-3 text-left text-sm hover:bg-hover"
                >
                  <Cloud size={14} className="text-muted" />
                  <span className="flex-1 truncate font-medium">{w.name}</span>
                  <span className="text-xs text-faint">{w.role}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {list && list.length === 0 && (
          <p className="text-sm text-muted">
            No workspaces yet. Create one, or upload one from the desktop app (Sync).
          </p>
        )}
        <form className="flex gap-2" onSubmit={(e) => void create(e)}>
          <input
            className={cn(input, 'flex-1')}
            placeholder="New workspace name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            name="workspace-name"
          />
          <Button variant="primary" type="submit" className="h-9" disabled={busy || !name.trim()}>
            <Plus size={14} /> Create
          </Button>
        </form>
        <ErrorText error={error} />
        <button
          type="button"
          className="self-start text-sm text-muted hover:underline"
          onClick={onSignOut}
        >
          Sign out
        </button>
      </div>
    </Card>
  );
}

const ROLE_NAMES = { admin: 'an admin', member: 'an editor', guest: 'a guest' } as const;
const ACCESS_NAMES = { edit: 'an editor', comment: 'a commenter', view: 'a viewer' } as const;

/**
 * An invite link (`/invite/<token>`): who invited you where. Signed out, you sign in or
 * create the account for the invited address; signed in as that address, you join.
 */
export function InviteScreen({
  token,
  invite,
  user,
  onSignedIn,
  onSignOut,
}: {
  token: string;
  /** Null: no such invite. */
  invite: InviteInfo | null;
  user: Me | null;
  onSignedIn(): void;
  onSignOut(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!invite) {
    return (
      <Card title="Invite not found">
        <p className="text-sm text-muted">
          This invite link isn’t valid. Check that you have the whole link, or ask for a new one.
        </p>
      </Card>
    );
  }
  const intro = (
    <p className="text-sm text-muted" data-testid="invite-intro">
      {invite.invitedBy ?? 'Someone'} invited <strong className="text-fg">{invite.email}</strong> to
      join <strong className="text-fg">{invite.workspace}</strong> as{' '}
      {invite.role === 'member' ? ACCESS_NAMES[invite.access ?? 'edit'] : ROLE_NAMES[invite.role]}.
    </p>
  );
  const title = `Join ${invite.workspace}`;
  const usedHere = invite.status === 'accepted' && user?.email === invite.email;
  if (invite.status !== 'valid' && !usedHere) {
    return (
      <Card title={title}>
        <p className="text-sm text-muted" data-testid="invite-status">
          {invite.status === 'expired'
            ? 'This invite has expired. Ask whoever invited you for a new one.'
            : invite.status === 'revoked'
              ? 'This invite was withdrawn.'
              : 'This invite has already been used.'}
        </p>
      </Card>
    );
  }
  if (!user) {
    // Signed in (or signed up) from the invite: join right away.
    const signedIn = () => {
      api<{ workspace: RemoteWorkspace }>(
        'POST',
        `/api/invites/${encodeURIComponent(token)}/accept`,
        {},
      ).then(
        ({ workspace }) => location.assign(`/w/${workspace.id}`),
        () => onSignedIn(),
      );
    };
    return <SignIn onSignedIn={signedIn} invited={{ token, email: invite.email, title, intro }} />;
  }
  if (user.email !== invite.email) {
    return (
      <Card title={title}>
        <div className="flex flex-col gap-3">
          {intro}
          <p className="text-sm text-danger" data-testid="invite-wrong-account">
            You’re signed in as {user.email}. Sign out, then open the link again to join as{' '}
            {invite.email}.
          </p>
          <Button className="h-9 justify-center" onClick={onSignOut}>
            Sign out
          </Button>
        </div>
      </Card>
    );
  }
  const join = async () => {
    setBusy(true);
    setError(null);
    try {
      const { workspace } = await api<{ workspace: RemoteWorkspace }>(
        'POST',
        `/api/invites/${encodeURIComponent(token)}/accept`,
        {},
      );
      location.assign(`/w/${workspace.id}`);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
      setBusy(false);
    }
  };
  return (
    <Card title={title}>
      <div className="flex flex-col gap-3">
        {intro}
        <ErrorText error={error} />
        <Button
          variant="primary"
          className="h-9 justify-center"
          disabled={busy}
          onClick={() => void join()}
        >
          {busy && <Loader2 size={14} className="animate-spin" />}
          Join {invite.workspace}
        </Button>
      </div>
    </Card>
  );
}

/** What a share link opens, as the server tells it before signing in. */
export interface ShareLinkInfo {
  workspace: { name: string };
  page: { title: string };
  role: 'view' | 'comment' | 'edit';
}

const LINK_ROLES = { view: 'view it', comment: 'comment on it', edit: 'edit it' } as const;

/**
 * A share link (`/s/<token>`, Phase 8 N8): a page opened to anyone with the link who signs
 * in. Signed out, you sign in or create an account; then you open it (joining its workspace
 * as a guest, with the link's role on that page).
 */
export function ShareLinkScreen({
  token,
  link,
  problem,
  user,
}: {
  token: string;
  link: ShareLinkInfo | null;
  /** Why the link can't be used (not found, expired). */
  problem: string | null;
  user: Me | null;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!link) {
    return (
      <Card title="Link not found">
        <p className="text-sm text-muted" data-testid="share-link-problem">
          {problem ?? 'This link isn’t valid.'} Ask whoever sent it for a new one.
        </p>
      </Card>
    );
  }
  const title = `Open “${link.page.title || 'Untitled'}”`;
  const intro = (
    <p className="text-sm text-muted" data-testid="share-link-intro">
      Someone in <strong className="text-fg">{link.workspace.name}</strong> shared{' '}
      <strong className="text-fg">{link.page.title || 'Untitled'}</strong> with anyone who has the
      link. Sign in to {LINK_ROLES[link.role]}.
    </p>
  );
  const open = async () => {
    setBusy(true);
    setError(null);
    try {
      const { workspaceId, pageId } = await api<{ workspaceId: string; pageId: string }>(
        'POST',
        `/api/links/${encodeURIComponent(token)}/accept`,
        {},
      );
      location.assign(`/w/${workspaceId}#page=${encodeURIComponent(pageId)}`);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
      setBusy(false);
    }
  };
  if (!user) {
    return <SignIn onSignedIn={() => void open()} invited={{ token, email: '', title, intro }} />;
  }
  return (
    <Card title={title}>
      <div className="flex flex-col gap-3">
        {intro}
        <p className="text-sm text-muted">Signed in as {user.email}.</p>
        <Button
          variant="primary"
          className="h-9 justify-center"
          disabled={busy}
          onClick={() => void open()}
        >
          Open page
        </Button>
        {error && <ErrorText error={error} />}
      </div>
    </Card>
  );
}

/** A published page visitors may copy, as the server tells it. */
export interface DuplicateInfo {
  title: string;
  includeSubpages: boolean;
}

/**
 * Duplicating a published page (`/d/<slug>`, Phase 8 #35): signed out, you sign in (or create
 * an account where the server allows it); then you choose one of your workspaces, and the
 * page (with its published sub-pages) is copied into your private pages there.
 */
export function DuplicateScreen({
  slug,
  info,
  user,
  onSignedIn,
}: {
  slug: string;
  info: DuplicateInfo | null;
  user: Me | null;
  onSignedIn(): void;
}) {
  const [workspaces, setWorkspaces] = useState<RemoteWorkspace[] | null>(null);
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!user || !info) return;
    void api<{ workspaces: RemoteWorkspace[] }>('GET', '/api/workspaces').then(
      ({ workspaces: list }) => {
        const usable = list.filter((w) => w.role !== 'guest');
        setWorkspaces(usable);
        setTarget((t) => t || usable[0]?.id || '');
      },
      (e: unknown) => setError(e instanceof ApiError ? e.message : String(e)),
    );
  }, [user, info]);
  if (!info) {
    return (
      <Card title="Can’t duplicate this page">
        <p className="text-sm text-muted" data-testid="duplicate-problem">
          This page isn’t published, or its publisher doesn’t allow copies.
        </p>
      </Card>
    );
  }
  const name = info.title || 'Untitled';
  const title = `Duplicate “${name}”`;
  const intro = (
    <p className="text-sm text-muted" data-testid="duplicate-intro">
      A copy of <strong className="text-fg">{name}</strong>
      {info.includeSubpages ? ' and its sub-pages' : ''} goes to your private pages in a workspace
      of yours, to change as you like.
    </p>
  );
  if (!user) {
    return <SignIn onSignedIn={onSignedIn} invited={{ token: '', email: '', title, intro }} />;
  }
  const duplicate = async () => {
    setBusy(true);
    setError(null);
    try {
      const { workspaceId, pageId } = await api<{ workspaceId: string; pageId: string }>(
        'POST',
        `/api/published/${encodeURIComponent(slug)}/duplicate`,
        { to: target },
      );
      location.assign(`/w/${workspaceId}#page=${encodeURIComponent(pageId)}`);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
      setBusy(false);
    }
  };
  return (
    <Card title={title}>
      <div className="flex flex-col gap-3">
        {intro}
        {workspaces && workspaces.length === 0 ? (
          <p className="text-sm text-muted">
            You’re not a member of a workspace here yet: create one first, then come back.
          </p>
        ) : (
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">Into</span>
            <select
              aria-label="Workspace"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              className={input}
              disabled={!workspaces}
            >
              {(workspaces ?? []).map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <p className="text-sm text-muted">Signed in as {user.email}.</p>
        <Button
          variant="primary"
          className="h-9 justify-center"
          disabled={busy || !target}
          onClick={() => void duplicate()}
        >
          {busy ? 'Duplicating…' : 'Duplicate'}
        </Button>
        {error && <ErrorText error={error} />}
      </div>
    </Card>
  );
}
