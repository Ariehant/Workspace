import { catalogApp } from '@workspace/core';

/** Whether a brand colour is too dark to see on a dark background (black marks). */
function dark(hex: string): boolean {
  const n = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.25;
}

/**
 * A connected app's small mark, inline with text: its logo (a dark one in the text's colour,
 * so it shows in both themes), else its letter.
 */
export function AppIcon({
  catalogKey,
  name,
  size = 14,
}: {
  catalogKey: string | null | undefined;
  name: string;
  size?: number;
}) {
  const app = catalogApp(catalogKey ?? null);
  if (app?.icon) {
    return (
      <svg
        aria-hidden
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill={dark(app.icon.hex) ? 'currentColor' : app.icon.hex}
        className="shrink-0"
        data-testid="app-icon"
      >
        <path d={app.icon.path} />
      </svg>
    );
  }
  const color = app?.color ?? 'gray';
  return (
    <span
      aria-hidden
      className="inline-flex shrink-0 items-center justify-center rounded-sm font-semibold"
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.7),
        color: `var(--ws-${color})`,
        backgroundColor: `color-mix(in srgb, var(--ws-${color}) 18%, transparent)`,
      }}
    >
      {app?.letter ?? (name.trim()[0] ?? '?').toUpperCase()}
    </span>
  );
}
