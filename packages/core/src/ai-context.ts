/**
 * A page's AI context: things from the person's connected apps (an issue, a Google Doc, an
 * email) pinned to the page for AI apps to read with it (Connect AI's `get_ai_context`).
 * Only what they are is kept in the page (app, title, link, and the server's opaque id to
 * read them again); their contents are read when an AI app asks, as whoever asks, with
 * their own connections.
 */
import type * as Y from 'yjs';

export const AI_CONTEXT_FIELD = 'aiContext';
/** At most this many things per page. */
export const MAX_AI_CONTEXT = 20;

export interface AiContextEntry {
  /** The server's opaque id for the thing (read it again with it). */
  id: string;
  app: string;
  catalogKey: string | null;
  type: string;
  title: string;
  subtitle: string;
  url: string | null;
  /** Where it is in its app, from the app down (a drilled-to thing). */
  path?: string[];
  /** The thing it is in, for a short label (`AReX-Drone` for a branch). */
  parent?: string;
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');

function clean(value: unknown): AiContextEntry | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const id = str(v.id, 4096);
  const title = str(v.title, 500);
  if (!id || !title) return null;
  const url = str(v.url, 2048);
  const path = Array.isArray(v.path)
    ? v.path
        .filter((p): p is string => typeof p === 'string')
        .slice(0, 16)
        .map((p) => p.slice(0, 200))
    : [];
  return {
    id,
    app: str(v.app, 100),
    catalogKey: typeof v.catalogKey === 'string' ? v.catalogKey.slice(0, 64) : null,
    type: str(v.type, 60),
    title,
    subtitle: str(v.subtitle, 300),
    url: /^https?:\/\//i.test(url) ? url : null,
    ...(path.length > 0 && { path }),
    ...(typeof v.parent === 'string' && v.parent && { parent: v.parent.slice(0, 200) }),
  };
}

const list = (doc: Y.Doc) => doc.getArray<unknown>(AI_CONTEXT_FIELD);

/** The page's AI context, in the order it was added. */
export function readAiContext(doc: Y.Doc): AiContextEntry[] {
  return list(doc)
    .toArray()
    .map(clean)
    .filter((e): e is AiContextEntry => e !== null);
}

/** Pin a thing to the page's AI context (once; the oldest go past the limit). */
export function addAiContext(doc: Y.Doc, entry: AiContextEntry): void {
  const kept = clean(entry);
  if (!kept) return;
  const arr = list(doc);
  doc.transact(() => {
    const items = arr.toArray().map(clean);
    const same = items.findIndex((e) => e && (e.id === kept.id || (e.url && e.url === kept.url)));
    if (same >= 0) arr.delete(same, 1);
    arr.push([kept]);
    if (arr.length > MAX_AI_CONTEXT) arr.delete(0, arr.length - MAX_AI_CONTEXT);
  });
}

/** Take a thing off the page's AI context. */
export function removeAiContext(doc: Y.Doc, id: string): void {
  const arr = list(doc);
  doc.transact(() => {
    for (let i = arr.length - 1; i >= 0; i--) {
      if (clean(arr.get(i))?.id === id) arr.delete(i, 1);
    }
  });
}

/** Follow changes to the page's AI context. */
export function observeAiContext(doc: Y.Doc, listener: () => void): () => void {
  const arr = list(doc);
  arr.observe(listener);
  return () => arr.unobserve(listener);
}
