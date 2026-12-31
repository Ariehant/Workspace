/**
 * Mail in the Inbox: one's Gmail and Outlook accounts (connected in Settings → Integrations,
 * never here), every account's inbox at once or one at a time, each thread marked with the
 * account it's in. Read, reply (or reply to everyone), write a new message from any account,
 * archive, and mark read or unread. Adding or removing an account goes to Integrations.
 *
 * A message's HTML is shown in a sandboxed frame: no scripts, no forms, and pictures from the
 * web only when asked (they tell the sender the mail was opened).
 */
import { catalogApp, formatDateTime, formatShortDay } from '@workspace/core';
import { Button, IconButton, cn } from '@workspace/ui';
import {
  Archive,
  ArrowLeft,
  ChevronsRight,
  Inbox,
  Loader2,
  Mail,
  MailOpen,
  PenSquare,
  Plus,
  RefreshCw,
  Reply,
  ReplyAll,
  Search,
  Send,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { IntegrationTile } from './integration-tile';
import type { ChromeProps } from './page-view';
import { openSettings } from './settings/open';
import type {
  MailAccountInfo,
  MailAccounts,
  MailAddress,
  MailThread,
  MailThreadPage,
  MailThreadSummary,
  TeamApi,
} from './team';
import { keyLabel } from './keys';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const field =
  'h-8 min-w-0 rounded border border-line bg-transparent px-2 text-sm text-fg outline-none focus:border-accent';

/** What the Mail screen opens on: an inbox (`all` or an account), and maybe a thread. */
export interface MailFocus {
  account: string;
  open?: { account: string; id: string };
}

/** Where accounts are added and removed. */
export const manageMailAccounts = () => openSettings('integrations');

/** Each account's colour, so its threads can be told apart in the unified view. */
const ACCOUNT_COLORS = [
  '#2f80ed',
  '#eb5757',
  '#27ae60',
  '#f2994a',
  '#9b51e0',
  '#00a3a3',
  '#d9468f',
  '#8d6e63',
];
export const accountColor = (accounts: MailAccountInfo[], id: string) =>
  ACCOUNT_COLORS[
    Math.max(
      0,
      accounts.findIndex((a) => a.id === id),
    ) % ACCOUNT_COLORS.length
  ]!;

const who = (a: MailAddress) => a.name || a.email;
const whoList = (list: MailAddress[]) => list.map(who).join(', ');

/** Today: the time; else the day. */
function when(iso: string): string {
  const date = new Date(iso);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
  return formatShortDay(date);
}

/** One's accounts, read again when the window comes back (after adding one in a browser). */
export function useMailAccounts(team: TeamApi | null): {
  data: MailAccounts | null;
  error: string | null;
  reload(): void;
} {
  const [data, setData] = useState<MailAccounts | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    if (!team) return;
    team.mailAccounts().then(
      (r) => {
        setData(r);
        setError(null);
      },
      (e: unknown) => setError(errorText(e)),
    );
  }, [team]);
  useEffect(() => {
    reload();
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, [reload]);
  return { data, error, reload };
}

/**
 * The account's dot and app logo: which inbox a thread is in. `decorative` where its email is
 * written beside it already (screen readers then hear it once).
 */
export function AccountMark({
  accounts,
  account,
  withEmail = false,
  decorative = false,
}: {
  accounts: MailAccountInfo[];
  account: string;
  withEmail?: boolean;
  decorative?: boolean;
}) {
  const a = accounts.find((x) => x.id === account);
  if (!a) return null;
  return (
    <span
      className="inline-flex min-w-0 items-center gap-1"
      title={a.email}
      aria-hidden={decorative || undefined}
      data-testid="mail-account-mark"
    >
      <span
        className="size-2 shrink-0 rounded-full"
        style={{ background: accountColor(accounts, a.id) }}
        aria-hidden
      />
      <IntegrationTile app={catalogApp(a.provider)} name={a.appName} size={14} />
      {withEmail ? (
        <span className="truncate">{a.email}</span>
      ) : (
        !decorative && <span className="sr-only">{a.email}</span>
      )}
    </span>
  );
}

