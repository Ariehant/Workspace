/**
 * The "Call an integration" step of a button or an automation: which integration (another
 * app's MCP server, turned on in Settings → Integrations) and tool, what each of the tool's arguments is (typed
 * text, or the page's title, content, link or a property), and where its answer goes.
 */
import type { PluginArg, PluginCall, PluginOutput } from '@workspace/core';
import type { Property } from '@workspace/database';
import { useEffect, useState } from 'react';
import { useApp } from '../context';
import type { PluginInfo, PluginToolInfo } from '../team';

const field =
  'h-8 min-w-0 rounded border border-line bg-transparent px-2 text-sm text-fg outline-none focus:border-accent';

/** The workspace's integrations (null while loading; [] without a server). */
export function usePlugins(): PluginInfo[] | null {
  const { team } = useApp();
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(team ? null : []);
  useEffect(() => {
    if (!team) return;
    let live = true;
    team
      .plugins()
      .then((r) => live && setPlugins(r.plugins))
      .catch(() => live && setPlugins([]));
    return () => {
      live = false;
    };
  }, [team]);
  return plugins;
}

/**
 * An integration's tools with their arguments' schemas (the default list leaves schemas
 * out; only step editors and the developer tools ask for them). Null while loading.
 */
export function usePluginTools(pluginId: string | null | undefined): PluginToolInfo[] | null {
  const { team } = useApp();
  const [tools, setTools] = useState<{ id: string; tools: PluginToolInfo[] } | null>(null);
  useEffect(() => {
    if (!team || !pluginId) return;
    let live = true;
    team
      .pluginTools(pluginId)
      .then((r) => live && setTools({ id: pluginId, tools: r.tools }))
      .catch(() => live && setTools({ id: pluginId, tools: [] }));
    return () => {
      live = false;
    };
  }, [team, pluginId]);
  return pluginId && tools?.id === pluginId ? tools.tools : null;
}

export const newPluginCall = (): PluginCall => ({
  pluginId: '',
  tool: '',
  arguments: {},
  output: { kind: 'none' },
});

interface SchemaProperty {
  type?: string | string[];
  description?: string;
  title?: string;
}

/** A tool's arguments, from its input schema: name, type, description, required. */
export function argumentsOf(schema: Record<string, unknown> | undefined) {
  const props = (schema?.properties ?? {}) as Record<string, SchemaProperty>;
  const required = new Set(Array.isArray(schema?.required) ? (schema.required as string[]) : []);
  // Required ones first (the order the tool gave isn't kept when it's stored).
  return Object.entries(props)
    .map(([name, p]) => ({
      name,
      type: Array.isArray(p?.type) ? p.type[0] : (p?.type ?? 'string'),
      description: p?.description ?? p?.title ?? '',
      required: required.has(name),
    }))
    .sort((a, b) => Number(b.required) - Number(a.required) || a.name.localeCompare(b.name));
}

