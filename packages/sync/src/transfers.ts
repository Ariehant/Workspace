/**
 * The order files go in and come out over a sync connection (most of all a slow one, such as
 * an SSH tunnel), shared by the desktop and the hub:
 *
 * 1. **Changes first.** A file waits while edits are still to be sent (`ready`), so a big
 *    upload never holds up text, comments or other changes.
 * 2. **What someone is waiting for comes next:** a file being opened (priority 0) goes ahead
 *    of everything else waiting in its direction.
 * 3. **Then in the order they were added** (oldest first).
 * 4. **A few at a time** (by default one upload and two downloads), so files don't all crawl
 *    along together.
 * 5. **A failure doesn't block the line:** that file waits (1 s, 5 s, 30 s, 2 min, then
 *    5 min) while the ones behind it go, and tries again; given up after `maxAttempts`.
 *
 * Each transfer reports its progress, and `snapshot()` is what Settings shows. Nothing here
 * does I/O: `run` sends or fetches one file.
 */

export type TransferDirection = 'up' | 'down';

export interface TransferRequest {
  /** The file (unique per direction): a second request for it joins the first. */
  key: string;
  direction: TransferDirection;
  name: string;
  /** In bytes, when known. */
  size: number | null;
  /** Lower goes first: 0 when someone is waiting for it, 1 otherwise. */
  priority?: number;
  /** Give up after this many tries (default: never). */
  maxAttempts?: number;
  /** The waits between tries (the last one repeats). */
  waits?: number[];
  /** What it belongs to (a workspace), for `snapshot` and `cancel`. */
  group?: string;
}

export type TransferOutcome = { ok: true } | { ok: false; error: string };

/** Thrown by `run` for a file that won't ever go (too large, refused): no more tries. */
export class TransferRefused extends Error {}

export interface TransferContext {
  /** Bytes moved so far (and the size, once known). */
  progress(done: number, size?: number): void;
  /** The file's name, once learnt (a download asked for by id). */
  describe(name: string): void;
  /** Aborted when the transfer is cancelled. */
  signal: AbortSignal;
}

export interface TransferView {
  key: string;
  direction: TransferDirection;
  name: string;
  size: number | null;
  done: number;
  state: 'active' | 'queued' | 'retrying';
  attempts: number;
  error: string | null;
  retryAt: number | null;
  group: string | null;
}

export interface TransferSnapshot {
  /** Moving now, with their progress. */
  active: TransferView[];
  /** Next in line, in order (the first few). */
  next: TransferView[];
  /** Waiting to try again after a failure. */
  retrying: TransferView[];
  /** How many are waiting in each direction (retrying ones included). */
  queued: Record<TransferDirection, number>;
}

export interface TransferQueueOptions {
  run(request: TransferRequest, context: TransferContext): Promise<void>;
  concurrency?: Partial<Record<TransferDirection, number>>;
  /** Whether it may start now (changes first); `kick()` when that changes. */
  ready?(request: TransferRequest): boolean;
  onChange?(): void;
  now?(): number;
}

export const DEFAULT_TRANSFER_WAITS = [1000, 5000, 30_000, 120_000, 300_000];
const NEXT_SHOWN = 5;

interface Entry {
  request: TransferRequest;
  seq: number;
  state: 'active' | 'queued';
  attempts: number;
  error: string | null;
  retryAt: number | null;
  done: number;
  size: number | null;
  controller: AbortController | null;
  promise: Promise<TransferOutcome>;
  resolve(outcome: TransferOutcome): void;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class TransferQueue {
  private readonly entries = new Map<string, Entry>();
  private seq = 0;
  private paused = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly concurrency: Record<TransferDirection, number>;

  constructor(private readonly options: TransferQueueOptions) {
    this.concurrency = { up: 1, down: 2, ...options.concurrency };
  }

  private now() {
    return this.options.now?.() ?? Date.now();
  }

  private changed() {
    this.options.onChange?.();
  }

  /** Queue a file (or join the request already queued for it); settles when it's done. */
  add(request: TransferRequest): Promise<TransferOutcome> {
    const id = `${request.direction}:${request.key}`;
    const existing = this.entries.get(id);
    if (existing) {
      const priority = Math.min(existing.request.priority ?? 1, request.priority ?? 1);
      existing.request = { ...existing.request, priority };
      // Someone is waiting for it now: try again at once.
      if (priority === 0 && existing.state === 'queued') existing.retryAt = null;
      this.pump();
      return existing.promise;
    }
    let resolve!: (outcome: TransferOutcome) => void;
    const promise = new Promise<TransferOutcome>((r) => (resolve = r));
    this.entries.set(id, {
      request,
      seq: this.seq++,
      state: 'queued',
      attempts: 0,
      error: null,
      retryAt: null,
      done: 0,
      size: request.size,
      controller: null,
      promise,
      resolve,
    });
    this.pump();
    this.changed();
    return promise;
  }

  has(direction: TransferDirection, key: string): boolean {
    return this.entries.has(`${direction}:${key}`);
  }

  /** Look again at what may start (after `ready` changes). */
  kick(): void {
    this.pump();
  }

  /** Start nothing new (offline); what's moving carries on or fails. */
  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    this.pump();
  }