/** No accounts yet: they're connected in Integrations. */
function NoAccounts({ apps }: { apps: MailAccounts['apps'] }) {
  return (
    <div
      className="mx-auto flex max-w-md flex-col items-center gap-3 p-10 text-center"
      data-testid="mail-empty"
    >
      <Mail size={28} className="text-faint" aria-hidden />
      <h2 className="text-lg font-semibold">Bring your mail into the Inbox</h2>
      <p className="text-sm text-muted">
        {apps.length
          ? 'Connect your Gmail or Outlook accounts in Settings → Integrations, as many as you like. Their mail shows here, together or one at a time.'
          : 'Owners and admins turn on Gmail or Outlook in Settings → Integrations; then each person connects their own accounts there.'}
      </p>
      <Button variant="primary" onClick={manageMailAccounts}>
        <Plus size={14} /> {apps.length ? 'Connect an account' : 'Open Integrations'}
      </Button>
    </div>
  );
}

/** A message's HTML: sandboxed (no scripts or forms), links opening outside, sized to fit. */
function MailBody({ html }: { html: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [images, setImages] = useState(false);
  const remote = /<img[^>]+src=["']?https?:/i.test(html) || /url\(\s*["']?https?:/i.test(html);
  const doc = useMemo(
    () =>
      `<!doctype html><html><head><meta charset="utf-8">` +
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src ${images ? 'https: data:' : 'data:'}">` +
      `<style>html,body{margin:0;background:#fff;color:#1f2328;font:14px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{max-width:100%}</style>` +
      `</head><body>${html}</body></html>`,
    [html, images],
  );
  const fit = () => {
    const d = frame.current?.contentDocument;
    if (!d) return;
    // Links open in a new tab (the desktop app: the browser), never inside the frame.
    for (const a of Array.from(d.querySelectorAll('a[href]'))) {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
    }
    frame.current!.style.height = `${Math.min(d.documentElement.scrollHeight + 4, 4000)}px`;
  };
  return (
    <div className="flex flex-col gap-1">
      {remote && !images && (
        <button
          type="button"
          className="self-start text-xs text-accent hover:underline"
          onClick={() => setImages(true)}
        >
          Show pictures from the web
        </button>
      )}
      <iframe
        ref={frame}
        title="Message"
        // No scripts or forms; same origin only so the frame's height can be read.
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        srcDoc={doc}
        onLoad={fit}
        className="w-full rounded border border-line bg-white"
        style={{ height: 120 }}
        data-testid="mail-html"
      />
    </div>
  );
}

function MessageView({
  m,
  open,
  onToggle,
}: {
  m: MailThread['messages'][number];
  open: boolean;
  onToggle(): void;
}) {
  return (
    <article className="flex flex-col gap-2 border-b border-line py-3" data-testid="mail-message">
      <button type="button" className="flex items-baseline gap-2 text-left" onClick={onToggle}>
        <span className="min-w-0 flex-1 truncate text-sm">
          <span className="font-medium">{who(m.from)}</span>{' '}
          <span className="text-xs text-faint">&lt;{m.from.email}&gt;</span>
        </span>
        <span className="shrink-0 text-xs text-faint">{formatDateTime(Date.parse(m.date))}</span>
      </button>
      {open ? (
        <>
          <div className="text-xs text-faint">
            To {whoList(m.to) || '—'}
            {m.cc.length > 0 && <> · Cc {whoList(m.cc)}</>}
          </div>
          {m.html ? (
            <MailBody html={m.html} />
          ) : (
            <div className="text-sm whitespace-pre-wrap">{m.text}</div>
          )}
        </>
      ) : (
        <div className="truncate text-xs text-muted">{(m.text ?? '').slice(0, 200)}</div>
      )}
    </article>
  );
}

/** A conversation, with reply. */
function Reader({
  team,
  accounts,
  open: target,
  onClose,
  onChanged,
}: {
  team: TeamApi;
  accounts: MailAccountInfo[];
  open: { account: string; id: string };
  onClose(): void;
  onChanged(change: { archived?: boolean; unread?: boolean }): void;
}) {
  const [thread, setThread] = useState<MailThread | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [reply, setReply] = useState<{ all: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // Shown afresh for each thread (the reader is keyed by it); read again after a reply.
  const load = useCallback(() => {
    team.mailThread(target.account, target.id).then(
      (r) => {
        setThread(r.thread);
        // The latest message, and any unread ones, open.
        setExpanded(
          new Set([
            r.thread.messages.at(-1)?.id ?? '',
            ...r.thread.messages.filter((m) => m.unread).map((m) => m.id),
          ]),
        );
        if (r.thread.messages.some((m) => m.unread)) {
          void team
            .mailMarkRead(target.account, target.id, true)
            .then(() => onChanged({ unread: false }));
        }
      },
      (e: unknown) => setError(errorText(e)),
    );
    // onChanged is the list's; reading again only for another thread.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [team, target.account, target.id]);
  useEffect(() => load(), [load]);

  const act = async (work: () => Promise<unknown>, after: () => void) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      after();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const account = accounts.find((a) => a.id === target.account);
  return (
    <section
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      aria-label="Conversation"
      data-testid="mail-reader"
    >
      <div className="flex items-center gap-1 border-b border-line px-3 py-1.5">
        <IconButton label="Close" onClick={onClose}>
          <X size={16} />
        </IconButton>
        <span className="flex-1" />
        <Button
          disabled={!thread || busy}
          onClick={() => setReply({ all: false, text: '' })}
          aria-label="Reply"
        >
          <Reply size={14} /> Reply
        </Button>
        <Button
          disabled={!thread || busy}
          onClick={() => setReply({ all: true, text: '' })}
          aria-label="Reply to all"
        >
          <ReplyAll size={14} /> Reply all
        </Button>
        <IconButton
          label="Mark as unread"
          disabled={!thread || busy}
          onClick={() =>
            void act(
              () => team.mailMarkRead(target.account, target.id, false),
              () => {
                onChanged({ unread: true });
                onClose();
              },
            )
          }
        >
          <MailOpen size={16} />
        </IconButton>
        <IconButton
          label="Archive"
          disabled={!thread || busy}
          onClick={() =>
            void act(
              () => team.mailArchive(target.account, target.id),
              () => {
                onChanged({ archived: true });
                onClose();
              },
            )
          }
        >
          <Archive size={16} />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-10">
        {error && (
          <p role="alert" className="mt-4 text-sm text-danger">
            {error}
          </p>
        )}
        {!thread && !error && <Loader2 size={16} className="mt-6 animate-spin text-muted" />}
        {thread && (
          <>
            <h2 className="mt-4 text-xl font-semibold" data-testid="mail-subject">
              {thread.subject || '(no subject)'}
            </h2>
            {account && (
              <div className="mt-1 text-xs text-muted">
                In <AccountMark accounts={accounts} account={account.id} withEmail />
              </div>
            )}
            <div className="mt-2">
              {thread.messages.map((m) => (
                <MessageView
                  key={m.id}
                  m={m}
                  open={expanded.has(m.id)}
                  onToggle={() =>
                    setExpanded((s) => {
                      const next = new Set(s);
                      if (next.has(m.id)) next.delete(m.id);
                      else next.add(m.id);
                      return next;
                    })
                  }
                />
              ))}
            </div>
            {reply && (
              <form
                className="mt-4 flex flex-col gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!reply.text.trim()) return;
                  void act(
                    () => team.mailReply(target.account, target.id, reply.text, reply.all),
                    () => {
                      setReply(null);
                      load();
                    },
                  );
                }}
              >
                <span className="text-xs text-muted">
                  {reply.all ? 'Reply to everyone' : 'Reply'} from {account?.email}
                </span>
                <textarea
                  aria-label="Your reply"
                  autoFocus
                  rows={6}
                  value={reply.text}
                  onChange={(e) => setReply({ ...reply, text: e.target.value })}
                  className="rounded border border-line bg-transparent p-2 text-sm outline-none focus:border-accent"
                />
                <div className="flex gap-2">
                  <Button type="submit" variant="primary" disabled={busy || !reply.text.trim()}>
                    <Send size={14} /> Send
                  </Button>
                  <Button type="button" onClick={() => setReply(null)}>
                    Cancel
                  </Button>
                </div>
              </form>
            )}
          </>
        )}
      </div>
    </section>
  );
}

/** A new message, from one of one's accounts. */
function Compose({
  team,
  accounts,
  from: initialFrom,
  onClose,
}: {
  team: TeamApi;
  accounts: MailAccountInfo[];
  from: string;
  onClose(sent: boolean): void;
}) {
  const [from, setFrom] = useState(initialFrom);
  const [to, setTo] = useState('');
  const [cc, setCc] = useState('');
  const [subject, setSubject] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="flex min-h-0 flex-1 flex-col gap-2 p-4"
      aria-label="New message"
      data-testid="mail-compose"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        team.mailSend(from, { to, cc, subject, text }).then(
          () => onClose(true),
          (err: unknown) => {
            setError(errorText(err));
            setBusy(false);
          },
        );
      }}
    >
      <div className="flex items-center gap-2">
        <h2 className="flex-1 text-lg font-semibold">New message</h2>
        <IconButton label="Discard" onClick={() => onClose(false)}>
          <X size={16} />
        </IconButton>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <span className="w-14 shrink-0 text-muted">From</span>
        <select
          aria-label="From"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
          className={`${field} flex-1`}
        >
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.email} ({a.appName})
            </option>
          ))}
        </select>
      </label>
      <label className="flex items-center gap-2 text-sm">
        <span className="w-14 shrink-0 text-muted">To</span>
        <input
          aria-label="To"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          className={`${field} flex-1`}
          placeholder="name@example.com, …"
        />
      </label>
      <label className="flex items-center gap-2 text-sm">
        <span className="w-14 shrink-0 text-muted">Cc</span>
        <input
          aria-label="Cc"
          value={cc}
          onChange={(e) => setCc(e.target.value)}
          className={`${field} flex-1`}
        />
      </label>
      <label className="flex items-center gap-2 text-sm">
        <span className="w-14 shrink-0 text-muted">Subject</span>
        <input
          aria-label="Subject"
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          className={`${field} flex-1`}
        />
      </label>
      <textarea
        aria-label="Message"
        value={text}
        onChange={(e) => setText(e.target.value)}
        className="min-h-40 flex-1 rounded border border-line bg-transparent p-2 text-sm outline-none focus:border-accent"
      />
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      <div>
        <Button type="submit" variant="primary" disabled={busy || !to.trim() || !text.trim()}>
          <Send size={14} /> Send
        </Button>
      </div>
    </form>
  );
}

