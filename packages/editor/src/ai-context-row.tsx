import {
  observeAiContext,
  readAiContext,
  removeAiContext,
  type AiContextEntry,
} from '@workspace/core';
import { Sparkles, X } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import type * as Y from 'yjs';
import { AppIcon } from './app-icon';

function useAiContext(doc: Y.Doc): AiContextEntry[] {
  const key = useSyncExternalStore(
    (listener) => observeAiContext(doc, listener),
    () =>
      readAiContext(doc)
        .map((e) => e.id)
        .join('\n'),
  );
  return key ? readAiContext(doc) : [];
}

/**
 * The page's AI context: things from the person's apps pinned for AI apps (Connect AI) to
 * read with the page, each a removable pill. Hidden while there are none.
 */
export function AiContextRow({ doc, editable }: { doc: Y.Doc; editable: boolean }) {
  const entries = useAiContext(doc);
  if (entries.length === 0) return null;
  return (
    <div
      className="mb-3 flex flex-wrap items-center gap-1.5 text-xs"
      data-testid="ai-context"
      aria-label="AI context"
    >
      <span
        className="flex items-center gap-1 text-muted"
        title="AI apps connected with Connect AI read these with this page"
      >
        <Sparkles size={12} aria-hidden /> AI context
      </span>
      {entries.map((e) => (
        <span
          key={e.id}
          data-testid="context-pill"
          title={e.path?.length ? e.path.join(' › ') : e.subtitle || e.title}
          className="flex h-6 max-w-64 items-center gap-1 rounded-full border border-line bg-surface pl-2 pr-1"
        >
          <AppIcon catalogKey={e.catalogKey} name={e.app} size={12} />
          {e.url ? (
            <a
              href={e.url}
              target="_blank"
              rel="noopener noreferrer"
              className="truncate hover:underline"
            >
              {pillLabel(e)}
            </a>
          ) : (
            <span className="truncate">{pillLabel(e)}</span>
          )}
          {editable && (
            <button
              type="button"
              aria-label={`Remove ${e.title} from AI context`}
              onClick={() => removeAiContext(doc, e.id)}
              className="flex size-4 items-center justify-center rounded-full text-muted hover:bg-hover hover:text-fg"
            >
              <X size={11} />
            </button>
          )}
        </span>
      ))}
    </div>
  );
}

/** A drilled-to thing shows what it is in (`AReX-Drone › main`); the rest, their title. */
const pillLabel = (e: AiContextEntry) =>
  e.parent && e.parent.length <= 24 ? `${e.parent} › ${e.title}` : e.title;
