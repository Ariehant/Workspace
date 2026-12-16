/**
 * The `/` "From an integration" item: choose one of one's connected apps and a tool of its
 * that only reads (search issues, read a page…), fill in what it asks, run it (on the
 * server, as oneself) and insert its answer into the page, as Markdown.
 */
import { Button, Dialog, DialogContent } from '@workspace/ui';
import { Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useApp } from './context';
import { argumentsOf, typed } from './plugins/plugin-call-editor';
import { openSettings } from './settings/open';
import type { PluginInfo } from './team';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const field =
  'h-8 min-w-0 rounded border border-line bg-transparent px-2 text-sm text-fg outline-none focus:border-accent';

let show: ((resolve: (markdown: string | null) => void) => void) | null = null;

/** Ask for an app's answer to insert: its Markdown, or null when cancelled. */
export function insertFromIntegration(): Promise<string | null> {
  return new Promise((resolve) => {
    if (!show) resolve(null);
    else show(resolve);
  });
}

/** Mounted once in the app: shows the dialog when asked. */
export function IntegrationInsertHost() {
  const [pending, setPending] = useState<((markdown: string | null) => void) | null>(null);
  useEffect(() => {
    show = (resolve) => setPending(() => resolve);
    return () => {
      show = null;
    };
  }, []);
  if (!pending) return null;
  const close = (markdown: string | null) => {
    pending(markdown);
    setPending(null);
  };
  return <InsertDialog onClose={close} />;
}

/** The tools of an app one may run from a page: on, and only reading. */
const readingTools = (p: PluginInfo) =>
  p.tools.filter((t) => t.readOnly && !p.disabledTools.includes(t.name));

function InsertDialog({ onClose }: { onClose(markdown: string | null): void }) {
  const { team } = useApp();
  const [apps, setApps] = useState<PluginInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [appId, setAppId] = useState('');
  const [toolName, setToolName] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [running, setRunning] = useState(false);
  const [answer, setAnswer] = useState<string | null>(null);

  useEffect(() => {
    if (!team) return;
    let live = true;
    team.plugins().then(
      (r) => {
        if (!live) return;
        const usable = r.plugins.filter(
          (p) => p.canUse && p.connected && readingTools(p).length > 0,
        );
        setApps(usable);
        if (usable[0]) setAppId(usable[0].id);
      },
      (e: unknown) => live && setError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [team]);

  const app = apps?.find((p) => p.id === appId);
  const tools = app ? readingTools(app) : [];
  const tool = tools.find((t) => t.name === toolName) ?? tools[0];
  const args = argumentsOf(tool?.inputSchema);
  const missing = args.some((a) => a.required && !values[a.name]?.trim());

  const run = async () => {
    if (!team || !app || !tool) return;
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
    <Dialog open onOpenChange={(open) => !open && onClose(null)}>
      <DialogContent title="Insert from an integration" data-testid="integration-insert">
        <div className="flex flex-col gap-3 p-4">
          {apps === null && !error && <Loader2 size={16} className="animate-spin text-muted" />}
          {apps?.length === 0 && (
            <div className="flex flex-col gap-2 text-sm">
              <p className="text-muted">
                Connect an app first (GitHub, Linear, Notion…): its tools that read can then put
                their answers in your pages.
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
          {apps && apps.length > 0 && (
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
              {tool?.description && (
                <p className="line-clamp-2 text-xs text-muted">{tool.description}</p>
              )}
              {args.map((a) => (
                <label
                  key={a.name}
                  className="flex items-center gap-2 text-sm"
                  title={a.description}
                >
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
              <div className="flex justify-end">
                <Button type="submit" disabled={missing || running}>
                  {running && <Loader2 size={14} className="animate-spin" />} Run
                </Button>
              </div>
            </form>
          )}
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
          <div className="flex justify-end gap-2">
            <Button onClick={() => onClose(null)}>Cancel</Button>
            <Button
              variant="primary"
              disabled={!answer || answer === '(No answer)'}
              onClick={() => answer && onClose(answer)}
            >
              Insert
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
