/**
 * What the phone apps add to the web app. apps/web loads this only in its app build
 * (`vite build --mode app`), so none of it reaches the web build.
 *
 * - The sign-in (server address and token) is kept in the Android Keystore or iOS Keychain,
 *   not in the WebView's storage.
 * - The back button closes what's open (a menu, a dialog, the sidebar drawer, the "Add to"
 *   sheet), then goes back, then leaves the app.
 * - Share → Workspace: text and links shared from other apps open the "Add to" sheet. On
 *   Android they come as an intent; on iOS the share extension keeps them (ShareInbox) and the
 *   app takes them when it opens or comes back.
 */
import { App } from '@capacitor/app';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { NativeBiometric } from '@capgo/capacitor-native-biometric';
import { CapacitorShareTarget, type ShareReceivedEvent } from '@capgo/capacitor-share-target';

export interface AppSession {
  server: string;
  token: string;
}

export interface SessionStore {
  load(): Promise<AppSession | null>;
  save(session: AppSession | null): Promise<void>;
}

/** Something shared to Workspace from another app. */
export interface SharedItem {
  title: string;
  note: string;
}

/** What the web app gives the bridge. */
export interface Host {
  setSessionStore(store: SessionStore): void;
  share(item: SharedItem): void;
}

/** The Keystore/Keychain entry the sign-in is kept under. */
const KEYCHAIN_ENTRY = 'io.github.ariehant.workspace';

/** The sign-in, in the system's credential store (username: the server, password: the token). */
export const keychainStore: SessionStore = {
  async load() {
    try {
      const { isSaved } = await NativeBiometric.isCredentialsSaved({ server: KEYCHAIN_ENTRY });
      if (!isSaved) return null;
      const { username, password } = await NativeBiometric.getCredentials({
        server: KEYCHAIN_ENTRY,
      });
      return username && password ? { server: username, token: password } : null;
    } catch {
      return null;
    }
  },
  async save(session) {
    if (session) {
      await NativeBiometric.setCredentials({
        server: KEYCHAIN_ENTRY,
        username: session.server,
        password: session.token,
      });
    } else {
      await NativeBiometric.deleteCredentials({ server: KEYCHAIN_ENTRY }).catch(() => {});
    }
  },
};

/** What the iOS share extension kept (ios/App/App/ShareInboxPlugin.swift). */
export interface ShareInbox {
  take(): Promise<{ shares: Pick<ShareReceivedEvent, 'title' | 'texts'>[] }>;
}

const shareInbox = registerPlugin<ShareInbox>('ShareInbox');

/** Hands everything waiting in the share extension's inbox to the web app, oldest first. */
export async function takeShares(inbox: ShareInbox, host: Pick<Host, 'share'>): Promise<void> {
  let shares: Pick<ShareReceivedEvent, 'title' | 'texts'>[];
  try {
    ({ shares } = await inbox.take());
  } catch (error) {
    console.error('Couldn’t read what was shared to Workspace', error);
    return;
  }
  for (const share of shares) {
    const item = sharedItem({ title: share.title ?? '', texts: share.texts ?? [] });
    if (item) host.share(item);
  }
}

const URL_ONLY = /^https?:\/\/\S+$/i;
const MAX_TITLE = 200;

/**
 * A share as a title and a note. A link alone becomes the title (or the shared page's title,
 * when the app sent one) with the link in the note; longer text gives its first line as the
 * title. Files aren't taken yet: a share with nothing but files is `null`.
 */
export function sharedItem(event: Pick<ShareReceivedEvent, 'title' | 'texts'>): SharedItem | null {
  const text = event.texts
    .map((t) => t.trim())
    .filter(Boolean)
    .join('\n');
  const subject = event.title.trim();
  if (!text) return subject ? { title: clip(subject), note: '' } : null;
  if (URL_ONLY.test(text)) return { title: clip(subject || text), note: text };
  if (subject) return { title: clip(subject), note: text };
  const [first, ...rest] = text.split('\n');
  return { title: clip(first!), note: rest.join('\n').trim() };
}

const clip = (s: string) => (s.length > MAX_TITLE ? `${s.slice(0, MAX_TITLE - 1)}…` : s);

/** What's open that the back button should close first. */
const CLOSABLE = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-testid="sidebar-drawer"]',
  '[data-testid="quick-capture"]',
].join(',');

/** What the back button does: close what's open, else go back, else leave the app. */
export function backAction(canGoBack: boolean, doc: Pick<Document, 'querySelector'>) {
  if (doc.querySelector(CLOSABLE)) return 'close' as const;
  return canGoBack ? ('back' as const) : ('leave' as const);
}

/** Start the native parts; a no-op outside the apps (the app build in a browser, tests). */
export async function startNative(host: Host): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  host.setSessionStore(keychainStore);

  await App.addListener('backButton', ({ canGoBack }) => {
    const action = backAction(canGoBack, document);
    if (action === 'close') {
      // Everything closable already closes on Escape.
      const target = document.activeElement ?? document.body;
      target.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }),
      );
    } else if (action === 'back') {
      window.history.back();
    } else {
      void App.minimizeApp();
    }
  });

  if (Capacitor.getPlatform() === 'ios') {
    // Shares wait in the extension's inbox until the app opens or comes back.
    await App.addListener('resume', () => void takeShares(shareInbox, host));
    await takeShares(shareInbox, host);
  } else {
    // A share that opened the app waits (the plugin keeps it) until this listens.
    await CapacitorShareTarget.addListener('shareReceived', (event) => {
      const item = sharedItem(event);
      if (item) host.share(item);
    });
  }
}
