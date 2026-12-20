/**
 * The app lock: Workspace hides itself behind a lock screen until you unlock it with the
 * computer's own sign-in (Windows Hello, your Linux password through polkit) or Workspace's
 * own PIN. It locks at start, when the computer locks or sleeps, after minutes away (if
 * chosen), and with Lock now. While locked, windows show only the lock screen (the page isn't
 * in the window at all), and notifications and the tray say nothing of a page. Sync,
 * reminders and automations go on. It hides the app from someone at your unlocked computer;
 * it doesn't encrypt the files on disk (full-disk encryption does that).
 */
import type { SqliteStore } from '@workspace/storage-local';
import { BrowserWindow, powerMonitor } from 'electron';
import { ipcHandle, ipcOn } from './ipc-guard';
import {
  IPC,
  type LockConfigure,
  type LockInfo,
  type LockMode,
  type LockProof,
  type LockResult,
} from '../shared/ipc';
import { checkPin, hashPin, isPin, type PinHash, type PinTries } from './lock-pin';
import { lockState } from './lock-state';
import { findSystemVerifier, type SystemVerifier, type VerifyResult } from './lock-verify';

export const LOCK_SETTING = {
  config: 'desktop.lock',
  pin: 'desktop.lockPin',
  tries: 'desktop.lockTries',
} as const;

export const IDLE_CHOICES = [5, 15, 30] as const;
const IDLE_CHECK_MS = 30_000;

interface LockConfig {
  mode: LockMode;
  idleMinutes: number;
}

const OFF: LockConfig = { mode: 'off', idleMinutes: 15 };

/** A change Settings may make (anything else from the renderer is refused). */
export function parseLockConfigure(value: unknown): LockConfigure | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.mode !== 'off' && v.mode !== 'start' && v.mode !== 'idle') return null;
  if (!IDLE_CHOICES.includes(v.idleMinutes as (typeof IDLE_CHOICES)[number])) return null;
  if (v.newPin !== undefined && !isPin(v.newPin)) return null;
  return {
    mode: v.mode,
    idleMinutes: v.idleMinutes as number,
    ...(v.newPin !== undefined ? { newPin: v.newPin as string } : {}),
  };
}

export function parseLockProof(value: unknown): LockProof | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.system === true) return { system: true };
  if (typeof v.pin === 'string' && v.pin.length <= 64) return { pin: v.pin };
  return null;
}

export class LockService {
  private system: SystemVerifier | null = null;
  private readonly found: Promise<void>;
  /** One sign-in dialog at a time. */
  private verifying: Promise<VerifyResult> | null = null;
  private idleTimer: ReturnType<typeof setInterval> | undefined;
  private readonly listeners = new Set<(locked: boolean) => void>();

  constructor(private readonly store: SqliteStore) {
    // Locked from the start, before any window shows a page.
    if (this.config().mode !== 'off') this.setLocked(true);
    this.found = findSystemVerifier().then((verifier) => {
      this.system = verifier;
    });
  }

  get locked(): boolean {
    return lockState.locked;
  }

  /** Whether the lock is set up (Lock now is offered then). */
  isOn(): boolean {
    return this.config().mode !== 'off';
  }

  /** Called when it locks or unlocks (the tray, the menu). */
  onChange(listener: (locked: boolean) => void): void {
    this.listeners.add(listener);
  }

  start(): void {
    const lockIfOn = () => {
      if (this.config().mode !== 'off') this.lock();
    };
    powerMonitor.on('lock-screen', lockIfOn);
    powerMonitor.on('suspend', lockIfOn);
    this.idleTimer = setInterval(() => {
      const { mode, idleMinutes } = this.config();
      if (mode === 'idle' && !this.locked) {
        if (powerMonitor.getSystemIdleTime() >= idleMinutes * 60) this.lock();
      }
    }, IDLE_CHECK_MS);
  }

  stop(): void {
    clearInterval(this.idleTimer);
  }

  private config(): LockConfig {
    const saved = this.store.getSetting<LockConfig>(LOCK_SETTING.config);
    // No PIN, no lock: there'd be no way back in when the computer's sign-in isn't there.
    if (!saved || !this.store.getSetting<PinHash>(LOCK_SETTING.pin)) return OFF;
    return saved;
  }

