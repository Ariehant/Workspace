import type { DocClient } from '@workspace/core';
import { useEffect, useReducer, useState } from 'react';
import type * as Y from 'yjs';

/** Acquire a doc from the client while mounted; `null` until its stored state is loaded. */
export function useDoc(client: DocClient, docId: string | null): Y.Doc | null {
  const [loaded, setLoaded] = useState<{ id: string; doc: Y.Doc } | null>(null);

  useEffect(() => {
    if (docId === null) return;
    const handle = client.acquire(docId);
    let active = true;
    handle.ready.then(
      () => active && setLoaded({ id: docId, doc: handle.doc }),
      (error: unknown) => console.error(`Failed to open doc ${docId}`, error),
    );
    return () => {
      active = false;
      handle.release();
    };
  }, [client, docId]);

  return loaded && loaded.id === docId ? loaded.doc : null;
}

/** Something that says when it changed: a Y.Doc, or a `Forest` of them. */
interface Changing {
  on(event: 'update', listener: () => void): void;
  off(event: 'update', listener: () => void): void;
}

/** A counter that increments on every change to `doc`, for memoizing derived views. */
export function useDocVersion(doc: Changing | null): number {
  const [version, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!doc) return;
    doc.on('update', bump);
    return () => doc.off('update', bump);
  }, [doc]);
  return version;
}

/** Phones: narrower than 640px. The sidebar is a drawer there, closed by default. */
export const PHONE_QUERY = '(max-width: 639px)';

/** True while the window is phone-sized (follows rotation and resizing). */
export function usePhone(): boolean {
  const [phone, setPhone] = useState(
    () => typeof window !== 'undefined' && window.matchMedia?.(PHONE_QUERY).matches === true,
  );
  useEffect(() => {
    const query = window.matchMedia?.(PHONE_QUERY);
    if (!query) return;
    const update = () => setPhone(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return phone;
}