function ThreadRow({
  t,
  accounts,
  showAccount,
  selected,
  onOpen,
}: {
  t: MailThreadSummary;
  accounts: MailAccountInfo[];
  showAccount: boolean;
  selected: boolean;
  onOpen(): void;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-current={selected ? 'true' : undefined}
        className={cn(
          'flex w-full flex-col gap-0.5 rounded-md px-3 py-2 text-left hover:bg-hover',
          selected && 'bg-active',
        )}
        data-testid="mail-thread"
        data-unread={t.unread ? 'true' : 'false'}
      >
        <span className="flex items-center gap-2 text-sm">
          {t.unread && (
            <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-label="Unread" />
          )}
          <span className={cn('min-w-0 flex-1 truncate', t.unread && 'font-semibold')}>
            {whoList(t.from.slice(0, 3)) || '—'}
            {t.count > 1 && <span className="ml-1 text-xs font-normal text-faint">{t.count}</span>}
          </span>
          <span className="shrink-0 text-xs text-faint">{when(t.date)}</span>
        </span>
        <span className={cn('truncate text-sm', t.unread ? 'text-fg' : 'text-muted')}>
          {t.subject || '(no subject)'}
        </span>
        <span className="flex items-center gap-2 text-xs text-faint">
          {showAccount && <AccountMark accounts={accounts} account={t.account} />}
          <span className="min-w-0 flex-1 truncate">{t.snippet}</span>
        </span>
      </button>
    </li>
  );
}

