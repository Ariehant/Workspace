/**
 * An app's developer tools (owners and admins, in its settings, folded away): run one of its
 * tools that only read, with arguments written as JSON, and see its raw answer. The default
 * screens never show tools' schemas or raw answers; this is where they are.
 */
import { Button } from '@workspace/ui';
import { useMemo, useState } from 'react';
import { usePluginTools } from './plugins/plugin-call-editor';
import type { PluginInfo, TeamApi } from './team';

const field =
  'h-8 min-w-0 rounded border border-line bg-transparent px-2 text-sm text-fg outline-none focus:border-accent';

/** A starting point for a tool's arguments: each of its properties, empty. */
function skeleton(schema: Record<string, unknown> | undefined): string {
  const props = (schema?.properties ?? {}) as Record<string, { type?: string | string[] }>;
  const out: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(props)) {
    const type = Array.isArray(p?.type) ? p.type[0] : p?.type;
    out[name] = type === 'number' || type === 'integer' ? 0 : type === 'boolean' ? false : '';
  }
  return JSON.stringify(out, null, 2);
}

export function DeveloperTools({ plugin, team }: { plugin: PluginInfo; team: TeamApi }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="rounded-md bg-hover/40 p-2"
      data-testid="developer-tools"
      onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}
    >
      <summary className="cursor-pointer text-xs text-muted">Developer tools</summary>
      {open && <Runner plugin={plugin} team={team} />}
    </details>
  );
}

function Runner({ plugin, team }: { plugin: PluginInfo; team: TeamApi }) {
  const tools = usePluginTools(plugin.id);
  const readers = useMemo(
    () => (tools ?? []).filter((t) => t.readOnly && !plugin.disabledTools.includes(t.name)),
    [tools, plugin.disabledTools],
  );
  const [name, setName] = useState('');
  const [args, setArgs] = useState('{}');
  const [answer, setAnswer] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const tool = readers.find((t) => t.name === name);
  if (tools === null) return <p className="mt-2 text-xs text-faint">Loading its tools…</p>;
  if (!plugin.connected) {
    return <p className="mt-2 text-xs text-faint">Connect your account to try its tools.</p>;
  }
  return (
    <form
      className="mt-2 flex flex-col gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (!tool) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(args || '{}') as Record<string, unknown>;
        } catch {
          setAnswer('The arguments aren’t valid JSON.');
          return;
        }
        setBusy(true);
        team
          .runIntegration(plugin.id, tool.name, parsed)
          .then(
            (r) => setAnswer(r.text),
            (err: unknown) => setAnswer(err instanceof Error ? err.message : String(err)),
          )
          .finally(() => setBusy(false));
      }}
    >
      <select
        aria-label={`Tool of ${plugin.name} to run`}
        value={name}
        onChange={(e) => {
          setName(e.target.value);
          setArgs(skeleton(readers.find((t) => t.name === e.target.value)?.inputSchema));
          setAnswer(null);
        }}
        className={field}
      >
        <option value="">Choose a tool that only reads…</option>
        {readers.map((t) => (
          <option key={t.name} value={t.name}>
            {t.title ?? t.name}
          </option>
        ))}
      </select>
      {tool && (
        <>
          <textarea
            aria-label="Arguments (JSON)"
            value={args}
            onChange={(e) => setArgs(e.target.value)}
            rows={5}
            spellCheck={false}
            className="rounded border border-line bg-transparent p-2 font-mono text-xs outline-none focus:border-accent"
          />
          <Button type="submit" className="self-start" disabled={busy}>
            Run
          </Button>
        </>
      )}
      {answer !== null && (
        <pre className="max-h-60 overflow-auto whitespace-pre-wrap rounded bg-surface p-2 text-xs">
          {answer}
        </pre>
      )}
    </form>
  );
}
