import type { CatalogApp, IntegrationColor } from '@workspace/core';
import {
  CalendarDays,
  CircleCheck,
  Cloud,
  Hash,
  Layers,
  LayoutList,
  Mail,
  NotebookPen,
  Share2,
  Users,
  type LucideIcon,
} from 'lucide-react';

/** Whether a brand colour is too dark to see on a dark background (black marks). */
function dark(hex: string): boolean {
  const n = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.25;
}

/**
 * Apps with no logo we may use (Microsoft took theirs out of Simple Icons; Slack and monday.com
 * were never in it): a plain symbol of what the app is, in white on the app's colour. These are
 * our own drawings (Lucide's icons), not the apps' logos.
 */
const GLYPHS: Readonly<Record<string, { icon: LucideIcon; from: string; to: string }>> = {
  outlook: { icon: Mail, from: '#1490DF', to: '#0A5FB4' },
  'outlook-calendar': { icon: CalendarDays, from: '#1490DF', to: '#0A5FB4' },
  onedrive: { icon: Cloud, from: '#2A9BF0', to: '#0364B8' },
  sharepoint: { icon: Share2, from: '#14A3A7', to: '#036C70' },
  teams: { icon: Users, from: '#7B83EB', to: '#4B53BC' },
  'microsoft-todo': { icon: CircleCheck, from: '#3A8EF0', to: '#1F5BC6' },
  onenote: { icon: NotebookPen, from: '#A33FD6', to: '#6A1A9A' },
  slack: { icon: Hash, from: '#7A2E7D', to: '#4A154B' },
  monday: { icon: LayoutList, from: '#FF5A6E', to: '#E0263F' },
  workspace: { icon: Layers, from: '#55534E', to: '#2F2E2B' },
};

/**
 * An app's tile: its logo (in its colour; a dark one in the text's colour, so it shows in
 * both themes) on a raised square, else our symbol for it on its colour, else its letter.
 */
export function IntegrationTile({
  app,
  name,
  size = 32,
  className,
}: {
  app: CatalogApp | null;
  name: string;
  size?: number;
  className?: string;
}) {
  const box = { width: size, height: size, borderRadius: Math.max(4, Math.round(size * 0.24)) };
  // Tiny tiles (a mail account, a search hit) stay flat; bigger ones sit on the page.
  const raised = size >= 28;
  if (app?.icon) {
    return (
      <span
        aria-hidden
        data-testid="integration-logo"
        className={`flex shrink-0 items-center justify-center bg-tile ${raised ? 'shadow-tile' : ''} ${className ?? ''}`}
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
  const glyph = app ? GLYPHS[app.key] : undefined;
  if (glyph) {
    const Icon = glyph.icon;
    return (
      <span
        aria-hidden
        data-testid="integration-glyph"
        className={`flex shrink-0 items-center justify-center text-white ${raised ? 'shadow-tile' : ''} ${className ?? ''}`}
        style={{ ...box, backgroundImage: `linear-gradient(145deg, ${glyph.from}, ${glyph.to})` }}
      >
        <Icon size={Math.round(size * 0.55)} strokeWidth={size >= 28 ? 2 : 2.25} />
      </span>
    );
  }
  const color: IntegrationColor = app?.color ?? 'gray';
  return (
    <span
      aria-hidden
      data-testid="integration-letter"
      className={`flex shrink-0 items-center justify-center font-semibold ${className ?? ''}`}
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
