/**
 * Automations on this device (Phase 6 M4): for a workspace that isn't synced, the main
 * process runs the database automations (`LocalAutomations`) and a button's webhook and
 * notification steps. While the workspace syncs, the server does both.
 *
 * Webhooks go only to addresses allowed on this device. Saving an automation or a button
 * here allows what was typed into it; one that came with a document (imported, or synced
 * from someone else) is held until it's allowed: from the automation, or when its button is
 * pressed, in a dialog of the app's own (not the page's). Plain http, or an address on this
 * computer or its network, is asked about in that dialog first, once per origin.
 */
import {
  LocalAutomations,
  needsApproval,
  parseWebhookUrl,
  type DocManager,
  type LocalNotice,
  type SqliteStore,
} from '@workspace/storage-local';
import {
  BrowserWindow,
  Notification,
  dialog,
  type MessageBoxOptions,
  type WebContents,
} from 'electron';
import { ipcHandle, ipcOn } from './ipc-guard';
import { IPC } from '../shared/ipc';
import { localUserId } from './ipc';
import { openPage } from './reminders';
import type { SyncService } from './sync/service';
import { lockedNotice } from './lock-state';

const id = (value: unknown) => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);

/** Notifications must be referenced or they can be garbage-collected before a click. */
const live = new Set<Notification>();

/** Show an automation's (or a button's) notification. */
function show(notice: LocalNotice): void {
  // While locked, it says nothing of the page.
  const { title, body } = lockedNotice(notice);
  if (process.env.WORKSPACE_E2E) {
    // Lets end-to-end tests observe notifications without a notification daemon.
    ((globalThis as { __notifications?: unknown[] }).__notifications ??= []).push({
      ...notice,
      title,
      body,
      kind: 'automation',
    });
  }
  if (!Notification.isSupported()) return;
  const notification = new Notification({ title, body });
  live.add(notification);
  notification.on('click', () => notice.pageId && openPage(notice.pageId));
  notification.on('close', () => live.delete(notification));
  notification.show();
}

export function createAutomations(
  manager: DocManager,
  store: SqliteStore,
  sync: SyncService,
): LocalAutomations {
  const delay = Number(process.env.WORKSPACE_AUTOMATION_DELAY_MS);
  const clock = globalThis as { __automationClockOffset?: number };
  // Tests start the app some time "later" (a schedule missed while it was closed).
  clock.__automationClockOffset ??= Number(process.env.WORKSPACE_AUTOMATION_CLOCK_OFFSET_MS) || 0;
  const host = new LocalAutomations(manager, store, {
    active: () => sync.syncedUser() === null,
    userId: () => localUserId(store),
    notify: show,
    delayMs: Number.isFinite(delay) && delay >= 0 ? delay : undefined,
    // Tests move the clock forward to reach a schedule's time.
    now: process.env.WORKSPACE_E2E
      ? () => Date.now() + (clock.__automationClockOffset ?? 0)
      : undefined,
    onError: (error) => console.error('Automation failed', error),
  });
  if (process.env.WORKSPACE_E2E) {
    (globalThis as { __automationsTick?: () => void }).__automationsTick = host.tick;
  }

  ipcHandle(IPC.automationRuns, (_event, databaseId: unknown, automationId: unknown) =>
    id(databaseId) && id(automationId)
      ? host.runs(databaseId as string, automationId as string)
      : [],
  );
  ipcHandle(IPC.automationSecret, (_event, databaseId: unknown, automationId: unknown) => {
    if (!id(databaseId) || !id(automationId)) throw new Error('Invalid automation');
    return host.secret(databaseId as string, automationId as string);
  });
  ipcHandle(IPC.buttonSecret, () => host.buttonSecret());
  ipcHandle(IPC.webhookAllow, async (event, url: unknown) => {
    if (typeof url !== 'string') return { ok: false, error: 'Not a valid address' };
    return allow(host, event.sender, url, null);
  });
  ipcHandle(IPC.webhooksAllowed, (_event, urls: unknown) =>
    Array.isArray(urls)
      ? urls.slice(0, 200).map((u) => typeof u === 'string' && host.webhookAllowed(u))
      : [],
  );
  ipcOn(IPC.buttonWebhook, (event, request: unknown) => {
    const r = request as { url?: unknown; headers?: unknown; body?: unknown; label?: unknown };
    if (typeof r?.url !== 'string' || !/^https?:\/\//i.test(r.url) || r.url.length > 2048) return;
    if (!host.active()) return;
    const url = r.url;
    const label = typeof r.label === 'string' ? r.label.slice(0, 200) : '';
    // A button that came with the page: asked about once, when it's pressed.
    const allowed = host.webhookAllowed(url)
      ? Promise.resolve(true)
      : allow(host, event.sender, url, label || 'Button').then((result) => result.ok);
    void allowed.then((ok) => {
      if (ok) host.buttonWebhook(url, stringRecord(r.headers), r.body ?? null, label);
    });
  });
  ipcOn(IPC.buttonNotify, (_event, request: unknown) => {
    const r = request as { title?: unknown; body?: unknown; pageId?: unknown };
    if (!host.active() || typeof r?.title !== 'string') return;
    show({
      title: r.title.slice(0, 200),
      body: typeof r.body === 'string' ? r.body.slice(0, 2000) : '',
      pageId: id(r.pageId) ? (r.pageId as string) : null,
    });
  });
  return host;
}

/**
 * Allow `url` on this device, asking in the app's own dialog when it needs it: always for a
 * button's address that came with its page (`button` names it), and for plain http or an
 * address on this computer or its network (approving its origin).
 */
async function allow(
  host: LocalAutomations,
  sender: WebContents,
  raw: string,
  button: string | null,
): Promise<{ ok: true } | { ok: false; error: string }> {
  let url: URL;
  try {
    url = parseWebhookUrl(raw);
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  const local = !host.originApproved(url.href) && (await needsApproval(url));
  if (button || local) {
    const where =
      url.protocol === 'http:'
        ? 'It uses plain http: what it sends can be read on the way.'
        : 'It is on this computer or your local network.';
    const ask: MessageBoxOptions = {
      type: 'warning',
      message: button
        ? `“${button}” sends this page to ${url.host}`
        : `Send webhooks to ${url.origin}?`,
      detail: [
        url.href,
        button
          ? 'The button came with the page; it was not set up on this computer.'
          : 'Webhooks send page contents to this address.',
        local ? where : '',
        'Allow it only if you know and trust this address.',
      ]
        .filter(Boolean)
        .join('\n\n'),
      buttons: ['Cancel', button ? 'Allow and send' : 'Allow'],
      defaultId: 0,
      cancelId: 0,
    };
    const window = BrowserWindow.fromWebContents(sender);
    const { response } = window
      ? await dialog.showMessageBox(window, ask)
      : await dialog.showMessageBox(ask);
    if (response !== 1) return { ok: false, error: 'Not allowed' };
  }
  host.allowWebhook(url.href, local);
  return { ok: true };
}

function stringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== 'object') return out;
  for (const [k, v] of Object.entries(value).slice(0, 20)) {
    if (typeof v === 'string' && /^[\w-]{1,64}$/.test(k)) out[k] = v.slice(0, 1024);
  }
  return out;
}