/** Problems reading some accounts: shown above the list, with where to fix them. */
function Problems({
  problems,
  accounts,
}: {
  problems: MailThreadPage['problems'];
  accounts: MailAccountInfo[];
}) {
  if (problems.length === 0) return null;
  return (
    <div
      className="mx-2 mt-2 flex flex-col gap-1 rounded-md border border-line p-2 text-xs"
      role="alert"
    >
      {problems.map((p) => (
        <div key={p.account} className="flex items-center gap-2">
          <span className="min-w-0 flex-1 text-danger">
            {p.email ?? accounts.find((a) => a.id === p.account)?.email}: {p.message}
          </span>
          {p.code === 'needs_auth' && (
            <button
              type="button"
              className="shrink-0 text-accent hover:underline"
              onClick={manageMailAccounts}
            >
              Fix in Integrations
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

/** A change made to a thread here, and the last list request that began before it. */
type MailChange = { archived?: boolean; unread?: boolean; after: number };

const changeKey = (t: { account: string; id: string }) => `${t.account}\n${t.id}`;

/**
 * The threads of a list, with the changes made here since it was asked for. A list asked for
 * after a change (`request` past its `after`) already has it, and the change is dropped.
 */
export function withChanges<T extends { account: string; id: string; unread: boolean }>(
  changes: Map<string, MailChange>,
  threads: T[],
  request: number,
): T[] {
  for (const [k, c] of changes) if (request > c.after) changes.delete(k);
  if (!changes.size) return threads;
  return threads.flatMap((t) => {
    const c = changes.get(changeKey(t));
    if (!c) return [t];
    if (c.archived) return [];
    return [c.unread === undefined ? t : { ...t, unread: c.unread }];
  });
}

/** The Mail screen: every account's inbox, or one at a time. */
export function MailView({
  team,
  chrome,
  focus,
}: {
  team: TeamApi;
  chrome: ChromeProps;
  /** The inbox to show (`all` or an account), and a thread to open (from the Inbox popover). */
  focus?: MailFocus | null;
}) {
  const { data, error: accountsError, reload } = useMailAccounts(team);
  const accounts = useMemo(() => data?.accounts ?? [], [data]);
  const [chosen, setAccount] = useState<string>(focus?.account ?? 'all');
  // An account that was disconnected: all of them instead.
  const account =
    data && chosen !== 'all' && !accounts.some((a) => a.id === chosen) ? 'all' : chosen;
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  // The list, for the inbox and search it was read for (another one shows as loading).
  const key = `${account}\n${search}`;
  const [loaded, setLoaded] = useState<{ key: string; page: MailThreadPage } | null>(null);
  const page = loaded?.key === key ? loaded.page : null;
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState<{ key: string; error: string } | null>(null);
  const error = failed?.key === key ? failed.error : null;
  const [open, setOpen] = useState<{ account: string; id: string } | null>(focus?.open ?? null);
  const [composing, setComposing] = useState(false);
  const ticket = useRef(0);
  // Changes made here (read, unread, archived), kept for lists that were asked for before
  // the change was made: opening a thread from the Inbox marks it read while this list may
  // still be loading, and the list then comes back with it unread.
  const changes = useRef(new Map<string, MailChange>());

  const fetchPage = useCallback(
    (more: string | null) => {
      const mine = ++ticket.current;
      return team.mailThreads(account, { cursor: more, q: search }).then(
        (fetched) => {
          if (mine !== ticket.current) return;
          const r = { ...fetched, threads: withChanges(changes.current, fetched.threads, mine) };
          setLoaded((prev) =>
            more && prev?.key === key
              ? {
                  key,
                  page: {
                    threads: [...prev.page.threads, ...r.threads],
                    next: r.next,
                    problems: r.problems,
                  },
                }
              : { key, page: r },
          );
          setFailed(null);
        },
        (e: unknown) => {
          if (mine === ticket.current) setFailed({ key, error: errorText(e) });
        },
      );
    },
    [team, account, search, key],
  );
  /** Read again, or (`more`) the next page. */
  const load = (more: string | null = null) => {
    setLoading(true);
    void fetchPage(more).finally(() => setLoading(false));
  };
  const accountCount = accounts.length;
  useEffect(() => {
    if (accountCount > 0) void fetchPage(null);
  }, [fetchPage, accountCount]);

  const change = (
    target: { account: string; id: string },
    c: { archived?: boolean; unread?: boolean },
  ) => {
    const k = changeKey(target);
    const before = changes.current.get(k);
    changes.current.set(k, { ...before, ...c, after: ticket.current });
    setLoaded((l) =>
      l
        ? {
            key: l.key,
            page: {
              ...l.page,
              threads: c.archived
                ? l.page.threads.filter(
                    (t) => !(t.account === target.account && t.id === target.id),
                  )
                : l.page.threads.map((t) =>
                    t.account === target.account && t.id === target.id
                      ? { ...t, unread: c.unread ?? t.unread }
                      : t,
                  ),
            },
          }
        : l,
    );
  };

  const nav = (id: string, label: ReactNode, mark?: ReactNode) => (
    <li key={id}>
      <button
        type="button"
        onClick={() => {
          setAccount(id);
          setOpen(null);
          setComposing(false);
        }}
        aria-current={account === id ? 'true' : undefined}
        className={cn(
          'flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-hover',
          account === id ? 'bg-active text-fg' : 'text-muted',
        )}
        data-testid="mail-account-tab"
      >
        {mark}
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </button>
    </li>
  );

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-surface" data-testid="mail">
      <header className="flex h-11 shrink-0 items-center gap-1 px-3 text-sm">
        {!chrome.sidebarOpen && (
          <IconButton label={keyLabel('Open sidebar (Ctrl+\\)')} onClick={chrome.onOpenSidebar}>
            <ChevronsRight size={18} />
          </IconButton>
        )}
        <IconButton
          label="Go back (Alt+←)"
          className="disabled:opacity-30"
          disabled={!chrome.canGoBack}
          onClick={() => chrome.onGo(-1)}
        >
          <ArrowLeft size={16} />
        </IconButton>
        <span className="flex items-center gap-1.5 px-1">
          <Inbox size={14} aria-hidden />
          Inbox
          <span className="text-faint">/</span>
          Mail
        </span>
        <span className="flex-1" />
        {accounts.length > 0 && (
          <>
            <IconButton label="Refresh" onClick={() => load()}>
              <RefreshCw size={15} className={cn(loading && 'animate-spin')} />
            </IconButton>
            <Button
              variant="primary"
              onClick={() => {
                setComposing(true);
                setOpen(null);
              }}
            >
              <PenSquare size={14} /> New message
            </Button>
          </>
        )}
      </header>
      {accountsError && (
        <p role="alert" className="p-6 text-sm text-danger">
          {accountsError}
        </p>
      )}
      {!data && !accountsError && <Loader2 size={16} className="m-6 animate-spin text-muted" />}
      {data && accounts.length === 0 && <NoAccounts apps={data.apps} />}
      {data && accounts.length > 0 && (
        <div className="flex min-h-0 flex-1 border-t border-line">
          <nav
            className="flex w-56 shrink-0 flex-col gap-2 border-r border-line p-2 max-md:hidden"
            aria-label="Mail accounts"
          >
            <ul className="flex flex-col gap-0.5">
              {nav('all', 'All inboxes', <Inbox size={14} className="shrink-0" aria-hidden />)}
              {accounts.map((a) =>
                nav(
                  a.id,
                  <span title={a.status !== 'connected' ? (a.lastError ?? undefined) : a.email}>
                    {a.email}
                    {a.status !== 'connected' && <span className="ml-1 text-danger">!</span>}
                  </span>,
                  <AccountMark accounts={accounts} account={a.id} decorative />,
                ),
              )}
            </ul>
            <button
              type="button"
              className="flex h-8 items-center gap-2 rounded-md px-2 text-left text-sm text-muted hover:bg-hover"
              onClick={() => {
                manageMailAccounts();
                // Back from Integrations (a new account, or one removed).
                setTimeout(reload, 500);
              }}
              data-testid="mail-add-account"
            >
              <Plus size={14} /> Add account
            </button>
            <p className="px-2 text-xs text-faint">
              Accounts are connected and removed in Settings → Integrations.
            </p>
          </nav>
          <section
            className={cn(
              'flex w-[360px] shrink-0 flex-col border-r border-line max-lg:w-[300px]',
              (open || composing) && 'max-md:hidden',
            )}
            aria-label="Threads"
          >
            {/* On narrow windows, the accounts as a menu. */}
            <div className="hidden p-2 max-md:block">
              <select
                aria-label="Account"
                value={account}
                onChange={(e) => setAccount(e.target.value)}
                className={`${field} w-full`}
              >
                <option value="all">All inboxes</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.email}
                  </option>
                ))}
              </select>
            </div>
            <form
              className="flex items-center gap-1 border-b border-line px-2 py-1.5"
              role="search"
              onSubmit={(e) => {
                e.preventDefault();
                setSearch(query);
              }}
            >
              <Search size={14} className="shrink-0 text-faint" aria-hidden />
              <input
                aria-label="Search mail"
                placeholder={account === 'all' ? 'Search all inboxes' : 'Search this inbox'}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  if (!e.target.value) setSearch('');
                }}
                className="h-7 min-w-0 flex-1 bg-transparent text-sm outline-none"
              />
            </form>
            {page && <Problems problems={page.problems} accounts={accounts} />}
            {error && (
              <p role="alert" className="p-4 text-sm text-danger">
                {error}
              </p>
            )}
            <ul className="min-h-0 flex-1 overflow-y-auto p-1" data-testid="mail-threads">
              {page?.threads.map((t) => (
                <ThreadRow
                  key={`${t.account}:${t.id}`}
                  t={t}
                  accounts={accounts}
                  showAccount={account === 'all'}
                  selected={open?.account === t.account && open.id === t.id}
                  onOpen={() => {
                    setComposing(false);
                    setOpen({ account: t.account, id: t.id });
                  }}
                />
              ))}
              {page && page.threads.length === 0 && !loading && (
                <li className="p-8 text-center text-sm text-faint" data-testid="mail-none">
                  {search ? 'Nothing found' : 'No mail in this inbox'}
                </li>
              )}
              {loading && !page && <Loader2 size={16} className="m-4 animate-spin text-muted" />}
              {page?.next && (
                <li className="p-2">
                  <Button className="w-full" disabled={loading} onClick={() => load(page.next)}>
                    {loading ? <Loader2 size={14} className="animate-spin" /> : 'Load more'}
                  </Button>
                </li>
              )}
            </ul>
          </section>
          {composing ? (
            <Compose
              team={team}
              accounts={accounts.filter((a) => a.status === 'connected')}
              from={
                (account !== 'all' && account) ||
                accounts.find((a) => a.status === 'connected')?.id ||
                accounts[0]!.id
              }
              onClose={(sent) => {
                setComposing(false);
                if (sent) load();
              }}
            />
          ) : open ? (
            <Reader
              key={`${open.account}:${open.id}`}
              team={team}
              accounts={accounts}
              open={open}
              onClose={() => setOpen(null)}
              onChanged={(c) => change(open, c)}
            />
          ) : (
            <div className="flex flex-1 items-center justify-center text-sm text-faint max-md:hidden">
              Choose a conversation
            </div>
          )}
        </div>
      )}
    </main>
  );
}

