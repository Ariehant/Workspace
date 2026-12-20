import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { addAiContext, MAX_AI_CONTEXT, readAiContext, removeAiContext } from './ai-context';

const entry = (n: number) => ({
  id: `id-${n}`,
  app: 'GitHub',
  catalogKey: 'github',
  type: 'issue',
  title: `Issue ${n}`,
  subtitle: `#${n} · lab/arm`,
  url: `https://github.com/lab/arm/issues/${n}`,
});

describe('page AI context', () => {
  it('keeps each thing once, in order, and takes them off again', () => {
    const doc = new Y.Doc();
    addAiContext(doc, entry(1));
    addAiContext(doc, entry(2));
    addAiContext(doc, { ...entry(1), id: 'other-id' }); // the same link: moved to the end
    expect(readAiContext(doc).map((e) => e.id)).toEqual(['id-2', 'other-id']);
    removeAiContext(doc, 'id-2');
    expect(readAiContext(doc).map((e) => e.title)).toEqual(['Issue 1']);
  });

  it('keeps only what it should: no script links, a limit, nothing malformed', () => {
    const doc = new Y.Doc();
    addAiContext(doc, { ...entry(1), url: 'javascript:alert(1)' });
    expect(readAiContext(doc)[0]!.url).toBeNull();
    doc.getArray('aiContext').push([{ nonsense: true }, 'text']);
    expect(readAiContext(doc)).toHaveLength(1);
    for (let n = 2; n < MAX_AI_CONTEXT + 5; n++) addAiContext(doc, entry(n));
    expect(readAiContext(doc).length).toBeLessThanOrEqual(MAX_AI_CONTEXT);
    expect(readAiContext(doc).at(-1)!.id).toBe(`id-${MAX_AI_CONTEXT + 4}`);
  });
});
