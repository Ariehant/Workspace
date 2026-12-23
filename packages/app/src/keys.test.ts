import { describe, expect, it } from 'vitest';
import { acceleratorLabel, keyLabel } from './keys';
import { acceleratorFor, shortcutLabel } from './desktop-settings';

describe('keyLabel', () => {
  it('leaves shortcuts as they are off a Mac', () => {
    expect(keyLabel('Ctrl+K or Ctrl+P', false)).toBe('Ctrl+K or Ctrl+P');
  });

  it('writes them the Mac way on a Mac', () => {
    expect(keyLabel('Ctrl+K', true)).toBe('⌘K');
    expect(keyLabel('Ctrl+K or Ctrl+P', true)).toBe('⌘K or ⌘P');
    expect(keyLabel('Ctrl+Shift+F', true)).toBe('⇧⌘F');
    expect(keyLabel('Ctrl+Alt+1 / 2 / 3', true)).toBe('⌥⌘1 / 2 / 3');
    expect(keyLabel('Ctrl+B, Ctrl+I, Ctrl+U', true)).toBe('⌘B, ⌘I, ⌘U');
    expect(keyLabel('Ctrl+= / Ctrl+- / Ctrl+0', true)).toBe('⌘= / ⌘- / ⌘0');
    expect(keyLabel('Open sidebar (Ctrl+\\)', true)).toBe('Open sidebar (⌘\\)');
    expect(keyLabel('Ctrl+,', true)).toBe('⌘,');
    expect(keyLabel('Ctrl+Enter to save', true)).toBe('⌘↩ to save');
    expect(keyLabel('Ctrl+↵', true)).toBe('⌘↩');
    expect(keyLabel('Ctrl+Shift+↑ / ↓', true)).toBe('⇧⌘↑ / ↓');
  });

  it('keeps Control+Tab, Shift alone and plain text', () => {
    expect(keyLabel('Ctrl+Tab', true)).toBe('⌃Tab');
    expect(keyLabel('Tab / Shift+Tab', true)).toBe('Tab / Shift+Tab');
    expect(keyLabel('Shift+click, then Ctrl+click', true)).toBe('Shift+click, then ⌘-click');
    expect(keyLabel('Quick find (Ctrl+Enter opens it)', true)).toBe('Quick find (⌘↩ opens it)');
  });
});

describe('accelerators', () => {
  it('labels them per system', () => {
    expect(acceleratorLabel('CommandOrControl+Alt+N', false)).toBe('Ctrl+Alt+N');
    expect(acceleratorLabel('CommandOrControl+Alt+N', true)).toBe('⌥⌘N');
    expect(acceleratorLabel('Control+Shift+Space', true)).toBe('⌃⇧Space');
    expect(shortcutLabel('CommandOrControl+Shift+Up', true)).toBe('⇧⌘↑');
  });

  it('records ⌘ as CommandOrControl on a Mac, and Control as itself', () => {
    const key = (over: Partial<Parameters<typeof acceleratorFor>[0]>) => ({
      key: 'n',
      code: 'KeyN',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      ...over,
    });
    expect(acceleratorFor(key({ metaKey: true, altKey: true }), true)).toBe(
      'CommandOrControl+Alt+N',
    );
    expect(acceleratorFor(key({ ctrlKey: true }), true)).toBe('Control+N');
    expect(acceleratorFor(key({ ctrlKey: true, altKey: true }), false)).toBe(
      'CommandOrControl+Alt+N',
    );
  });
});