  /** Try the failed ones again now. */
  retryNow(): void {
    for (const entry of this.entries.values()) entry.retryAt = null;
    this.pump();
    this.changed();
  }

  /** Drop what's queued (and stop what's moving), all or one group's. */
  cancel(group?: string): void {
    for (const [id, entry] of this.entries) {
      if (group !== undefined && entry.request.group !== group) continue;
      this.entries.delete(id);
      entry.controller?.abort();
      entry.resolve({ ok: false, error: 'Cancelled.' });
    }
    this.changed();
  }

  snapshot(group?: string): TransferSnapshot {
    const now = this.now();
    const views = [...this.entries.values()]
      .filter((entry) => group === undefined || entry.request.group === group)
      .sort(order)
      .map((entry): TransferView => ({
        key: entry.request.key,
        direction: entry.request.direction,
        name: entry.request.name,
        size: entry.size,
        done: entry.done,
        state:
          entry.state === 'active'
            ? 'active'
            : entry.retryAt !== null && entry.retryAt > now
              ? 'retrying'
              : 'queued',
        attempts: entry.attempts,
        error: entry.error,
        retryAt: entry.retryAt,
        group: entry.request.group ?? null,
      }));
    const waiting = views.filter((view) => view.state !== 'active');
    return {
      active: views.filter((view) => view.state === 'active'),
      next: views.filter((view) => view.state === 'queued').slice(0, NEXT_SHOWN),
      retrying: views.filter((view) => view.state === 'retrying'),
      queued: {
        up: waiting.filter((view) => view.direction === 'up').length,
        down: waiting.filter((view) => view.direction === 'down').length,
      },
    };
  }

  private pump(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.paused) return;
    const now = this.now();
    let wake: number | null = null;
    for (const direction of ['down', 'up'] as const) {
      const entries = [...this.entries.values()].filter(
        (entry) => entry.request.direction === direction,
      );
      let active = entries.filter((entry) => entry.state === 'active').length;
      const waiting = entries.filter((entry) => entry.state === 'queued').sort(order);
      for (const entry of waiting) {
        if (active >= this.concurrency[direction]) break;
        if (entry.retryAt !== null && entry.retryAt > now) {
          wake = Math.min(wake ?? entry.retryAt, entry.retryAt);
          continue;
        }
        if (this.options.ready && !this.options.ready(entry.request)) continue;
        active++;
        this.start(entry);
      }
    }
    if (wake !== null) {
      this.timer = setTimeout(() => this.pump(), Math.max(0, wake - now));
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  private start(entry: Entry): void {
    const id = `${entry.request.direction}:${entry.request.key}`;
    const controller = new AbortController();
    entry.state = 'active';
    entry.controller = controller;
    entry.attempts++;
    entry.done = 0;
    this.changed();
    const progress = (done: number, size?: number) => {
      entry.done = done;
      if (size !== undefined) entry.size = size;
      this.changed();
    };
    const describe = (name: string) => {
      entry.request = { ...entry.request, name };
      this.changed();
    };
    void this.options
      .run(entry.request, { progress, describe, signal: controller.signal })
      .then(
        () => {
          if (this.entries.get(id) !== entry) return;
          this.entries.delete(id);
          entry.resolve({ ok: true });
        },
        (error: unknown) => {
          if (this.entries.get(id) !== entry) return;
          const max = entry.request.maxAttempts ?? Infinity;
          if (error instanceof TransferRefused || entry.attempts >= max) {
            this.entries.delete(id);
            entry.resolve({ ok: false, error: message(error) });
            return;
          }
          const waits = entry.request.waits ?? DEFAULT_TRANSFER_WAITS;
          entry.state = 'queued';
          entry.controller = null;
          entry.error = message(error);
          entry.retryAt = this.now() + waits[Math.min(entry.attempts - 1, waits.length - 1)]!;
        },
      )
      .finally(() => {
        this.pump();
        this.changed();
      });
  }
}

/** Waiting for someone first, then oldest first. */
function order(a: Entry, b: Entry): number {
  return (a.request.priority ?? 1) - (b.request.priority ?? 1) || a.seq - b.seq;
}
