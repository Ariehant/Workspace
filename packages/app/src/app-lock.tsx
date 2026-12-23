/**
 * The desktop's app lock: the lock screen shown instead of the app while it's locked (nothing
 * of the workspace is rendered behind it), and its part of Settings → This computer.
 */
import { Button } from '@workspace/ui';
import { Lock } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { LockInfo, LockMode, LockPlatform, LockProof, LockResult } from './platform';

/** The computer's sign-in by name: Windows Hello and Touch ID by theirs, a password as such. */
function systemName(info: LockInfo): string {
  return info.method === 'hello' || info.method === 'touchid' ? info.methodLabel : 'your password';
}

/**
 * Whether the app is locked: undefined until known (render nothing until then). `onChange`
 * hears each lock and unlock after that.
 */
export function useLocked(
  lock: LockPlatform | undefined,
  onChange?: (locked: boolean) => void,
): boolean | undefined {
  const [locked, setLocked] = useState<boolean | undefined>(lock ? undefined : false);
  useEffect(() => {
    if (!lock) return;
    let live = true;
    const off = lock.onChange((next) => {
      setLocked(next);
      onChange?.(next);
    });
    lock.info().then(
      (info) => live && setLocked(info.locked),
      // The main process didn't answer: stay locked rather than show the workspace.
      () => live && setLocked(true),
    );
    return () => {
      live = false;
      off();
    };
  }, [lock, onChange]);
  return locked;
}

const seconds = (until: number, now: number) => Math.max(1, Math.ceil((until - now) / 1000));

/** What a failed unlock (or confirmation) says. */
export function lockMessage(
  result: Extract<LockResult, { ok: false }>,
  info: LockInfo | null,
  now = Date.now(),
): string {
  const wait = result.retryAt ? ` Try again in ${seconds(result.retryAt, now)} s.` : '';
  switch (result.reason) {
    case 'wrong':
      return `That isn’t the PIN.${wait}`;
    case 'wait':
      return `Too many wrong tries.${wait}`;
    case 'denied':
      return 'Not unlocked.';
    case 'unavailable':
      return `${info?.methodLabel ?? 'The computer’s sign-in'} isn’t available right now. Use your PIN.`;
    case 'invalid':
      return 'Enter your PIN.';
    case 'error':
      return 'Something went wrong. Try again, or use your PIN.';
  }
}

function PinField(props: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  autoFocus?: boolean;
  testId?: string;
}) {
  return (
    <input
      type="password"
      inputMode="numeric"
      autoComplete="off"
      maxLength={12}
      aria-label={props.label}
      placeholder={props.label}
      autoFocus={props.autoFocus}
      className="h-9 w-40 rounded-md border border-line bg-surface px-3 text-center text-base tracking-widest text-fg outline-none focus:ring-2 focus:ring-accent"
      value={props.value}
      onChange={(e) => props.onChange(e.target.value.replace(/\D/g, ''))}
      data-testid={props.testId}
    />
  );
}

/** Instead of the app while it's locked. */
export function LockScreen({ lock }: { lock: LockPlatform }) {
  const [info, setInfo] = useState<LockInfo | null>(null);
  const [usePin, setUsePin] = useState(false);
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    document.title = 'Workspace';
    void lock.info().then((next) => {
      setInfo(next);
      setUsePin(next.method === 'pin');
    });
  }, [lock]);

  const unlock = async (proof: LockProof) => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await lock.unlock(proof);
      if (!result.ok) {
        setMessage(lockMessage(result, info));
        if (result.reason === 'unavailable' || result.reason === 'error') setUsePin(true);
        setPin('');
      }
      // Unlocked: the app comes back (the main process says so to every window).
    } finally {
      setBusy(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (pin) void unlock({ pin });
  };

  const system = info && info.method !== 'pin';
  return (
    <main
      className="flex h-screen flex-col items-center justify-center gap-4 bg-surface p-6 text-fg"
      aria-label="Workspace is locked"
      data-testid="lock-screen"
    >
      <Lock size={40} className="text-muted" aria-hidden />
      <h1 className="text-lg font-semibold">Workspace is locked</h1>
      {system && !usePin && (
        <>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => void unlock({ system: true })}
            data-testid="lock-unlock-system"
          >
            Unlock with {systemName(info)}
          </Button>
          <button
            type="button"
            className="text-sm text-muted underline"
            onClick={() => setUsePin(true)}
          >
            Use your PIN for Workspace
          </button>
        </>
      )}
      {(usePin || !system) && info && (
        <form className="flex flex-col items-center gap-3" onSubmit={submit}>
          <PinField value={pin} onChange={setPin} label="PIN" autoFocus testId="lock-pin" />
          <Button variant="primary" type="submit" disabled={busy || !pin} data-testid="lock-unlock">
            Unlock
          </Button>
          {system && (
            <button
              type="button"
              className="text-sm text-muted underline"
              onClick={() => setUsePin(false)}
            >
              Use {systemName(info)} instead
            </button>
          )}
        </form>
      )}
      <p className="min-h-5 text-sm text-danger" role="alert" data-testid="lock-message">
        {message}
      </p>
    </main>
  );
}

type Choice = 'off' | 'start' | 'idle-5' | 'idle-15' | 'idle-30';