/**
 * The Inbox popover's Mail tab: the latest threads of every account (or one), each marked
 * with its account; opening one goes to the Mail screen.
 */
export function MailPeek({
  team,
  onOpenMail,
}: {
  team: TeamApi;
  onOpenMail(focus: MailFocus): void;
}) {
  const { data, error: accountsError } = useMailAccounts(team);
  const accounts = useMemo(() => data?.accounts ?? [], [data]);
  const [account, setAccount] = useState('all');
  // The list for the account it was read for (another one shows as loading).
  const [loaded, setLoaded] = useState<{ account: string; page: MailThreadPage } | null>(null);
  const [failed, setFailed] = useState<{ account: string; error: string } | null>(null);
  const page = loaded?.account === account ? loaded.page : null;
  const error = failed?.account === account ? failed.error : null;
  const count = accounts.length;
  useEffect(() => {
    if (count === 0) return;
    let live = true;
    team.mailThreads(account).then(
      (r) => live && setLoaded({ account, page: r }),
      (e: unknown) => live && setFailed({ account, error: errorText(e) }),
    );
    return () => {
      live = false;
    };
  }, [team, account, count]);

  if (accountsError) return <p className="p-6 text-center text-sm text-danger">{accountsError}</p>;
  if (!data) return <Loader2 size={16} className="m-6 animate-spin text-muted" />;
  if (accounts.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 p-6 text-center" data-testid="mail-empty">
        <p className="text-sm text-muted">
          Connect Gmail or Outlook accounts in Settings → Integrations to see your mail here.
        </p>
        <Button variant="primary" onClick={manageMailAccounts}>
          <Plus size={14} /> Connect an account
        </Button>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        className="flex flex-wrap items-center gap-1 px-3 pt-2"
        role="tablist"
        aria-label="Account"
      >
        {[{ id: 'all', label: 'All' }, ...accounts.map((a) => ({ id: a.id, label: a.email }))].map(
          (t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={account === t.id}
              onClick={() => setAccount(t.id)}
              className={cn(
                'flex h-6 max-w-40 items-center gap-1 rounded px-2 text-xs hover:bg-hover',
                account === t.id ? 'bg-active text-fg' : 'text-muted',
              )}
            >
              {t.id !== 'all' && <AccountMark accounts={accounts} account={t.id} decorative />}
              <span className="truncate">{t.label}</span>
            </button>
          ),
        )}
        <IconButton size="sm" label="Add account" onClick={manageMailAccounts}>
          <Plus size={13} />
        </IconButton>
      </div>
      {page && <Problems problems={page.problems} accounts={accounts} />}
      {error && <p className="p-4 text-center text-sm text-danger">{error}</p>}
      <ul className="min-h-0 flex-1 overflow-y-auto p-1.5" data-testid="mail-peek">
        {!page && !error && <Loader2 size={16} className="m-4 animate-spin text-muted" />}
        {page?.threads.slice(0, 8).map((t) => (
          <ThreadRow
            key={`${t.account}:${t.id}`}
            t={t}
            accounts={accounts}
            showAccount={account === 'all'}
            selected={false}
            onOpen={() => onOpenMail({ account, open: { account: t.account, id: t.id } })}
          />
        ))}
        {page && page.threads.length === 0 && (
          <li className="p-6 text-center text-sm text-faint">No mail</li>
        )}
      </ul>
      <div className="border-t border-line p-1.5">
        <Button className="w-full" onClick={() => onOpenMail({ account })}>
          <Mail size={14} /> Open Mail
        </Button>
      </div>
    </div>
  );
}
