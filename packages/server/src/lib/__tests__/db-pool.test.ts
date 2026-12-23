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

const { buildPoolConfig, pool } = await import('../db.js');
const { default: logger } = await import('../logger.js');

describe('the pool', () => {
  it('does not throw when a connection breaks while a transaction has it, and logs it once (#699)', () => {
    const client = new EventEmitter();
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

  it('gives a statement up when Postgres has not answered a minute after its own limit (#704)', () => {
    expect(buildPoolConfig().query_timeout).toBe(180_000);
  });

  it('stays below the longest delay of a timer, above which it would end every statement at once', () => {
    cfg.DATABASE_STATEMENT_TIMEOUT_MS = 2_147_483_647;
    expect(buildPoolConfig().query_timeout).toBe(2_147_483_647);
    cfg.DATABASE_STATEMENT_TIMEOUT_MS = 120_000;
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
    expect(buildPoolConfig().query_timeout).toBeUndefined();
  });
});