const CHOICES: { value: Choice; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'start', label: 'When it starts, and when the computer locks or sleeps' },
  { value: 'idle-5', label: 'Also after 5 minutes away' },
  { value: 'idle-15', label: 'Also after 15 minutes away' },
  { value: 'idle-30', label: 'Also after 30 minutes away' },
];

const choiceOf = (mode: LockMode, minutes: number): Choice =>
  mode === 'idle' ? (`idle-${minutes}` as Choice) : mode;

const modeOf = (choice: Choice): { mode: LockMode; idleMinutes: number } =>
  choice.startsWith('idle-')
    ? { mode: 'idle', idleMinutes: Number(choice.slice(5)) }
    : { mode: choice as LockMode, idleMinutes: 15 };

/** Settings → This computer → Lock. */
export function LockSettings({ lock }: { lock: LockPlatform }) {
  const [info, setInfo] = useState<LockInfo | null>(null);
  const [choice, setChoice] = useState<Choice>('off');
  const [changingPin, setChangingPin] = useState(false);
  const [pin1, setPin1] = useState('');
  const [pin2, setPin2] = useState('');
  const [proofPin, setProofPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const loaded = useRef(false);

  const show = (next: LockInfo) => {
    setInfo(next);
    setChoice(choiceOf(next.mode, next.idleMinutes));
    setChangingPin(false);
    setPin1('');
    setPin2('');
    setProofPin('');
  };

  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    void lock.info().then(show);
  }, [lock]);

  if (!info) return null;
  const on = info.mode !== 'off';
  const current = choiceOf(info.mode, info.idleMinutes);
  const turningOn = !on && choice !== 'off';
  const needsPin = turningOn || changingPin;
  const dirty = choice !== current || changingPin;
  const pinOk = /^\d{4,12}$/.test(pin1) && pin1 === pin2;
  const system = info.method !== 'pin';

  const save = async (proof: LockProof | null) => {
    if (choice !== 'off' && needsPin && !pinOk) {
      setMessage('The PIN is 4 to 12 digits, the same twice.');
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const result = await lock.configure(
        { ...modeOf(choice), ...(needsPin && choice !== 'off' ? { newPin: pin1 } : {}) },
        proof,
      );
      if (result.ok) show(result.info);
      else setMessage(lockMessage(result, info));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="flex flex-col gap-3" data-testid="lock-settings">
      <h3 className="text-sm font-semibold">Lock</h3>
      <p className="text-sm text-muted">
        Lock Workspace so someone at your computer can’t read it.{' '}
        {system
          ? `Unlock it with ${info.methodLabel}, or with a PIN for Workspace when that isn’t available.`
          : 'Unlock it with a PIN for Workspace.'}
      </p>
      <label className="flex flex-wrap items-center gap-2 text-sm">
        Lock Workspace
        <select
          className="h-8 rounded-md border border-line bg-surface px-1.5 text-sm text-fg"
          value={choice}
          onChange={(e) => setChoice(e.target.value as Choice)}
          data-testid="lock-mode"
        >
          {CHOICES.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
      {on && !changingPin && choice !== 'off' && (
        <div className="flex gap-2">
          <Button variant="ghost" onClick={() => setChangingPin(true)}>
            Change PIN
          </Button>
          <Button variant="ghost" onClick={() => lock.lockNow()} data-testid="lock-now">
            Lock now
          </Button>
        </div>
      )}
      {needsPin && choice !== 'off' && (
        <div className="flex flex-wrap items-center gap-2">
          <PinField
            value={pin1}
            onChange={setPin1}
            label={changingPin ? 'New PIN' : 'Choose a PIN'}
            testId="lock-new-pin"
          />
          <PinField value={pin2} onChange={setPin2} label="Again" testId="lock-new-pin-again" />
          <span className="basis-full text-xs text-faint">4 to 12 digits.</span>
        </div>
      )}
      {dirty && !on && turningOn && (
        <div>
          <Button
            variant="primary"
            disabled={busy || !pinOk}
            onClick={() => void save(null)}
            data-testid="lock-turn-on"
          >
            Turn on the lock
          </Button>
        </div>
      )}
      {dirty && on && (
        <div className="flex flex-col gap-2 rounded-md border border-line p-3">
          <span className="text-sm">Confirm it’s you to change the lock.</span>
          <div className="flex flex-wrap items-center gap-2">
            {system && (
              <Button variant="primary" disabled={busy} onClick={() => void save({ system: true })}>
                Confirm with {systemName(info)}
              </Button>
            )}
            <PinField
              value={proofPin}
              onChange={setProofPin}
              label="Current PIN"
              testId="lock-proof-pin"
            />
            <Button
              variant={system ? 'ghost' : 'primary'}
              disabled={busy || !proofPin}
              onClick={() => void save({ pin: proofPin })}
              data-testid="lock-confirm"
            >
              Confirm with PIN
            </Button>
            <Button variant="ghost" onClick={() => show(info)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {message && (
        <p className="text-sm text-danger" role="alert" data-testid="lock-settings-message">
          {message}
        </p>
      )}
      <p className="text-xs text-faint">
        The lock hides Workspace from someone at your unlocked computer. It doesn’t encrypt the
        files on disk: your system’s disk encryption does that. AI apps you set up on this computer
        keep their access while it’s locked; sync, reminders and automations go on, and
        notifications don’t show page titles.
      </p>
    </section>
  );
}
