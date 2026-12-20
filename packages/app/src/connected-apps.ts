/**
 * The apps one has connected (Settings → Integrations), kept to hand so the editor can tell
 * at once whether a pasted link is one of theirs: a GitHub issue, a Google Doc, a Notion
 * page. Such a link becomes a card that reads what it is from the app.
 */
import { catalogApp, linkOnHosts } from '@workspace/core';
import type { AppFilter } from '@workspace/editor';
import type { PluginInfo, TeamApi } from './team';

/**
 * The picker's pills: one per kind of connected app that can search (every mail app as one,
 * "Mail"; apps added by address each on their own), in the order they were turned on.
 */
export function appFilters(plugins: readonly PluginInfo[]): AppFilter[] {
  const out: AppFilter[] = [];
  const seen = new Set<string>();
  for (const p of plugins) {
    if (!p.canUse || !p.connected || !p.canSearch) continue;
    const key = p.mail ? 'mail' : p.catalogKey ? `app:${p.catalogKey}` : `plugin:${p.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (p.mail) {
      out.push({ key, label: 'Mail', catalogKey: p.catalogKey, filter: { app: 'mail' } });
    } else if (p.catalogKey) {
      const name = catalogApp(p.catalogKey)?.name ?? p.name;
      out.push({
        key,
        label: name.replace(/^Google /, ''),
        catalogKey: p.catalogKey,
        filter: { app: p.catalogKey },
      });
    } else {
      out.push({ key, label: p.name, catalogKey: null, filter: { plugin: p.id } });
    }
  }
  return out;
}

/** How long the list is trusted before it's asked for again (in the background). */
const FRESH_MS = 60_000;

const sameOrigin = (a: string | undefined, b: string) => {
  if (!a) return false;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
};

/** Does this app (connected, one's to use) own the link? */
export function appOwnsLink(p: PluginInfo, url: string): boolean {
  if (!p.canUse || !p.connected) return false;
  const app = catalogApp(p.catalogKey);
  // An app added by address (or another Workspace): links on its own server.
  return linkOnHosts(url, app?.hosts ?? []) || (!app?.hosts.length && sameOrigin(p.url, url));
}

export class ConnectedApps {
  private plugins: PluginInfo[] = [];
  private at = 0;
  private loading: Promise<void> | null = null;

  constructor(private readonly team: TeamApi) {}

  /** What the server said (from any screen that asked). */
  set(plugins: PluginInfo[]): void {
    this.plugins = plugins;
    this.at = Date.now();
  }

  refresh(): Promise<void> {
    this.loading ??= this.team
      .plugins()
      .then(
        (r) => this.set(r.plugins),
        () => {
          this.at = Date.now(); // offline: try again later
        },
      )
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }

  /** The connected app a link belongs to, or null. Asks again in the background when stale. */
  appFor(url: string): PluginInfo | null {
    if (Date.now() - this.at > FRESH_MS) void this.refresh();
    return this.plugins.find((p) => appOwnsLink(p, url)) ?? null;
  }

  owns(url: string): boolean {
    return this.appFor(url) !== null;
  }

  /** The picker's pills (what's known now; asks again in the background when stale). */
  filters(): AppFilter[] {
    if (Date.now() - this.at > FRESH_MS) void this.refresh();
    return appFilters(this.plugins);
  }
}

const byTeam = new WeakMap<TeamApi, ConnectedApps>();

/** The workspace's connected apps (one list per server connection). */
export function connectedApps(team: TeamApi): ConnectedApps {
  let apps = byTeam.get(team);
  if (!apps) {
    apps = new ConnectedApps(team);
    byTeam.set(team, apps);
    void apps.refresh();
  }
  return apps;
}
