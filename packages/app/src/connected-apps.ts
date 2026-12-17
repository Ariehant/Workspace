/**
 * The apps one has connected (Settings → Integrations), kept to hand so the editor can tell
 * at once whether a pasted link is one of theirs: a GitHub issue, a Google Doc, a Notion
 * page. Such a link becomes a card that reads what it is from the app.
 */
import { catalogApp, linkOnHosts } from '@workspace/core';
import type { PluginInfo, TeamApi } from './team';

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
