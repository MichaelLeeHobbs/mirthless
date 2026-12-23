import { EventEmitter } from 'node:events';
import { describe, it, expect, vi } from 'vitest';

const cfg = vi.hoisted(() => ({
  DATABASE_URL: 'postgresql://u:p@localhost:5432/x_test',
  DATABASE_SSL: false,
  DATABASE_SSL_REJECT_UNAUTHORIZED: true,
  DATABASE_SSL_CA: undefined as string | undefined,
  DATABASE_STATEMENT_TIMEOUT_MS: 120_000,
  DATABASE_CONNECT_TIMEOUT_MS: 5_000,
}));
vi.mock('../../config/index.js', () => ({ config: cfg }));
vi.mock('../logger.js', () => ({ default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

const { answerLimitMs, buildPoolConfig, pool } = await import('../db.js');
const { default: logger } = await import('../logger.js');

describe('the pool', () => {
  it('does not throw when a connection breaks while a transaction has it, and logs it once (#699)', () => {
    const client = Object.assign(new EventEmitter(), { query: vi.fn() });
    pool.emit('connect', client);

    expect(() => {
      client.emit('error', new Error('Connection terminated unexpectedly'));
      client.emit('error', new Error('write EPIPE'));
    }).not.toThrow();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errMsg: 'Connection terminated unexpectedly' }), expect.stringContaining('ended a connection'));
  });
});

describe('buildPoolConfig', () => {
  it('gives every statement a time limit so a stuck query cannot hold a connection for good', () => {
    expect(buildPoolConfig().statement_timeout).toBe(120_000);
  });

  it('turns JIT off (D-435)', () => {
    expect(buildPoolConfig().options).toBe('-c jit=off');
  });

  it('uses the configured limit', () => {
    cfg.DATABASE_STATEMENT_TIMEOUT_MS = 5_000;
    expect(buildPoolConfig().statement_timeout).toBe(5_000);
  });

  it('waits for a connection no longer than the configured time', () => {
    cfg.DATABASE_CONNECT_TIMEOUT_MS = 7_000;
    expect(buildPoolConfig().connectionTimeoutMillis).toBe(7_000);
  });

  it('sets no limit when the setting is 0', () => {
    cfg.DATABASE_STATEMENT_TIMEOUT_MS = 0;
    expect(buildPoolConfig().statement_timeout).toBeUndefined();
  });
});

describe('answerLimitMs', () => {
  it.each([
    ['a minute after the limit of Postgres (#704)', 120_000, 180_000],
    ['no later than a timer can wait, above which it would end every statement at once', 2_147_483_647, 2_147_483_647],
    ['never when statements have no limit', 0, null],
  ])('a statement without an answer is given up %s', (_when, setting, expected) => {
    cfg.DATABASE_STATEMENT_TIMEOUT_MS = setting;
    expect(answerLimitMs()).toBe(expected);
  });
});