/** A typed value as the argument's type. */
export function typed(type: string | undefined, text: string): unknown {
  if (type === 'number' || type === 'integer') {
    const n = Number(text);
    return text.trim() && Number.isFinite(n) ? n : text;
  }
  if (type === 'boolean') return text === 'true';
  if (type === 'object' || type === 'array') {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

const shown = (value: unknown) =>
  value === undefined || value === null
    ? ''
    : typeof value === 'string'
      ? value
      : JSON.stringify(value);

export function PluginCallEditor({
  call,
  properties,
  page,
  runsAs,
  onChange,
}: {
  call: PluginCall;
  /** Whose access it runs with: a button's presser, or an automation's maker. */
  runsAs: 'presser' | 'maker';
  /** The row's properties (a database's buttons and automations), or null for a page. */
  properties: readonly Property[] | null;
  /** Is there a page (false for a scheduled automation: only typed values)? */
  page: boolean;
  onChange(call: PluginCall): void;
}) {
  const plugins = usePlugins();
  const usable = (plugins ?? []).filter((p) => p.canUse || p.id === call.pluginId);
  const plugin = plugins?.find((p) => p.id === call.pluginId);
  const tools = (plugin?.tools ?? []).filter(
    (t) => !plugin?.disabledTools.includes(t.name) || t.name === call.tool,
  );
  const tool = tools.find((t) => t.name === call.tool);
  const schemas = usePluginTools(call.pluginId || null);
  const args = argumentsOf(schemas?.find((t) => t.name === call.tool)?.inputSchema);
  const setArg = (name: string, arg: PluginArg | null) => {
    const next = { ...call.arguments };
    if (arg) next[name] = arg;
    else delete next[name];
    onChange({ ...call, arguments: next });
  };
  const setOutput = (output: PluginOutput) => onChange({ ...call, output });
  const writable = (properties ?? []).filter((p) =>
    ['text', 'url', 'email', 'phone', 'number', 'checkbox', 'title'].includes(p.type),
  );

  if (plugins && usable.length === 0) {
    return (
      <p className="text-xs text-muted" data-testid="no-plugins">
        No integrations you may use yet. Owners and admins turn them on in Settings → Integrations
        (GitHub, Slack, Linear, Notion… any app with an MCP server).
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-1.5" data-testid="plugin-call">
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Integration"
          value={call.pluginId}
          onChange={(e) => onChange({ ...newPluginCall(), pluginId: e.target.value })}
          className={field}
        >
          <option value="">Choose an app…</option>
          {usable.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        {plugin && (
          <select
            aria-label="Tool"
            value={call.tool}
            onChange={(e) => onChange({ ...call, tool: e.target.value, arguments: {} })}
            className={field}
          >
            <option value="">Choose a tool…</option>
            {tools.map((t) => (
              <option key={t.name} value={t.name}>
                {t.title ?? t.name}
              </option>
            ))}
          </select>
        )}
      </div>
      {plugin && !plugin.connected && (
        <span className="text-xs text-danger" data-testid="integration-not-connected">
          {plugin.auth === 'none'
            ? `${plugin.name} can’t be reached now.`
            : `Connect your ${plugin.name} account in Settings → Integrations: this step runs as you (an automation, as its maker).`}
        </span>
      )}
      {tool?.description && <span className="text-xs text-muted">{tool.description}</span>}
      {tool && !tool.readOnly && (
        <span className="text-xs text-muted">This tool can change things in {plugin?.name}.</span>
      )}
      {args.map((a) => {
        const arg = call.arguments[a.name];
        const source =
          arg?.kind === 'property' ? `property:${arg.propertyId}` : (arg?.kind ?? 'none');
        return (
          <div key={a.name} className="flex flex-wrap items-center gap-2" title={a.description}>
            <span className="w-32 truncate text-muted">
              {a.name}
              {a.required && ' *'}
            </span>
            <select
              aria-label={`Value of ${a.name}`}
              value={source}
              onChange={(e) => {
                const v = e.target.value;
                if (v === 'none') setArg(a.name, null);
                else if (v === 'fixed') setArg(a.name, { kind: 'fixed', value: '' });
                else if (v.startsWith('property:')) {
                  setArg(a.name, { kind: 'property', propertyId: v.slice('property:'.length) });
                } else setArg(a.name, { kind: v as 'title' | 'content' | 'url' });
              }}
              className={field}
            >
              <option value="none">Leave out</option>
              <option value="fixed">Text</option>
              {page && <option value="title">Page title</option>}
              {page && <option value="content">Page content</option>}
              {page && <option value="url">Link to the page</option>}
              {page &&
                (properties ?? []).map((p) => (
                  <option key={p.id} value={`property:${p.id}`}>
                    {p.name}
                  </option>
                ))}
            </select>
            {arg?.kind === 'fixed' && (
              <input
                aria-label={a.name}
                value={shown(arg.value)}
                placeholder={a.description}
                onChange={(e) =>
                  setArg(a.name, { kind: 'fixed', value: typed(a.type, e.target.value) })
                }
                className={`${field} flex-1`}
              />
            )}
          </div>
        );
      })}
      {tool && page && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-32 text-muted">Its answer</span>
          <select
            aria-label="Where the answer goes"
            value={
              call.output.kind === 'property'
                ? `property:${call.output.propertyId}`
                : call.output.kind
            }
            onChange={(e) => {
              const v = e.target.value;
              if (v.startsWith('property:')) {
                setOutput({ kind: 'property', propertyId: v.slice('property:'.length) });
              } else setOutput({ kind: v as 'none' | 'append' });
            }}
            className={field}
          >
            <option value="none">Isn’t kept</option>
            <option value="append">Is added to the page</option>
            {writable.map((p) => (
              <option key={p.id} value={`property:${p.id}`}>
                Goes into {p.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <span className="text-xs text-muted">
        It runs on the server, as {runsAs === 'maker' ? 'you' : 'whoever presses the button'}, and
        what it sends goes to {plugin?.name ?? 'the plugin'}.
      </span>
    </div>
  );
}
