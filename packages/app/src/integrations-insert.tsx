/**
 * The `/` "From an integration" item: bring something in from one's connected apps the way
 * one would by hand. Search them (one app, or all) and pick what to show, or paste a link;
 * each comes in as a card that reads what it is from its app and keeps up to date. Running
 * one of an app's tools directly (with its arguments) is still there, under Advanced, for
 * those who want it.
 */
import { catalogApp, searchToolFor } from '@workspace/core';
import type { IntegrationInsert } from '@workspace/editor';
import { Button, Dialog, DialogContent, cn } from '@workspace/ui';
import { ChevronRight, Link2, Loader2, Search } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { appOwnsLink, connectedApps } from './connected-apps';
import { useApp } from './context';
import { IntegrationTile } from './integration-tile';
import { argumentsOf, typed } from './plugins/plugin-call-editor';
import { openSettings } from './settings/open';
import type { IntegrationHit, PluginInfo, TeamApi } from './team';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const field =
  'h-8 min-w-0 rounded border border-line bg-transparent px-2 text-sm text-fg outline-none focus:border-accent';

let show: ((resolve: (chosen: IntegrationInsert | null) => void) => void) | null = null;

/** Ask what to bring in from one's apps: links to show as cards, or Markdown; null if cancelled. */
export function insertFromIntegration(): Promise<IntegrationInsert | null> {
  return new Promise((resolve) => {
    if (!show) resolve(null);
    else show(resolve);
  });
}

/** Mounted once in the app: shows the dialog when asked. */
export function IntegrationInsertHost() {
  const [pending, setPending] = useState<((chosen: IntegrationInsert | null) => void) | null>(null);
  useEffect(() => {
    show = (resolve) => setPending(() => resolve);
    return () => {
      show = null;
    };
  }, []);
  if (!pending) return null;
  const close = (chosen: IntegrationInsert | null) => {
    pending(chosen);
    setPending(null);
  };
  return <InsertDialog onClose={close} />;
}

/** The tools of an app one may run from a page: on, and only reading. */
const readingTools = (p: PluginInfo) =>
  p.tools.filter((t) => t.readOnly && !p.disabledTools.includes(t.name));

const canSearch = (p: PluginInfo) =>
  searchToolFor(catalogApp(p.catalogKey), p.tools, p.disabledTools) !== null;

const isLink = (text: string) => {
  if (!/^https?:\/\/\S+$/i.test(text)) return false;
  try {
    new URL(text);
    return true;
  } catch {
    return false;
  }
};

/** A found thing without a link: its title and line, as text. */
const asText = (hit: IntegrationHit) =>
  `**${hit.title.replace(/([*_[\]])/g, '\\$1')}**${hit.snippet ? ` — ${hit.snippet}` : ''}`;

function InsertDialog({ onClose }: { onClose(chosen: IntegrationInsert | null): void }) {
  const { team } = useApp();
  const [apps, setApps] = useState<PluginInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!team) return;
    let live = true;
    team.plugins().then(
      (r) => {
        if (!live) return;
        connectedApps(team).set(r.plugins);
        setApps(r.plugins.filter((p) => p.canUse && p.connected && readingTools(p).length > 0));
      },
      (e: unknown) => live && setError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [team]);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose(null)}>
      <DialogContent
        title="Insert from your apps"
        className="w-[min(620px,calc(100vw-32px))]"
        data-testid="integration-insert"
      >
        <div className="flex flex-col gap-3 p-4 pt-3">
          {apps === null && !error && <Loader2 size={16} className="animate-spin text-muted" />}
          {apps?.length === 0 && (
            <div className="flex flex-col gap-2 text-sm">
              <p className="text-muted">
                Connect an app first (GitHub, Google Drive, Notion, Linear…): then search it from
                here, or paste its links in a page to see what they are.
              </p>
              <Button
                className="self-start"
                onClick={() => {
                  onClose(null);
                  openSettings('integrations');
                }}
              >
                Open Settings → Integrations
              </Button>
            </div>
          )}
          {team && apps && apps.length > 0 && (
            <>
              <Finder team={team} apps={apps} onClose={onClose} />
              <PasteLink apps={apps} onInsert={(url) => onClose({ links: [{ url }] })} />
              <details className="group text-sm" data-testid="integration-advanced">
                <summary className="flex cursor-pointer list-none items-center gap-1 text-xs text-muted hover:text-fg">
                  <ChevronRight size={14} className="transition-transform group-open:rotate-90" />
                  Advanced: run one of an app’s tools
                </summary>
                <div className="mt-2">
                  <ToolForm
                    team={team}
                    apps={apps}
                    onInsert={(markdown) => onClose({ markdown })}
                  />
                </div>
              </details>
            </>
          )}
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}
          <div className="flex justify-end">
            <Button onClick={() => onClose(null)}>Cancel</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Search one's apps (all, or one) and pick what to bring in. */
