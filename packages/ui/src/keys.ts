/**
 * Keyboard shortcuts as each system writes them. The app's handlers take Ctrl or ⌘ alike
 * (`ctrlKey || metaKey`); the labels say Ctrl+K on Linux and Windows and ⌘K on a Mac.
 */

/** Whether this is a Mac (or an iPad or iPhone, whose keyboards have ⌘ too). */
export function isMac(): boolean {
  if (typeof navigator === 'undefined') return false;
  const data = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  const platform = data?.platform || navigator.platform || navigator.userAgent;
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** Mac modifier symbols, in the order macOS writes them (⌃⌥⇧⌘). */
const MAC_MODIFIERS: [names: string[], symbol: string][] = [
  [['Control'], '⌃'],
  [['Alt', 'Option'], '⌥'],
  [['Shift'], '⇧'],
  [['Ctrl', 'CommandOrControl', 'CmdOrCtrl', 'Command', 'Cmd', 'Super', 'Meta'], '⌘'],
];

const MAC_KEYS: Record<string, string> = {
  Enter: '↩',
  '↵': '↩',
  Up: '↑',
  Down: '↓',
  Left: '←',
  Right: '→',
  Backspace: '⌫',
  Delete: '⌦',
  Escape: '⎋',
  Esc: '⎋',
  Space: 'Space',
};

/** One combination (`Ctrl+Shift+K`) the Mac way (`⇧⌘K`). `Ctrl` means "Ctrl or ⌘". */
function macCombo(combo: string): string {
  const parts = combo.split('+');
  // `Ctrl++`: the key is the plus itself.
  if (parts.at(-1) === '' && parts.length > 1) {
    parts.splice(-2, 2, '+');
  }
  const key = parts.pop() ?? '';
  // Ctrl+Tab is Control+Tab on a Mac too (⌘Tab switches apps).
  const mods = key === 'Tab' ? parts.map((p) => (p === 'Ctrl' ? 'Control' : p)) : parts;
  const symbols = MAC_MODIFIERS.filter(([names]) => names.some((n) => mods.includes(n))).map(
    ([, symbol]) => symbol,
  );
  return `${symbols.join('')}${MAC_KEYS[key] ?? key}`;
}

/** Combinations in running text: `Ctrl+K or Ctrl+P`, `Ctrl+B, Ctrl+I`, `Alt+← / Alt+→`. */
const COMBO = /\b(?:(?:Ctrl|Alt|Shift)\+)+(?:\+|[^\s,/]+|[,/])/g;

/**
 * A shortcut, or text with shortcuts in it, as this system writes them: unchanged off a Mac,
 * `⌘K or ⌘P` for `Ctrl+K or Ctrl+P` on one. Only combinations with Ctrl or Alt change
 * (`Shift+click` stays as it is).
 */
export function keyLabel(text: string, mac: boolean = isMac()): string {
  if (!mac) return text;
  return text
    .replace(/\bCtrl\+click\b/g, '⌘-click')
    .replace(COMBO, (combo) => (/\b(?:Ctrl|Alt)\+/.test(combo) ? macCombo(combo) : combo));
}

/** An Electron accelerator (`CommandOrControl+Alt+N`) as people read it. */
export function acceleratorLabel(accelerator: string, mac: boolean = isMac()): string {
  if (!mac) {
    return accelerator
      .split('+')
      .map((part) =>
        part === 'CommandOrControl' || part === 'CmdOrCtrl' || part === 'Control' ? 'Ctrl' : part,
      )
      .join('+');
  }
  const parts = accelerator.split('+');
  const key = parts.pop() ?? '';
  const symbols = MAC_MODIFIERS.filter(([names]) => names.some((n) => parts.includes(n))).map(
    ([, symbol]) => symbol,
  );
  return `${symbols.join('')}${MAC_KEYS[key] ?? key}`;
}
