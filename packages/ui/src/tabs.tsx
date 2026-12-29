import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from './cn';

export interface SegmentedTab<T extends string> {
  value: T;
  label: ReactNode;
  /** A count after the label ("Connected 3"). */
  count?: number;
}

/**
 * Tabs as a row of pills, with one highlight that slides to the chosen one (a transform, so the
 * compositor moves it). Arrow keys, Home and End move between them, as in any tab list; each
 * tab controls `${id}-panel`.
 */
export function SegmentedTabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
  id,
  className,
}: {
  tabs: SegmentedTab<T>[];
  value: T;
  onChange(value: T): void;
  /** The tab list's accessible name. */
  label: string;
  /** Prefix for the tabs' ids. */
  id: string;
  className?: string;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [pill, setPill] = useState<{ x: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const at = tabs.findIndex((t) => t.value === value);
    const measure = () => {
      const tab = list.current?.querySelectorAll<HTMLElement>('[role="tab"]')[at];
      if (tab) setPill({ x: tab.offsetLeft, width: tab.offsetWidth });
    };
    measure();
    // Labels change width (a count, a font that loads late, the zoom).
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    if (list.current) observer?.observe(list.current);
    return () => observer?.disconnect();
  }, [tabs, value]);

  const onKeyDown = (event: KeyboardEvent) => {
    const at = tabs.findIndex((t) => t.value === value);
    const to =
      event.key === 'ArrowRight'
        ? (at + 1) % tabs.length
        : event.key === 'ArrowLeft'
          ? (at - 1 + tabs.length) % tabs.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? tabs.length - 1
              : null;
    if (to === null) return;
    event.preventDefault();
    onChange(tabs[to]!.value);
    list.current?.querySelectorAll<HTMLElement>('[role="tab"]')[to]?.focus();
  };

  return (
    <div
      ref={list}
      role="tablist"
      aria-label={label}
      onKeyDown={onKeyDown}
      className={cn('relative inline-flex items-center gap-1 rounded-lg p-0.5', className)}
    >
      {pill && (
        <span
          aria-hidden
          data-testid="tabs-highlight"
          className="absolute top-0.5 bottom-0.5 left-0 rounded-md bg-active"
          style={{
            width: pill.width,
            transform: `translateX(${pill.x}px)`,
            transition:
              'transform var(--ws-dur) var(--ws-ease-out), width var(--ws-dur) var(--ws-ease-out)',
          }}
        />
      )}
      {tabs.map((tab) => {
        const selected = tab.value === value;
        return (
          <button
            key={tab.value}
            type="button"
            role="tab"
            id={`${id}-${tab.value}`}
            aria-selected={selected}
            aria-controls={`${id}-panel`}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(tab.value)}
            className={cn(
              'ws-press relative z-10 inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-sm font-medium',
              selected ? 'text-fg' : 'text-muted hover:text-fg',
              // Before it's measured, the chosen tab draws its own highlight.
              selected && !pill && 'bg-active',
            )}
          >
            {tab.label}
            {tab.count !== undefined && (
              <span
                className={cn(
                  'min-w-4 rounded px-1 text-center text-xs tabular-nums',
                  selected ? 'bg-fg/10 text-fg' : 'bg-hover text-muted',
                )}
              >
                {tab.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