function Finder({
  team,
  apps,
  onClose,
}: {
  team: TeamApi;
  apps: PluginInfo[];
  onClose(chosen: IntegrationInsert | null): void;
}) {
  const searchable = apps.filter(canSearch);
  const [only, setOnly] = useState<string | null>(null);
  const [words, setWords] = useState('');
  const [found, setHits] = useState<IntegrationHit[] | null>(null);
  const [failures, setFailed] = useState<{ app: string; message: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const asked = useRef(0);

  useEffect(() => {
    const q = words.trim();
    const ask = ++asked.current;
    if (!q) return;
    const timer = setTimeout(() => {
      setBusy(true);
      team.searchIntegrations(q, only ?? undefined).then(
        (r) => {
          if (ask !== asked.current) return;
          setHits(r.results);
          setFailed(r.failed);
          setBusy(false);
        },
        (e: unknown) => {
          if (ask !== asked.current) return;
          setHits([]);
          setFailed([{ app: 'Search', message: errorText(e) }]);
          setBusy(false);
        },
      );
    }, 300);
    return () => clearTimeout(timer);
  }, [team, words, only]);

  if (searchable.length === 0) return null;
  // Nothing typed: nothing found (an answer still on its way is dropped).
  const searching = words.trim() !== '';
  const hits = searching ? found : null;
  const failed = searching ? failures : [];
  const chosen = searchable.find((p) => p.id === only);
  const chip = (id: string | null, label: string, app?: PluginInfo) => (
    <button
      key={id ?? 'all'}
      type="button"
      aria-pressed={only === id}
      onClick={() => setOnly(id)}
      className={cn(
        'flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs',
        only === id ? 'border-accent bg-active text-fg' : 'border-line text-muted hover:bg-hover',
      )}
    >
      {app && <IntegrationTile app={catalogApp(app.catalogKey)} name={app.name} size={16} />}
      {label}
    </button>
  );

  return (
    <div className="flex flex-col gap-2">
      {searchable.length > 1 && (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Search in">
          {chip(null, 'All apps')}
          {searchable.map((p) => chip(p.id, p.name, p))}
        </div>
      )}
      <label className="relative flex items-center">
        <Search size={14} className="pointer-events-none absolute left-2 text-muted" />
        <input
          autoFocus
          aria-label="Search your apps"
          value={words}
          onChange={(e) => setWords(e.target.value)}
          placeholder={
            chosen
              ? `Search ${chosen.name}`
              : `Search ${searchable
                  .slice(0, 3)
                  .map((p) => p.name)
                  .join(', ')}${searchable.length > 3 ? '…' : ''}`
          }
          className={`${field} w-full pl-7`}
        />
        {busy && <Loader2 size={14} className="absolute right-2 animate-spin text-muted" />}
      </label>
      {hits && hits.length === 0 && !busy && failed.length === 0 && (
        <p className="text-xs text-muted">Nothing found.</p>
      )}
      {hits && hits.length > 0 && (
        <ul
          className="flex max-h-72 flex-col gap-0.5 overflow-y-auto"
          aria-label="Found in your apps"
        >
          {hits.map((hit, i) => (
            <li key={`${hit.pluginId}-${hit.url ?? hit.title}-${i}`}>
              <button
                type="button"
                data-testid="integration-hit"
                onClick={() =>
                  onClose(
                    hit.url
                      ? { links: [{ url: hit.url, title: hit.title, description: hit.snippet }] }
                      : { markdown: asText(hit) },
                  )
                }
                className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-hover focus-visible:bg-hover"
              >
                <IntegrationTile app={catalogApp(hit.catalogKey)} name={hit.app} size={20} />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-sm text-fg">{hit.title}</span>
                  <span className="truncate text-xs text-muted">
                    {hit.app}
                    {hit.snippet ? ` · ${hit.snippet}` : ''}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {failed.map((f) => (
        <p key={f.app} className="text-xs text-muted">
          {f.app} didn’t answer: {f.message}
        </p>
      ))}
    </div>
  );
}

/** Or paste a link of any connected app: it comes in as its card. */
function PasteLink({ apps, onInsert }: { apps: PluginInfo[]; onInsert(url: string): void }) {
  const [link, setLink] = useState('');
  const url = link.trim();
  const valid = isLink(url);
  const owner = valid ? apps.find((p) => appOwnsLink(p, url)) : undefined;
  return (
    <form
      className="flex flex-col gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) onInsert(url);
      }}
    >
      <div className="flex items-center gap-2">
        <label className="relative flex min-w-0 flex-1 items-center">
          <Link2 size={14} className="pointer-events-none absolute left-2 text-muted" />
          <input
            aria-label="Paste a link"
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder="Or paste a link: an issue, a Doc, a page…"
            className={`${field} w-full pl-7`}
          />
        </label>
        <Button type="submit" variant="primary" disabled={!valid}>
          Insert
        </Button>
      </div>
      {valid && (
        <p className="text-xs text-muted" data-testid="integration-link-owner">
          {owner
            ? `${owner.name} will show what it is.`
            : 'Not a link of an app you’ve connected: it comes in as a web bookmark.'}
        </p>
      )}
    </form>
  );
}

/** Advanced: one of an app's tools that only reads, with its arguments; its answer as text. */
function ToolForm({
  team,
  apps,
  onInsert,
}: {
  team: TeamApi;
  apps: PluginInfo[];
  onInsert(markdown: string): void;
}) {
  const [appId, setAppId] = useState(apps[0]?.id ?? '');
  const [toolName, setToolName] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [running, setRunning] = useState(false);
  const [answer, setAnswer] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const app = apps.find((p) => p.id === appId);
  const tools = app ? readingTools(app) : [];
  const tool = tools.find((t) => t.name === toolName) ?? tools[0];
  const args = argumentsOf(tool?.inputSchema);
  const missing = args.some((a) => a.required && !values[a.name]?.trim());

  const run = async () => {
    if (!app || !tool) return;
    setRunning(true);
    setError(null);
    setAnswer(null);
    try {
      const given: Record<string, unknown> = {};
      for (const a of args) {
        const text = values[a.name];
        if (text?.trim()) given[a.name] = typed(a.type, text);
      }
      const result = await team.runIntegration(app.id, tool.name, given);
      setAnswer(result.markdown || '(No answer)');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!missing && !running) void run();
        }}
      >
        <div className="flex flex-wrap gap-2">
          <select
            aria-label="App"
            value={appId}
            onChange={(e) => {
              setAppId(e.target.value);
              setToolName('');
              setValues({});
              setAnswer(null);
            }}
            className={field}
          >
            {apps.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select
            aria-label="Tool"
            value={tool?.name ?? ''}
            onChange={(e) => {
              setToolName(e.target.value);
              setValues({});
              setAnswer(null);
            }}
            className={`${field} flex-1`}
          >
            {tools.map((t) => (
              <option key={t.name} value={t.name}>
                {t.title ?? t.name}
              </option>
            ))}
          </select>
        </div>
        {tool?.description && <p className="line-clamp-2 text-xs text-muted">{tool.description}</p>}
        {args.map((a) => (
          <label key={a.name} className="flex items-center gap-2 text-sm" title={a.description}>
            <span className="w-32 shrink-0 truncate text-muted">
              {a.name}
              {a.required && ' *'}
            </span>
            {a.type === 'boolean' ? (
              <select
                aria-label={a.name}
                value={values[a.name] ?? ''}
                onChange={(e) => setValues({ ...values, [a.name]: e.target.value })}
                className={`${field} flex-1`}
              >
                <option value="" />
                <option value="true">Yes</option>
                <option value="false">No</option>
              </select>
            ) : (
              <input
                aria-label={a.name}
                value={values[a.name] ?? ''}
                placeholder={a.description.slice(0, 80)}
                onChange={(e) => setValues({ ...values, [a.name]: e.target.value })}
                className={`${field} flex-1`}
              />
            )}
          </label>
        ))}
        <div className="flex justify-end gap-2">
          <Button type="submit" disabled={missing || running}>
            {running && <Loader2 size={14} className="animate-spin" />} Run
          </Button>
          <Button
            variant="primary"
            disabled={!answer || answer === '(No answer)'}
            onClick={() => answer && onInsert(answer)}
          >
            Insert the answer
          </Button>
        </div>
      </form>
      {answer !== null && (
        <pre
          className="max-h-64 overflow-auto rounded-md bg-hover/40 p-2 text-xs whitespace-pre-wrap"
          data-testid="integration-answer"
        >
          {answer}
        </pre>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
