import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { describe, expect, it } from 'vitest';
import type { UiBridgeHandle } from '../services';
import { mathExtensions, mathMacros, setMathMacros } from './math';

const bridge = { current: {} } as UiBridgeHandle;
// Headless (no DOM here): JSON content and no element.
const editor = () =>
  new Editor({
    element: null,
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
    extensions: [StarterKit, ...mathExtensions(bridge)],
  });

describe('math macros', () => {
  it('sets the macros equations render with', () => {
    const e = editor();
    setMathMacros(e, { '\\R': '\\mathbb{R}' });
    expect(mathMacros(e)).toEqual({ '\\R': '\\mathbb{R}' });
    e.destroy();
  });

  it('leaves a destroyed editor alone (TipTap empties its storage)', () => {
    // A nested editor (a synced block's) can be destroyed while the macros still change:
    // this threw, and took the synced block's view down with it.
    const e = editor();
    e.destroy();
    expect(() => setMathMacros(e, { '\\R': '\\mathbb{R}' })).not.toThrow();
  });
});
