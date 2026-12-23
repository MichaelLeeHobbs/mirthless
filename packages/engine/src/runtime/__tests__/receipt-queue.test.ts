import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Result } from '@galvanigraph/core-util';
import { ReceiptQueue, type ReceiptQueueConfig } from '../receipt-queue.js';
import { UNIT_WAIT } from '../../../../test-limits.js';

const ok = <T>(value: T): Result<T> => ({ ok: true, value, error: null });
const fail = <T>(message: string): Result<T> => ({ ok: false, value: null, error: new Error(message) }) as Result<T>;

/** A store with the messages that are not finished; a message that ran is finished. */
function harness(over: Partial<ReceiptQueueConfig> = {}): {
  readonly store: number[];
  readonly ran: number[];
  readonly held: string[];
  readonly queue: ReceiptQueue;
} {
  const store: number[] = [];
  const ran: number[] = [];
  const held: string[] = [];
  const queue = new ReceiptQueue({
    mayBegin: async () => true,
    unfinished: async (except, limit) => ok([...store].sort((a, b) => a - b).filter((id) => !except.includes(id)).slice(0, limit)),
    run: async (id) => { ran.push(id); store.splice(store.indexOf(id), 1); return true; },
    onHeld: async (error) => { held.push(error.message); },
    ...over,
  });
  return { store, ran, held, queue };
}

describe('ReceiptQueue', () => {
  let queue: ReceiptQueue | undefined;
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(async () => { await queue?.stop(); vi.useRealTimers(); });

  it('runs what waits at a start, oldest first, and what comes in after it', async () => {
    const h = harness();
    queue = h.queue;
    h.store.push(3, 1, 2);
    queue.start();
    await vi.waitFor(() => { expect(h.ran).toEqual([1, 2, 3]); }, UNIT_WAIT);

    h.store.push(4);
    queue.wake();

    await vi.waitFor(() => { expect(h.ran).toEqual([1, 2, 3, 4]); }, UNIT_WAIT);
    expect(h.held).toEqual([]);
  });

  it('runs more than a page of messages, each once', async () => {
    const h = harness();
    queue = h.queue;
    const all = Array.from({ length: 250 }, (_, i) => i + 1);
    h.store.push(...all);

    queue.start();

    await vi.waitFor(() => { expect(h.ran).toHaveLength(250); }, UNIT_WAIT);
    expect(h.ran).toEqual(all);
  });

  it('takes a message that was stored while it read, although it was woken before it slept', async () => {
    let reads = 0;
    const h = harness({
      unfinished: async () => {
        reads += 1;
        if (reads === 1) { h.store.push(1); h.queue.wake(); return ok([]); }
        return ok([...h.store]);
      },
    });
    queue = h.queue;

    queue.start();

    await vi.waitFor(() => { expect(h.ran).toEqual([1]); }, UNIT_WAIT);
  });

  it('runs one message at a time', async () => {
    let under = 0;
    let most = 0;
    const h = harness({
      run: async (id) => {
        under += 1;
        most = Math.max(most, under);
        await Promise.resolve();
        under -= 1;
        h.ran.push(id);
        h.store.splice(h.store.indexOf(id), 1);
        return true;
      },
    });
    queue = h.queue;
    h.store.push(1, 2, 3);
    queue.start();
    queue.start();
    queue.wake();
    await vi.waitFor(() => { expect(h.ran).toEqual([1, 2, 3]); }, UNIT_WAIT);
    expect(most).toBe(1);
  });

  it('ends the message under way at a stop, and leaves what is behind it for the next start', async () => {
    let end: (() => void) | undefined;
    const h = harness({
      run: async (id) => {
        if (id === 1) await new Promise<void>((resolve) => { end = resolve; });
        h.ran.push(id);
        h.store.splice(h.store.indexOf(id), 1);
        return true;
      },
    });
    queue = h.queue;
    h.store.push(1, 2);
    queue.start();
    await vi.waitFor(() => { expect(end).toBeDefined(); }, UNIT_WAIT);
    let stopped = false;
    const stopping = queue.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);

    end!();
    await stopping;
    expect(h.ran).toEqual([1]);

    queue.start();
    await vi.waitFor(() => { expect(h.ran).toEqual([1, 2]); }, UNIT_WAIT);
  });

  it('runs nothing before it may begin, and nothing at all when it is stopped first', async () => {
    const h = harness({ mayBegin: (stop) => new Promise((resolve) => { stop.addEventListener('abort', () => { resolve(false); }); }) });
    queue = h.queue;
    h.store.push(1);
    queue.start();
    queue.wake();

    await queue.halt();

    expect(h.ran).toEqual([]);
  });

  it('runs no message twice that the store still has unfinished after it ran, and goes past it', async () => {
    const ran: number[] = [];
    const store = [1, 2];
    const h = harness({
      unfinished: async (except) => ok(store.filter((id) => !except.includes(id))),
      run: async (id) => { ran.push(id); if (id !== 1) store.splice(store.indexOf(id), 1); return true; },
    });
    queue = h.queue;
    queue.start();
    await vi.waitFor(() => { expect(ran).toEqual([1, 2]); }, UNIT_WAIT);
    expect([1, 3].map((id) => h.queue.hasRun(id))).toEqual([true, false]);

    store.push(3);
    queue.wake();
    await vi.waitFor(() => { expect(ran).toEqual([1, 2, 3]); }, UNIT_WAIT);
    await queue.stop();
    queue.start();
    store.push(4);
    queue.wake();

    await vi.waitFor(() => { expect(ran).toEqual([1, 2, 3, 4]); }, UNIT_WAIT);
  });

  it('tries the same message again when it could not be read, waits longer each time, and says so once', async () => {
    let failing = true;
    const tried: number[] = [];
    const h = harness({
      run: async (id) => {
        tried.push(id);
        if (failing) return false;
        h.store.splice(h.store.indexOf(id), 1);
        return true;
      },
    });
    queue = h.queue;
    h.store.push(1, 2);
    queue.start();
    await vi.waitFor(() => { expect(tried).toEqual([1]); }, UNIT_WAIT);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(tried).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(tried).toEqual([1, 1]);
    failing = false;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(tried).toEqual([1, 1, 1, 2]);
    expect(h.held).toEqual(['Message 1 could not be read, or how it went not be saved; the server log says why']);
  });

  it('goes on after a read that failed or threw, and says so again only once it had worked', async () => {
    let answer: 'fails' | 'throws' | 'works' = 'fails';
    const h = harness({
      unfinished: async (except) => {
        if (answer === 'fails') return fail('no database');
        if (answer === 'throws') throw new Error('unexpected');
        return ok(h.store.filter((id) => !except.includes(id)));
      },
    });
    queue = h.queue;
    h.store.push(1);
    queue.start();
    await vi.waitFor(() => { expect(h.held).toEqual(['no database']); }, UNIT_WAIT);
    answer = 'throws';
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.held).toHaveLength(1);
    answer = 'works';
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.ran).toEqual([1]);

    answer = 'fails';
    queue.wake();
    await vi.waitFor(() => { expect(h.held).toEqual(['no database', 'no database']); }, UNIT_WAIT);
  });

  it('stops at once while it waits to try again', async () => {
    const h = harness({ unfinished: async () => fail('no database') });
    queue = h.queue;
    queue.start();
    await vi.waitFor(() => { expect(h.held).toHaveLength(1); }, UNIT_WAIT);

    await queue.stop();

    expect(h.ran).toEqual([]);
  });
});
