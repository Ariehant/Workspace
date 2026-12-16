import type { CatalogApp, IntegrationColor } from '@workspace/core';

/** Whether a brand colour is too dark to see on a dark background (black marks). */
function dark(hex: string): boolean {
  const n = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.25;
}

/**
 * An app's tile: its logo (in its colour; a dark one in the text's colour, so it shows in
 * both themes), or else its letter on its colour.
 */
export function IntegrationTile({
  app,
  name,
  size = 32,
}: {
  app: CatalogApp | null;
  name: string;
  size?: number;
}) {
  const box = { width: size, height: size };
  if (app?.icon) {
    return (
      <span
        aria-hidden
        data-testid="integration-logo"
        className="flex shrink-0 items-center justify-center rounded-md border border-line bg-surface"
        style={box}
      >
        <svg
          viewBox="0 0 24 24"
          width={Math.round(size * 0.56)}
          height={Math.round(size * 0.56)}
          fill={dark(app.icon.hex) ? 'currentColor' : app.icon.hex}
        >
          <path d={app.icon.path} />
        </svg>
      </span>
    );
  }
  const color: IntegrationColor = app?.color ?? 'gray';
  return (
    <span
      aria-hidden
      data-testid="integration-letter"
      className="flex shrink-0 items-center justify-center rounded-md font-semibold"
      style={{
        ...box,
        fontSize: Math.round(size * 0.44),
        color: `var(--ws-${color})`,
        backgroundColor: `color-mix(in srgb, var(--ws-${color}) 18%, transparent)`,
      }}
    >
      {app?.letter ?? (name.trim()[0] ?? '?').toUpperCase()}
    </span>
  );
}
