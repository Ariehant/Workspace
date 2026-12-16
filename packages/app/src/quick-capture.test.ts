import { createPage, getPage } from '@workspace/core';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { acceleratorFor, shortcutLabel } from './desktop-settings';
import { captureTargets } from './quick-capture';

const key = (
  init: Partial<{
    key: string;
    code: string;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    metaKey: boolean;
  }>,
) => ({
  key: '',
  code: '',
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...init,
});

describe('the quick-capture shortcut', () => {
  it('reads a key press as an accelerator', () => {
    expect(acceleratorFor(key({ key: 'n', code: 'KeyN', ctrlKey: true, altKey: true }))).toBe(
      'CommandOrControl+Alt+N',
    );
    expect(acceleratorFor(key({ key: 'F9', code: 'F9' }))).toBe('F9');
    expect(acceleratorFor(key({ key: ' ', code: 'Space', metaKey: true }))).toBe('Super+Space');
    // A letter alone, or with Shift only, would fire while typing.
    expect(acceleratorFor(key({ key: 'n', code: 'KeyN' }))).toBeNull();
    expect(acceleratorFor(key({ key: 'N', code: 'KeyN', shiftKey: true }))).toBeNull();
    // Only modifiers so far.
    expect(acceleratorFor(key({ key: 'Control', code: 'ControlLeft', ctrlKey: true }))).toBeNull();
  });

  it('shows it as people read it', () => {
    expect(shortcutLabel('CommandOrControl+Alt+N')).toBe('Ctrl+Alt+N');
  });
});

describe('captureTargets', () => {
  it('lists the databases that can be edited, the ones used lately first', () => {
    const doc = new Y.Doc();
    const a = createPage(doc, { title: 'Bugs', kind: 'database' });
    const b = createPage(doc, { title: 'Agenda', kind: 'database' });
    const c = createPage(doc, { title: 'Read only', kind: 'database' });
    createPage(doc, { title: 'Notes' });
    const targets = captureTargets(doc, (id) => id !== c, [a]);
    expect(targets.map((t) => t.title)).toEqual(['Bugs', 'Agenda']);
    expect(getPage(doc, b)?.kind).toBe('database');
  });
});
