import { afterEach, describe, expect, it, vi } from 'vitest';
import { TransferQueue, TransferRefused, type TransferRequest } from './transfers';

/** A queue whose transfers finish when the test says so. */
function setup(options: { ready?: (request: TransferRequest) => boolean } = {}) {
  const started: string[] = [];
  const pending = new Map<
    string,
    { resolve(): void; reject(error: Error): void; progress(done: number): void }
  >();
  const queue = new TransferQueue({
    ready: options.ready,
    run: (request, context) =>
      new Promise<void>((resolve, reject) => {
        started.push(`${request.direction}:${request.key}`);
        pending.set(request.key, { resolve, reject, progress: (done) => context.progress(done) });
        context.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
  });
  const finish = async (key: string, error?: Error) => {
    const run = pending.get(key)!;
    pending.delete(key);
    if (error) run.reject(error);
    else run.resolve();
    // Let the queue settle it and start the next one.
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  return { queue, started, finish, pending };
}

const up = (key: string, extra: Partial<TransferRequest> = {}): TransferRequest => ({
  key,
  direction: 'up',
  name: `${key}.bin`,
  size: 100,
  ...extra,
});
const down = (key: string, extra: Partial<TransferRequest> = {}): TransferRequest => ({
  ...up(key, extra),
  direction: 'down',
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the transfer queue', () => {
  it('sends files one at a time, oldest first', async () => {
    const { queue, started, finish } = setup();
    const a = queue.add(up('a'));
    void queue.add(up('b'));
    void queue.add(up('c'));
    expect(started).toEqual(['up:a']);
    expect(queue.snapshot().queued).toEqual({ up: 2, down: 0 });
    expect(queue.snapshot().next.map((view) => view.key)).toEqual(['b', 'c']);
    await finish('a');
    expect(await a).toEqual({ ok: true });
    expect(started).toEqual(['up:a', 'up:b']);
    await finish('b');
    expect(started).toEqual(['up:a', 'up:b', 'up:c']);
  });

  it('receives the file someone is waiting for before the rest, two at a time', async () => {
    const { queue, started, finish } = setup();
    void queue.add(down('a'));
    void queue.add(down('b'));
    void queue.add(down('c'));
    void queue.add(down('opened', { priority: 0 }));
    expect(started).toEqual(['down:a', 'down:b']);
    await finish('a');
    expect(started.at(-1)).toBe('down:opened');
    // Uploads have their own lane.
    void queue.add(up('u'));
    expect(started.at(-1)).toBe('up:u');
  });

  it('joins a second request for the same file, and moves it up when someone waits for it', async () => {
    const { queue, started, finish } = setup();
    void queue.add(down('a'));
    void queue.add(down('b'));
    const first = queue.add(down('c'));
    const again = queue.add(down('c', { priority: 0 }));
    void queue.add(down('d'));
    await finish('a');
    expect(started).toEqual(['down:a', 'down:b', 'down:c']);
    await finish('c');
    expect(await first).toEqual({ ok: true });
    expect(await again).toEqual({ ok: true });
  });

  it('sends changes first: files wait until they may go', async () => {
    let changesPending = true;
    const { queue, started } = setup({ ready: (r) => r.direction === 'down' || !changesPending });
    void queue.add(up('a'));
    void queue.add(down('b'));
    expect(started).toEqual(['down:b']);
    changesPending = false;
    queue.kick();
    expect(started).toEqual(['down:b', 'up:a']);
  });

  it('lets the ones behind a failed file go, and tries it again later', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { queue, started, finish } = setup();
    void queue.add(up('a'));
    void queue.add(up('b'));
    await finish('a', new Error('tunnel down'));
    expect(started).toEqual(['up:a', 'up:b']);
    const snapshot = queue.snapshot();
    expect(snapshot.retrying).toMatchObject([{ key: 'a', error: 'tunnel down', attempts: 1 }]);
    await finish('b');
    // After the first wait (1 s) it goes again.
    await vi.advanceTimersByTimeAsync(1000);
    expect(started).toEqual(['up:a', 'up:b', 'up:a']);
    await finish('a');
    expect(queue.snapshot().queued.up).toBe(0);
  });

  it('gives up after its tries, or at once for a file that will never go', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { queue, finish } = setup();
    const a = queue.add(down('a', { maxAttempts: 2, waits: [10] }));
    await finish('a', new Error('not there yet'));
    await vi.advanceTimersByTimeAsync(10);
    await finish('a', new Error('not there yet'));
    expect(await a).toEqual({ ok: false, error: 'not there yet' });
    const big = queue.add(up('big'));
    await finish('big', new TransferRefused('Too large for the server.'));
    expect(await big).toEqual({ ok: false, error: 'Too large for the server.' });
  });

  it('starts nothing while paused, reports progress, and cancels a group', async () => {
    const { queue, started, pending } = setup();
    queue.pause();
    const a = queue.add(up('a', { group: 'w1' }));
    void queue.add(up('b', { group: 'w2' }));
    expect(started).toEqual([]);
    queue.resume();
    expect(started).toEqual(['up:a']);
    pending.get('a')!.progress(40);
    expect(queue.snapshot().active).toMatchObject([{ key: 'a', done: 40, size: 100 }]);
    queue.cancel('w1');
    expect(await a).toEqual({ ok: false, error: 'Cancelled.' });
    await vi.waitFor(() => expect(started).toEqual(['up:a', 'up:b']));
    expect(queue.snapshot('w1').queued.up).toBe(0);
    expect(queue.snapshot('w2').active).toHaveLength(1);
  });
});
