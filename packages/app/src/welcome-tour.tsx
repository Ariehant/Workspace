/**
 * The first-run welcome (desktop): the first time the app opens on a new install, the logo
 * draws itself in and a few short steps follow: the look (light, dark or the system's), where
 * the work lives (this computer, or a server too) and bringing notes in. Each can be skipped,
 * and Esc skips the rest. People who ask their system for less motion get no animation.
 */
import { Button, type ThemePreference } from '@workspace/ui';
import { Cloud, Download, Laptop, Monitor, Moon, Sparkles, Sun } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';

export type WelcomeNext = 'sync' | 'import' | null;

type Step = 'hello' | 'look' | 'where' | 'bring';

/** The steps shown: the sync and import steps only where the app has them. */
export function welcomeSteps(options: { sync: boolean; import: boolean }): Step[] {
  return [
    'hello',
    'look',
    ...(options.sync ? (['where'] as const) : []),
    ...(options.import ? (['bring'] as const) : []),
  ];
}

/** Workspace's mark, the W in its rounded square, drawing itself in. */
export function AnimatedMark({ size = 96 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      aria-hidden
      className="ws-welcome-mark"
      data-testid="welcome-mark"
    >
      <rect width="100" height="100" rx="20" className="ws-welcome-tile" />
      <polygon
        points="18,28 33,28 45,51 37.5,64"
        className="ws-welcome-stroke"
        style={{ animationDelay: '380ms' }}
      />
      <polygon
        points="41,28 59,28 50,43.5"
        className="ws-welcome-stroke"
        style={{ animationDelay: '520ms' }}
      />
      <polygon
        points="67,28 82,28 62.5,64 55,51"
        className="ws-welcome-stroke"
        style={{ animationDelay: '660ms' }}
      />
    </svg>
  );
}

function Choice(props: {
  selected: boolean;
  onSelect: () => void;
  icon: ReactNode;
  title: string;
  detail: string;
  testId?: string;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={props.selected}
      onClick={props.onSelect}
      className={`flex flex-1 flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors ${
        props.selected ? 'border-accent bg-hover' : 'border-line hover:bg-hover'
      }`}
      data-testid={props.testId}
    >
      <span className="flex items-center gap-2 text-sm font-medium text-fg">
        {props.icon}
        {props.title}
      </span>
      <span className="text-xs text-muted">{props.detail}</span>
    </button>
  );
}

