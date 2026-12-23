/**
 * Things shared to the phone apps from other apps (Share → Workspace), passed to the shared UI
 * (`Platform.onShared`). A share that arrives before the UI listens, such as the one that opened
 * the app, waits here.
 */
import type { SharedItem } from '@workspace/app';

const waiting: SharedItem[] = [];
const listeners = new Set<(item: SharedItem) => void>();

/** A share arrived (from the native bridge). */
export function share(item: SharedItem) {
  if (listeners.size === 0) waiting.push(item);
  for (const listener of listeners) listener(item);
}

/** Listen for shares; ones that arrived before anyone listened come first. */
export function onShared(listener: (item: SharedItem) => void): () => void {
  listeners.add(listener);
  for (const item of waiting.splice(0)) listener(item);
  return () => listeners.delete(listener);
}