  private tries(): PinTries {
    return this.store.getSetting<PinTries>(LOCK_SETTING.tries) ?? { failures: 0, until: 0 };
  }

  async info(): Promise<LockInfo> {
    await this.found;
    const { mode, idleMinutes } = this.config();
    const { until } = this.tries();
    return {
      mode,
      idleMinutes,
      locked: this.locked,
      method: this.system?.method ?? 'pin',
      methodLabel: this.system?.label ?? 'A PIN for Workspace',
      retryAt: until > Date.now() ? until : null,
    };
  }

  lock(): void {
    if (this.config().mode === 'off' || this.locked) return;
    this.setLocked(true);
  }

  private setLocked(locked: boolean): void {
    lockState.locked = locked;
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.webContents.isDestroyed()) window.webContents.send(IPC.lockChanged, locked);
    }
    for (const listener of this.listeners) listener(locked);
  }

  /** Check that it's you: the computer's sign-in, or the PIN (wrong ones counted). */
  private async prove(proof: LockProof): Promise<LockResult | null> {
    if ('system' in proof) {
      await this.found;
      if (!this.system) return { ok: false, reason: 'unavailable' };
      this.verifying ??= this.system.verify().finally(() => {
        this.verifying = null;
      });
      const result = await this.verifying;
      return result === 'ok' ? null : { ok: false, reason: result };
    }
    const stored = this.store.getSetting<PinHash>(LOCK_SETTING.pin);
    if (!stored) return { ok: false, reason: 'unavailable' };
    const check = checkPin(proof.pin, stored, this.tries());
    this.store.setSetting(LOCK_SETTING.tries, check.tries);
    if (check.ok) return null;
    return { ok: false, reason: check.reason, retryAt: check.retryAt || undefined };
  }

  async unlock(proof: LockProof): Promise<LockResult> {
    if (!this.locked) return { ok: true, info: await this.info() };
    const failed = await this.prove(proof);
    if (failed) return failed;
    this.setLocked(false);
    return { ok: true, info: await this.info() };
  }

  /**
   * Change the lock. Turning it on needs a PIN; changing it or turning it off once it's on
   * needs you to prove it's you, as unlocking does.
   */
  async configure(change: LockConfigure, proof: LockProof | null): Promise<LockResult> {
    const current = this.config();
    if (current.mode !== 'off') {
      if (!proof) return { ok: false, reason: 'invalid' };
      const failed = await this.prove(proof);
      if (failed) return failed;
    } else if (change.mode !== 'off' && !change.newPin) {
      return { ok: false, reason: 'invalid' };
    }
    if (change.mode === 'off') {
      this.store.setSetting(LOCK_SETTING.config, null);
      this.store.setSetting(LOCK_SETTING.pin, null);
      this.store.setSetting(LOCK_SETTING.tries, null);
      if (this.locked) this.setLocked(false);
    } else {
      if (change.newPin) this.store.setSetting(LOCK_SETTING.pin, hashPin(change.newPin));
      this.store.setSetting(LOCK_SETTING.config, {
        mode: change.mode,
        idleMinutes: change.idleMinutes,
      });
      this.store.setSetting(LOCK_SETTING.tries, null);
    }
    for (const listener of this.listeners) listener(this.locked);
    return { ok: true, info: await this.info() };
  }
}

export function registerLockIpc(lock: LockService): void {
  ipcHandle(IPC.lockInfo, () => lock.info());
  ipcOn(IPC.lockNow, () => lock.lock());
  ipcHandle(IPC.lockUnlock, (_event, proof: unknown) => {
    const parsed = parseLockProof(proof);
    return parsed ? lock.unlock(parsed) : { ok: false, reason: 'invalid' };
  });
  ipcHandle(IPC.lockConfigure, (_event, change: unknown, proof: unknown) => {
    const parsed = parseLockConfigure(change);
    if (!parsed) return { ok: false, reason: 'invalid' };
    return lock.configure(parsed, proof == null ? null : parseLockProof(proof));
  });
}
