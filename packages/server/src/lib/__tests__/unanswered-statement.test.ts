import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../logger.js', () => ({ default: { warn: vi.fn() } }));

const { closeUnanswered } = await import('../unanswered-statement.js');
const { default: logger } = await import('../logger.js');

/** pg's client as far as this goes: it emits `drain` when its last statement is answered. */
class FakeClient extends EventEmitter {
  readonly end = vi.fn(() => Promise.resolve());
  readonly query = vi.fn((_text: string) => 'the answer');
}

function connected(limitMs: number): { readonly client: FakeClient; readonly query: FakeClient['query'] } {
  const pool = new EventEmitter();
  closeUnanswered(pool as unknown as pg.Pool, limitMs);
  const client = new FakeClient();
  const query = client.query;
  pool.emit('connect', client);
  return { client, query };
}

describe('closeUnanswered (#704)', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.mocked(logger.warn).mockClear(); });
  afterEach(() => { vi.useRealTimers(); });

  it('closes the connection of a statement without an answer, and logs it', () => {
    const { client, query } = connected(5_000);

    expect(client.query('SELECT 1')).toBe('the answer');
    expect(query).toHaveBeenCalledExactlyOnceWith('SELECT 1');
    vi.advanceTimersByTime(5_999);
    expect(client.end).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(client.end).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({ limitMs: 5_000 }, expect.stringContaining('did not answer'));
  });

  it('leaves one open whose answer is read just after the limit, as when a script held up the event loop', () => {
    const { client } = connected(5_000);
    client.query('SELECT 1');
    vi.advanceTimersByTime(5_000);

    client.emit('drain');
    vi.runAllTimers();

    expect(client.end).not.toHaveBeenCalled();
  });

  it('gives each statement the whole limit', () => {
    const { client } = connected(5_000);
    client.query('begin');
    vi.advanceTimersByTime(4_000);
    client.query('SELECT 1');
    vi.advanceTimersByTime(5_500);

    expect(client.end).not.toHaveBeenCalled();
  });

  it('waits for nothing on a connection that has ended', () => {
    const { client } = connected(5_000);
    client.query('SELECT 1');
    client.emit('end');
    vi.runAllTimers();

    expect(client.end).not.toHaveBeenCalled();
  });
});
