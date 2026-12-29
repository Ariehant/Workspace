/**
 * One Settings window (Phase 8 N8, #27): every setting in one place, a section each,
 * listed on the left. The menu items and buttons that used to open each dialog open it at
 * their section.
 */
import { NOTIFICATION_KINDS, formatZoom, stepZoom, type NotificationKind } from '@workspace/core';
import {
  Button,
  Dialog,
  DialogContent,
  cn,
  type MotionPreference,
  type ThemePreference,
} from '@workspace/ui';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { KIND_LABELS } from '../inbox';
import type { NotificationsPlatform, ZoomPlatform } from '../platform';
import { useZoomFactor } from '../sidebar';

import { SettingsEmbedded, SettingsShell } from './shell';

export type SettingsSection =
  | 'account'
  | 'appearance'
  | 'region'
  | 'notifications'
  | 'emoji'
  | 'linkedFolders'
  | 'integrations'
  | 'desktop'
  | 'localAgents'
  | 'members'
  | 'teamspaces'
  | 'security'
  | 'sync'
  | 'shortcuts'
  | 'about';

export interface SettingsPanel {
  id: SettingsSection;
  label: string;
  icon: ReactNode;
  content: ReactNode;
}

export function SettingsWindow({
  panels,
  section,
  onSection,
  onClose,
}: {
  /** The sections this host and workspace have, in order. */
  panels: SettingsPanel[];
  section: SettingsSection;
  onSection(section: SettingsSection): void;
  onClose(): void;
}) {
  const current = panels.find((p) => p.id === section) ?? panels[0]!;
  const tabs = useRef<HTMLDivElement>(null);
  // Up and down move between sections, as in a vertical tab list.
  const onKeyDown = (event: React.KeyboardEvent) => {
    const at = panels.findIndex((p) => p.id === current.id);
    const to =
      event.key === 'ArrowDown'
        ? (at + 1) % panels.length
        : event.key === 'ArrowUp'
          ? (at - 1 + panels.length) % panels.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? panels.length - 1
              : null;
    if (to === null) return;
    event.preventDefault();
    onSection(panels[to]!.id);
    tabs.current?.querySelectorAll<HTMLElement>('[role="tab"]')[to]?.focus();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title="Settings"
        hideTitle
        data-testid="settings-window"
        className="top-[6vh] flex h-[min(720px,88vh)] w-[min(960px,calc(100vw-32px))] overflow-hidden p-0"
      >
        <nav
          aria-label="Settings"
          className="flex w-52 shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-line bg-sidebar p-2"
        >
          <h2 className="px-2 pt-2 pb-1 text-xs font-medium text-muted">Settings</h2>
          <div
            ref={tabs}
            role="tablist"
            aria-orientation="vertical"
            aria-label="Settings sections"
            onKeyDown={onKeyDown}
            className="flex flex-col gap-0.5"
          >
            {panels.map((p) => (
              <button
                key={p.id}
                type="button"
                role="tab"
                id={`settings-tab-${p.id}`}
                aria-selected={p.id === current.id}
                aria-controls="settings-panel"
                tabIndex={p.id === current.id ? 0 : -1}
                onClick={() => onSection(p.id)}
                className={cn(
                  'flex h-8 items-center gap-2 rounded-md px-2 text-left text-sm text-muted transition-colors duration-100 hover:bg-hover hover:text-fg',
                  p.id === current.id && 'bg-active font-medium text-fg',
                )}
              >
                {p.icon}
                {p.label}
              </button>
            ))}
          </div>
        </nav>
        <div
          id="settings-panel"
          role="tabpanel"
          aria-labelledby={`settings-tab-${current.id}`}
          className="min-w-0 flex-1 overflow-y-auto pb-4"
        >
          {/* Each section rises in when it's chosen (keyed, so it starts again). */}
          <div key={current.id} className="ws-rise">
            <SettingsEmbedded.Provider value>{current.content}</SettingsEmbedded.Provider>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const THEMES: [ThemePreference, string][] = [
  ['system', 'Use system setting'],
  ['light', 'Light'],
  ['dark', 'Dark'],
];

const MOTIONS: [MotionPreference, string, string][] = [
  ['auto', 'Automatic', 'Simple on computers with little memory'],
  ['full', 'Full', 'Springy windows and menus, lists that rise in'],
  ['light', 'Simple', 'Quick fades, made for little memory'],
  ['off', 'Off', 'Nothing moves'],
];

/** A choice drawn as a card (a radio underneath, for keys and screen readers). */
function OptionCard({
  name,
  checked,
  onChange,
  label,
  hint,
  children,
}: {
  name: string;
  checked: boolean;
  onChange(): void;
  label: string;
  hint?: string;
  children?: ReactNode;
}) {
  const hintId = useId();
  return (
    <label
      className={cn(
        'group ws-press relative flex cursor-pointer flex-col gap-2 rounded-lg bg-card p-2 shadow-card hover:bg-card-hover',
        'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent',
        checked && 'ring-2 ring-accent',
      )}
    >
      <input
        type="radio"
        name={name}
        checked={checked}
        onChange={onChange}
        aria-label={label}
        aria-describedby={hint ? hintId : undefined}
        // Over the whole card, unseen: a click anywhere picks it.
        className="absolute inset-0 m-0 size-full cursor-pointer opacity-0"
      />
      {children}
      <span className="flex flex-col px-0.5">
        <span className="text-sm font-medium text-fg">{label}</span>
        {hint && (
          <span id={hintId} className="text-xs text-muted">
            {hint}
          </span>
        )}
      </span>
    </label>
  );
}

/** A small window in a theme's colours. */
function ThemePreview({ theme }: { theme: ThemePreference }) {
  const half = (dark: boolean) => (
    <span className={cn('flex h-full flex-1', dark ? 'bg-[#191919]' : 'bg-white')}>
      <span className={cn('h-full w-1/3', dark ? 'bg-[#202020]' : 'bg-[#f8f8f7]')} />
      <span className="flex flex-1 flex-col gap-1 p-1.5">
        <span className={cn('h-1.5 w-3/4 rounded-full', dark ? 'bg-[#d4d4d4]' : 'bg-[#37352f]')} />
        <span className={cn('h-1 w-full rounded-full', dark ? 'bg-[#4a4a4a]' : 'bg-[#e3e2e0]')} />
        <span className={cn('h-1 w-5/6 rounded-full', dark ? 'bg-[#4a4a4a]' : 'bg-[#e3e2e0]')} />
        <span className="mt-auto h-2 w-1/3 rounded-sm bg-[#2383e2]" />
      </span>
    </span>
  );
  return (
    <span aria-hidden className="ws-lift flex h-16 overflow-hidden rounded-md shadow-tile">
      {theme === 'system' ? (
        <>
          {half(false)}
          {half(true)}
        </>
      ) : (
        half(theme === 'dark')
      )}
    </span>
  );
}

/** Three bars that show the level on hover: rising one after another, fading, or still. */
function MotionPreview({ motion }: { motion: MotionPreference }) {
  return (
    <span
      aria-hidden
      data-preview={motion}
      className="ws-motion-preview flex h-10 items-end justify-center gap-1 rounded-md bg-hover px-2 pb-2"
    >
      {[0.55, 0.85, 0.7].map((h, i) => (
        <span
          key={i}
          className="w-2 rounded-sm bg-accent"
          style={{ height: `${h * 100}%`, ['--i' as string]: i }}
        />
      ))}
    </span>
  );
}

/** Settings → Appearance: the theme, how much things move, and the zoom (desktop). */
export function AppearancePanel({
  theme,
  onTheme,
  motion,
  onMotion,
  zoom,
}: {
  theme: ThemePreference;
  onTheme(theme: ThemePreference): void;
  motion?: MotionPreference;
  onMotion?(motion: MotionPreference): void;
  zoom?: ZoomPlatform;
}) {
  const factor = useZoomFactor(zoom);
  return (
    <SettingsShell title="Appearance" onClose={() => {}} data-testid="appearance-settings">
      <div className="flex flex-col gap-6 p-4 pt-3 text-sm">
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-xs font-medium text-muted">Theme</legend>
          <div className="grid grid-cols-3 gap-3">
            {THEMES.map(([value, label]) => (
              <OptionCard
                key={value}
                name="theme"
                checked={theme === value}
                onChange={() => onTheme(value)}
                label={label}
              >
                <ThemePreview theme={value} />
              </OptionCard>
            ))}
          </div>
        </fieldset>
        {motion && onMotion && (
          <fieldset className="flex flex-col gap-2" data-testid="motion-settings">
            <legend className="mb-2 text-xs font-medium text-muted">Animations</legend>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {MOTIONS.map(([value, label, hint]) => (
                <OptionCard
                  key={value}
                  name="motion"
                  checked={motion === value}
                  onChange={() => onMotion(value)}
                  label={label}
                  hint={hint}
                >
                  <MotionPreview motion={value} />
                </OptionCard>
              ))}
            </div>
            <p className="text-xs text-faint">
              Animations move only what the graphics card can move by itself, so they stay smooth
              and use almost no memory. “Reduce motion” in the system settings turns them off.
            </p>
          </fieldset>
        )}
        {zoom && factor !== null && (
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted" id="zoom-label">
              Zoom (every window)
            </span>
            <div className="flex items-center gap-2" role="group" aria-labelledby="zoom-label">
              <Button
                variant="ghost"
                className="border border-line"
                onClick={() => zoom.set(stepZoom(factor, 'out'))}
              >
                Zoom out
              </Button>
              <span className="w-14 text-center tabular-nums" data-testid="zoom-level">
                {formatZoom(factor)}
              </span>
              <Button
                variant="ghost"
                className="border border-line"
                onClick={() => zoom.set(stepZoom(factor, 'in'))}
              >
                Zoom in
              </Button>
              <Button variant="ghost" disabled={factor === 1} onClick={() => zoom.set(1)}>
                Actual size
              </Button>
            </div>
          </div>
        )}
      </div>
    </SettingsShell>
  );
}

/** Settings → Notifications: which kinds show as system notifications (desktop), and email. */
export function NotificationsPanel({
  notifications,
  email,
}: {
  notifications?: NotificationsPlatform;
  /** The email digest setting (a server workspace). */
  email?: ReactNode;
}) {
  const kinds = notifications?.systemKinds;
  const [value, setValue] = useState<Partial<Record<NotificationKind, boolean>> | null>(null);
  useEffect(() => {
    kinds?.get().then(setValue, () => setValue({}));
  }, [kinds]);
  return (
    <SettingsShell title="Notifications" onClose={() => {}} data-testid="notification-settings">
      <div className="flex flex-col gap-5 p-4 pt-3 text-sm">
        {kinds && value && (
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1 text-xs font-medium text-muted">Desktop notifications</legend>
            {NOTIFICATION_KINDS.map((kind) => (
              <label key={kind} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={value[kind] !== false}
                  onChange={() => {
                    const next = { ...value, [kind]: value[kind] === false };
                    setValue(next);
                    kinds.set(next);
                  }}
                />
                {KIND_LABELS[kind]}
              </label>
            ))}
          </fieldset>
        )}
        {email}
        {!kinds && !email && (
          <p className="text-muted">
            Mentions, replies and reminders arrive in your inbox, in the sidebar.
          </p>
        )}
      </div>
    </SettingsShell>
  );
}