export function WelcomeTour(props: {
  theme: ThemePreference;
  onTheme: (theme: ThemePreference) => void;
  canSync: boolean;
  canImport: boolean;
  /** Done (or skipped): what to open next, if anything. */
  onDone: (next: WelcomeNext) => void;
}) {
  const steps = welcomeSteps({ sync: props.canSync, import: props.canImport });
  const [index, setIndex] = useState(0);
  const [where, setWhere] = useState<'here' | 'sync'>('here');
  const [bring, setBring] = useState<'fresh' | 'import'>('fresh');
  const step = steps[index]!;
  const last = index === steps.length - 1;
  const dialog = useRef<HTMLDivElement>(null);

  const finish = (skipped = false) => {
    if (skipped) props.onDone(null);
    else props.onDone(where === 'sync' ? 'sync' : bring === 'import' ? 'import' : null);
  };

  useEffect(() => {
    dialog.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus();
  }, [index]);

  return (
    <div
      className="ws-welcome-backdrop fixed inset-0 z-50 flex items-center justify-center bg-surface"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          finish(true);
        }
      }}
      data-testid="welcome-tour"
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="welcome-title"
        className="flex w-full max-w-md flex-col items-center gap-5 px-6 text-center"
      >
        {/* A new key per step: each one plays its entrance. */}
        <div key={step} className="ws-welcome-step flex w-full flex-col items-center gap-5">
          {step === 'hello' && (
            <>
              <AnimatedMark />
              <div className="flex flex-col gap-2">
                <h1 id="welcome-title" className="ws-welcome-rise text-2xl font-semibold">
                  Welcome to Workspace
                </h1>
                <p
                  className="ws-welcome-rise text-sm text-muted"
                  style={{ animationDelay: '900ms' }}
                >
                  Notes, docs and databases that live on your computer and work offline.
                </p>
              </div>
            </>
          )}
          {step === 'look' && (
            <>
              <h1 id="welcome-title" className="text-xl font-semibold">
                How should it look?
              </h1>
              <div role="radiogroup" aria-label="Theme" className="flex w-full gap-2">
                <Choice
                  selected={props.theme === 'light'}
                  onSelect={() => props.onTheme('light')}
                  icon={<Sun size={15} />}
                  title="Light"
                  detail="Light pages"
                  testId="welcome-theme-light"
                />
                <Choice
                  selected={props.theme === 'dark'}
                  onSelect={() => props.onTheme('dark')}
                  icon={<Moon size={15} />}
                  title="Dark"
                  detail="Easy at night"
                  testId="welcome-theme-dark"
                />
                <Choice
                  selected={props.theme === 'system'}
                  onSelect={() => props.onTheme('system')}
                  icon={<Monitor size={15} />}
                  title="System"
                  detail="Follows your computer"
                  testId="welcome-theme-system"
                />
              </div>
              <p className="text-xs text-faint">Change it any time in Settings → Appearance.</p>
            </>
          )}
          {step === 'where' && (
            <>
              <h1 id="welcome-title" className="text-xl font-semibold">
                Where should your work live?
              </h1>
              <div role="radiogroup" aria-label="Where" className="flex w-full flex-col gap-2">
                <Choice
                  selected={where === 'here'}
                  onSelect={() => setWhere('here')}
                  icon={<Laptop size={15} />}
                  title="On this computer"
                  detail="Everything stays here, in one file. No account needed."
                  testId="welcome-where-here"
                />
                <Choice
                  selected={where === 'sync'}
                  onSelect={() => setWhere('sync')}
                  icon={<Cloud size={15} />}
                  title="On this computer and a server"
                  detail="Sync with your own Workspace server: your other devices, the web app and other people."
                  testId="welcome-where-sync"
                />
              </div>
            </>
          )}
          {step === 'bring' && (
            <>
              <h1 id="welcome-title" className="text-xl font-semibold">
                Bring your notes in?
              </h1>
              <div role="radiogroup" aria-label="Start" className="flex w-full flex-col gap-2">
                <Choice
                  selected={bring === 'fresh'}
                  onSelect={() => setBring('fresh')}
                  icon={<Sparkles size={15} />}
                  title="Start fresh"
                  detail="A Getting started page shows the basics."
                  testId="welcome-bring-fresh"
                />
                <Choice
                  selected={bring === 'import'}
                  onSelect={() => setBring('import')}
                  icon={<Download size={15} />}
                  title="Import"
                  detail="From Notion, Word, Google Docs, Evernote, Trello, Markdown and more."
                  testId="welcome-bring-import"
                />
              </div>
            </>
          )}
        </div>
        <div className="flex w-full items-center justify-between gap-2">
          <div className="flex gap-1.5" aria-label={`Step ${index + 1} of ${steps.length}`}>
            {steps.map((s, i) => (
              <span
                key={s}
                className={`h-1.5 rounded-full transition-all ${i === index ? 'w-5 bg-accent' : 'w-1.5 bg-line'}`}
              />
            ))}
          </div>
          <div className="flex gap-2">
            {index > 0 && (
              <Button variant="ghost" onClick={() => setIndex(index - 1)}>
                Back
              </Button>
            )}
            {index === 0 && (
              <Button variant="ghost" onClick={() => finish(true)} data-testid="welcome-skip">
                Skip
              </Button>
            )}
            <Button
              variant="primary"
              data-autofocus
              onClick={() => (last ? finish() : setIndex(index + 1))}
              data-testid="welcome-next"
            >
              {index === 0 ? 'Get started' : last ? 'Done' : 'Next'}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
