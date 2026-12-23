import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DatabaseReceiver, UPDATE_MODE, ROW_FORMAT, type DatabaseReceiverConfig } from '../database-receiver.js';
import { ConnectionPool, type TakingTx } from '../connection-pool.js';
import { makeMockLogger } from '../../__fixtures__/mock-logger.js';
import type { RawMessage, DispatchResult } from '../../base.js';
import { stderr, type Result } from '@galvanigraph/core-util';

function makeConfig(overrides?: Partial<DatabaseReceiverConfig>): DatabaseReceiverConfig {
  return {
    host: 'localhost',
    port: 5432,
    database: 'testdb',
    username: 'testuser',
    password: 'testpass',
    selectQuery: 'SELECT * FROM messages WHERE processed = false',
    updateQuery: '',
    updateMode: UPDATE_MODE.NEVER,
    pollingIntervalMs: 5_000,
    rowFormat: ROW_FORMAT.JSON,
    ...overrides,
  };
}

function makeDispatcher(
  handler?: (raw: RawMessage) => DispatchResult,
): (raw: RawMessage) => Promise<Result<DispatchResult>> {
  return async (raw) => ({
    ok: true as const,
    value: handler
      ? handler(raw)
      : { messageId: 1 },
    error: null,
  });
}

function makeFailDispatcher(): (raw: RawMessage) => Promise<Result<DispatchResult>> {
  return async () => ({
    ok: false as const,
    value: null,
    error: stderr({ name: 'Error', code: 'DISPATCH_FAILED', message: 'dispatch failed' }),
  });
}

function makeMockPool(): {
  pool: ConnectionPool;
  createFn: ReturnType<typeof vi.fn>;
  queryFn: ReturnType<typeof vi.fn>;
  destroyFn: ReturnType<typeof vi.fn>;
  transactionFn: ReturnType<typeof vi.fn>;
} {
  const createFn = vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null });
  const queryFn = vi.fn().mockResolvedValue({
    ok: true,
    value: { rows: [], rowCount: 0 },
    error: null,
  });
  const destroyFn = vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null });

  // A queryFn error is thrown, as the real TxQuery does, rolling back the tx.
  const transactionFn = vi.fn().mockImplementation(async (fn: (tx: Pick<TakingTx, 'first'> & { query: (sql: string, params: readonly unknown[]) => Promise<unknown> }) => Promise<unknown>) => {
    try {
      const value = await fn({
        first: async (sql, limit) => {
          const r = await queryFn(sql, []);
          if (!r.ok) throw r.error;
          return r.value.rows.slice(0, limit);
        },
        query: async (sql, params) => {
          // Savepoint bookkeeping is not a query the tests count.
          if (/^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) /.test(sql)) return { rows: [], rowCount: 0 };
          const r = await queryFn(sql, params);
          if (!r.ok) throw r.error;
          return r.value;
        },
      });
      return { ok: true, value, error: null };
    } catch (error) {
      return { ok: false, value: null, error };
    }
  });

  const pool = {
    create: createFn,
    query: queryFn,
    firstReadOnly: async (sql: string, limit: number) => {
      const result = await (queryFn as (sql: string) => Promise<Result<{ rows: unknown[] }>>)(sql);
      return result.ok ? { ...result, value: result.value.rows.slice(0, limit) } : result;
    },
    destroy: destroyFn,
    acquireClient: vi.fn(),
    transaction: transactionFn,
  } as unknown as ConnectionPool;

  return { pool, createFn, queryFn, destroyFn, transactionFn };
}

let receiver: DatabaseReceiver | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});

afterEach(async () => {
  vi.useRealTimers();
  if (receiver) {
    await receiver.onStop();
    await receiver.onUndeploy();
    receiver = null;
  }
});

describe('DatabaseReceiver', () => {
  describe('onDeploy', () => {
    it('refuses a query of two statements, of which PostgreSQL runs both and gives the rows of neither', async () => {
      const result = await new DatabaseReceiver(makeConfig({ selectQuery: 'SELECT id FROM t; UPDATE t SET done = true' })).onDeploy();
      expect(!result.ok && result.error.message).toContain('selectQuery has more than one statement');
    });

    it.each([
      ['postgresql', UPDATE_MODE.ALWAYS, /^selectQuery is a statement \(CALL\) and not a query. updateMode ALWAYS adds a lock to it.*every poll would fail. On PostgreSQL a procedure returns at most one row/],
      ['postgresql', UPDATE_MODE.ONCE, /updateMode ONCE reads the rows through a cursor.*every poll would fail. On PostgreSQL a procedure returns at most one row/],
      ['mysql', UPDATE_MODE.ON_SUCCESS, /updateMode ON_SUCCESS adds a lock to it.*every poll would fail. Use NEVER .*, ONCE when it only returns them/],
    ] as const)('refuses a CALL on %s with %s, and names only what works there (#795)', async (vendor, updateMode, why) => {
      const result = await new DatabaseReceiver(makeConfig({ vendor, selectQuery: 'CALL due()', updateMode, updateQuery: 'UPDATE t SET done = 1' })).onDeploy();
      expect(!result.ok && result.error.message).toMatch(why);
    });

    it.each([['postgresql', UPDATE_MODE.NEVER], ['mysql', UPDATE_MODE.NEVER], ['mysql', UPDATE_MODE.ONCE]] as const)('takes a CALL on %s with %s (#795)', async (vendor, updateMode) => {
      expect((await new DatabaseReceiver(makeConfig({ vendor, selectQuery: 'CALL due()', updateMode, updateQuery: 'UPDATE t SET done = 1' })).onDeploy()).ok).toBe(true);
    });

    it('validates host is required', async () => {
      receiver = new DatabaseReceiver(makeConfig({ host: '' }));
      const result = await receiver.onDeploy();
      expect(result.ok).toBe(false);
    });

    it('validates database name is required', async () => {
      receiver = new DatabaseReceiver(makeConfig({ database: '' }));
      const result = await receiver.onDeploy();
      expect(result.ok).toBe(false);
    });

    it('validates selectQuery is required', async () => {
      receiver = new DatabaseReceiver(makeConfig({ selectQuery: '' }));
      const result = await receiver.onDeploy();
      expect(result.ok).toBe(false);
    });

    it('validates polling interval minimum', async () => {
      receiver = new DatabaseReceiver(makeConfig({ pollingIntervalMs: 50 }));
      const result = await receiver.onDeploy();
      expect(result.ok).toBe(false);
    });

    it('validates updateQuery required when updateMode is not NEVER', async () => {
      receiver = new DatabaseReceiver(makeConfig({
        updateMode: UPDATE_MODE.ALWAYS,
        updateQuery: '',
      }));
      const result = await receiver.onDeploy();
      expect(result.ok).toBe(false);
    });

    it('deploys with valid config', async () => {
      receiver = new DatabaseReceiver(makeConfig());
      const result = await receiver.onDeploy();
      expect(result.ok).toBe(true);
    });

    it('deploys with updateMode ON_SUCCESS and updateQuery', async () => {
      receiver = new DatabaseReceiver(makeConfig({
        updateMode: UPDATE_MODE.ON_SUCCESS,
        updateQuery: 'UPDATE messages SET processed = true WHERE id = ${id}',
      }));
      const result = await receiver.onDeploy();
      expect(result.ok).toBe(true);
    });

    it('refuses a name between quotes in the updateQuery for SQL Server, which would mark no row', async () => {
      const deploy = (updateQuery: string): ReturnType<DatabaseReceiver['onDeploy']> => new DatabaseReceiver(makeConfig({ vendor: 'sqlserver', updateMode: UPDATE_MODE.ALWAYS, updateQuery }), undefined, makeMockLogger().logger).onDeploy();
      const refused = await deploy("UPDATE t SET done = 1 WHERE id = '${id}'");
      expect(!refused.ok && refused.error.message).toContain('leave the quotes out');
      expect((await deploy('UPDATE t SET done = 1 WHERE id = ${id}')).ok).toBe(true);
    });

    // #445: two sources can take one row, and the database gives no error.
    describe('with a query whose lock may hold none of its rows', () => {
      const CTE = 'WITH c AS (SELECT id FROM messages WHERE processed = false) SELECT * FROM c';
      const claiming = { updateMode: UPDATE_MODE.ALWAYS, updateQuery: 'UPDATE messages SET processed = true WHERE id = ${id}' };

      it('deploys, and warns with why, without the query', async () => {
        const { logger, warnings } = makeMockLogger();
        receiver = new DatabaseReceiver(makeConfig({ ...claiming, selectQuery: CTE }), undefined, logger);

        const result = await receiver.onDeploy();

        expect(result.ok).toBe(true);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]?.msg).toContain('two sources on the same table can take the same row');
        expect(warnings[0]?.obj).toEqual({ database: 'testdb', why: expect.stringContaining('WITH query') });
        expect(JSON.stringify(warnings[0])).not.toContain('processed = false');
      });

      it('says nothing without an update mode, which claims no row', async () => {
        const { logger, warnings } = makeMockLogger();
        receiver = new DatabaseReceiver(makeConfig({ selectQuery: CTE }), undefined, logger);

        expect((await receiver.onDeploy()).ok).toBe(true);
        expect(warnings).toEqual([]);
      });

      it('says nothing for a plain SELECT', async () => {
        const { logger, warnings } = makeMockLogger();
        receiver = new DatabaseReceiver(makeConfig(claiming), undefined, logger);

        expect((await receiver.onDeploy()).ok).toBe(true);
        expect(warnings).toEqual([]);
      });
    });
  });

  describe('onStart', () => {
    it('errors if dispatcher not set', async () => {
      const { pool } = makeMockPool();
      receiver = new DatabaseReceiver(makeConfig(), pool);
      const result = await receiver.onStart();
      expect(result.ok).toBe(false);
    });

    it('creates pool and starts polling', async () => {
      const { pool, createFn } = makeMockPool();
      receiver = new DatabaseReceiver(makeConfig(), pool);
      receiver.setDispatcher(makeDispatcher());

      const result = await receiver.onStart();

      expect(result.ok).toBe(true);
      expect(createFn).toHaveBeenCalledTimes(1);
    });

    it('opens the pool with a 30s statement timeout and TLS off unless tls is true', async () => {
      const { pool, createFn } = makeMockPool();
      receiver = new DatabaseReceiver(makeConfig(), pool);
      receiver.setDispatcher(makeDispatcher());

      await receiver.onStart();

      expect(createFn.mock.calls[0]![0]).toStrictEqual({
        host: 'localhost', port: 5432, database: 'testdb', user: 'testuser', password: 'testpass',
        maxConnections: 5, idleTimeoutMs: 30_000, connectionTimeoutMs: 10_000, tls: false, statementTimeoutMs: 30_000,
      });
    });

    it('opens the pool with TLS when tls is true', async () => {
      const { pool, createFn } = makeMockPool();
      receiver = new DatabaseReceiver(makeConfig({ tls: true }), pool);
      receiver.setDispatcher(makeDispatcher());

      await receiver.onStart();

      expect(createFn.mock.calls[0]![0]).toMatchObject({ tls: true, statementTimeoutMs: 30_000 });
    });
  });

  describe('poll cycle', () => {
    it('dispatches each row as a JSON message', async () => {
      const captured: RawMessage[] = [];
      const { pool, queryFn } = makeMockPool();

      queryFn.mockResolvedValue({
        ok: true,
        value: {
          rows: [
            { id: 1, name: 'patient1' },
            { id: 2, name: 'patient2' },
          ],
          rowCount: 2,
        },
        error: null,
      });

      receiver = new DatabaseReceiver(makeConfig(), pool);
      receiver.setDispatcher(makeDispatcher((raw) => {
        captured.push(raw);
        return { messageId: captured.length };
      }));
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(captured).toHaveLength(2);
      expect(JSON.parse(captured[0]!.content)).toEqual({ id: 1, name: 'patient1' });
      expect(JSON.parse(captured[1]!.content)).toEqual({ id: 2, name: 'patient2' });
    });

    it('includes database metadata in sourceMap', async () => {
      let capturedRaw: RawMessage | null = null;
      const { pool, queryFn } = makeMockPool();

      queryFn.mockResolvedValue({
        ok: true,
        value: { rows: [{ id: 1 }], rowCount: 1 },
        error: null,
      });

      receiver = new DatabaseReceiver(makeConfig(), pool);
      receiver.setDispatcher(makeDispatcher((raw) => {
        capturedRaw = raw;
        return { messageId: 1 };
      }));
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(capturedRaw).not.toBeNull();
      expect(capturedRaw!.sourceMap['database']).toBe('testdb');
      expect(capturedRaw!.sourceMap['host']).toBe('localhost');
      expect(capturedRaw!.sourceMap['port']).toBe(5432);
    });

    it('handles empty result set', async () => {
      const captured: RawMessage[] = [];
      const { pool } = makeMockPool();

      receiver = new DatabaseReceiver(makeConfig(), pool);
      receiver.setDispatcher(makeDispatcher((raw) => {
        captured.push(raw);
        return { messageId: 1 };
      }));
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(captured).toHaveLength(0);
    });

    it('skips poll when query fails', async () => {
      const captured: RawMessage[] = [];
      const { pool, queryFn } = makeMockPool();

      queryFn.mockResolvedValue({
        ok: false,
        value: null,
        error: { name: 'Error', code: 'QUERY_FAILED', message: 'query error' },
      });

      receiver = new DatabaseReceiver(makeConfig(), pool);
      receiver.setDispatcher(makeDispatcher((raw) => {
        captured.push(raw);
        return { messageId: 1 };
      }));
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(captured).toHaveLength(0);
    });
  });

  describe('update modes', () => {
    it('does not execute update when updateMode is NEVER', async () => {
      const { pool, queryFn } = makeMockPool();

      queryFn.mockResolvedValue({
        ok: true,
        value: { rows: [{ id: 1 }], rowCount: 1 },
        error: null,
      });

      receiver = new DatabaseReceiver(makeConfig({
        updateMode: UPDATE_MODE.NEVER,
      }), pool);
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(queryFn).toHaveBeenCalledTimes(1);
    });

    it('executes update when updateMode is ALWAYS', async () => {
      const { pool, queryFn } = makeMockPool();

      queryFn.mockResolvedValue({
        ok: true,
        value: { rows: [{ id: 1 }], rowCount: 1 },
        error: null,
      });

      receiver = new DatabaseReceiver(makeConfig({
        updateMode: UPDATE_MODE.ALWAYS,
        updateQuery: 'UPDATE messages SET processed = true WHERE id = ${id}',
      }), pool);
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(queryFn).toHaveBeenCalledTimes(2);
      expect(queryFn.mock.calls[1]![0]).toBe(
        'UPDATE messages SET processed = true WHERE id = $1',
      );
      expect(queryFn.mock.calls[1]![1]).toEqual([1]);
    });

    it('executes update on success only when updateMode is ON_SUCCESS', async () => {
      const { pool, queryFn } = makeMockPool();

      queryFn.mockResolvedValue({
        ok: true,
        value: { rows: [{ id: 1 }], rowCount: 1 },
        error: null,
      });

      receiver = new DatabaseReceiver(makeConfig({
        updateMode: UPDATE_MODE.ON_SUCCESS,
        updateQuery: 'UPDATE messages SET processed = true WHERE id = ${id}',
      }), pool);
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(queryFn).toHaveBeenCalledTimes(2);
    });

    it('skips update on dispatch failure when updateMode is ON_SUCCESS', async () => {
      const { pool, queryFn } = makeMockPool();

      queryFn.mockResolvedValue({
        ok: true,
        value: { rows: [{ id: 1 }], rowCount: 1 },
        error: null,
      });

      receiver = new DatabaseReceiver(makeConfig({
        updateMode: UPDATE_MODE.ON_SUCCESS,
        updateQuery: 'UPDATE messages SET processed = true WHERE id = ${id}',
      }), pool);
      receiver.setDispatcher(makeFailDispatcher());
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(queryFn).toHaveBeenCalledTimes(1);
    });

    it('executes update even on failure when updateMode is ALWAYS', async () => {
      const { pool, queryFn } = makeMockPool();

      queryFn.mockResolvedValue({
        ok: true,
        value: { rows: [{ id: 1 }], rowCount: 1 },
        error: null,
      });

      receiver = new DatabaseReceiver(makeConfig({
        updateMode: UPDATE_MODE.ALWAYS,
        updateQuery: 'UPDATE messages SET processed = true WHERE id = ${id}',
      }), pool);
      receiver.setDispatcher(makeFailDispatcher());
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(queryFn).toHaveBeenCalledTimes(2);
    });
  });

  describe('lifecycle', () => {
    it('stops and destroys pool', async () => {
      const { pool, destroyFn } = makeMockPool();

      receiver = new DatabaseReceiver(makeConfig(), pool);
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();

      const stopResult = await receiver.onStop();
      expect(stopResult.ok).toBe(true);
      expect(destroyFn).toHaveBeenCalledTimes(1);

      receiver = null;
    });

    it('halt destroys pool', async () => {
      const { pool, destroyFn } = makeMockPool();

      receiver = new DatabaseReceiver(makeConfig(), pool);
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();

      const haltResult = await receiver.onHalt();
      expect(haltResult.ok).toBe(true);
      expect(destroyFn).toHaveBeenCalledTimes(1);

      receiver = null;
    });

    it('undeploy clears dispatcher', async () => {
      const { pool } = makeMockPool();

      receiver = new DatabaseReceiver(makeConfig(), pool);
      receiver.setDispatcher(makeDispatcher());

      const result = await receiver.onUndeploy();
      expect(result.ok).toBe(true);

      receiver = null;
    });
  });

  describe('atomic claim (no double-processing)', () => {
    it('issues the SELECT with a row lock in claim mode', async () => {
      const { pool, queryFn, transactionFn } = makeMockPool();
      queryFn.mockResolvedValue({ ok: true, value: { rows: [{ id: 1 }], rowCount: 1 }, error: null });

      receiver = new DatabaseReceiver(makeConfig({
        updateMode: UPDATE_MODE.ON_SUCCESS,
        updateQuery: 'UPDATE t SET processed = true WHERE id = ${id}',
      }), pool);
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();
      await vi.advanceTimersByTimeAsync(5_000);

      expect(transactionFn).toHaveBeenCalled();
      const selectSql = queryFn.mock.calls[0]![0] as string;
      expect(selectSql).toContain('FOR UPDATE SKIP LOCKED');
    });

    // Regression: on MySQL a deadlock rolls back the whole transaction, savepoint
    // included, so ROLLBACK TO SAVEPOINT fails too. The acks of rows already
    // dispatched were lost and those rows were dispatched again next poll.
    it('acks rows a failed poll already dispatched without dispatching them again', async () => {
      const processed = new Set<number>();
      let deadlocked = false;
      const pool = {
        create: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
        destroy: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
        query: vi.fn(),
        transaction: vi.fn().mockImplementation(async (fn: (tx: { query: (sql: string, params: readonly unknown[]) => Promise<unknown> }) => Promise<unknown>) => {
          const writes = new Set<number>();
          let rolledBack = false;
          const tx = {
            first: async (sql: string) => (await tx.query(sql, [])).rows,
            query: async (sql: string, params: readonly unknown[]) => {
              if (/for update skip locked/i.test(sql)) {
                const rows = [1, 2, 3].filter((id) => !processed.has(id)).map((id) => ({ id }));
                return { rows, rowCount: rows.length };
              }
              if (sql.startsWith('SAVEPOINT') || sql.startsWith('RELEASE')) return { rows: [], rowCount: 0 };
              if (sql.startsWith('ROLLBACK TO')) {
                if (rolledBack) throw new Error('SAVEPOINT ack_row does not exist');
                return { rows: [], rowCount: 0 };
              }
              const id = params[0] as number;
              if (id === 2 && !deadlocked) {
                deadlocked = true;
                rolledBack = true;
                throw Object.assign(new Error('Deadlock found when trying to get lock'), { errno: 1213 });
              }
              writes.add(id);
              return { rows: [], rowCount: 1 };
            },
          };
          try {
            const value = await fn(tx);
            for (const id of writes) processed.add(id);
            return { ok: true, value, error: null };
          } catch (error) {
            return { ok: false, value: null, error };
          }
        }),
      } as unknown as ConnectionPool;
      const dispatched: number[] = [];
      receiver = new DatabaseReceiver(makeConfig({
        updateMode: UPDATE_MODE.ALWAYS,
        updateQuery: 'UPDATE t SET processed = true WHERE id = ${id}',
      }), pool);
      receiver.setDispatcher(makeDispatcher((raw) => {
        const id = (JSON.parse(raw.content) as { id: number }).id;
        dispatched.push(id);
        return { messageId: id };
      }));
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(dispatched).toEqual([1, 2, 3]);
      expect([...processed].sort()).toEqual([1, 2, 3]);
    });

    it('two concurrent pollers over a locking table dispatch each row exactly once', async () => {
      const table = [1, 2, 3].map((id) => ({ id, processed: false, locked: false }));
      const dispatched: number[] = [];

      const sharedPool = {
        create: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
        destroy: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
        query: vi.fn(),
        acquireClient: vi.fn(),
        transaction: vi.fn().mockImplementation(async (fn: (tx: { query: (sql: string, params: readonly unknown[]) => Promise<unknown> }) => Promise<unknown>) => {
          const claimed: typeof table = [];
          const tx = {
            first: async (sql: string) => (await tx.query(sql, [])).rows,
            query: async (sql: string, params: readonly unknown[]) => {
              if (/for update skip locked/i.test(sql)) {
                const avail = table.filter((r) => !r.processed && !r.locked);
                for (const r of avail) { r.locked = true; claimed.push(r); }
                return { rows: avail.map((r) => ({ id: r.id })), rowCount: avail.length };
              }
              const id = params[0];
              const row = table.find((r) => r.id === id);
              if (row) row.processed = true;
              return { rows: [], rowCount: 1 };
            },
          };
          try {
            const value = await fn(tx);
            for (const r of claimed) r.locked = false;
            return { ok: true, value, error: null };
          } catch (error) {
            for (const r of claimed) r.locked = false;
            return { ok: false, value: null, error };
          }
        }),
      } as unknown as ConnectionPool;

      const cfg = makeConfig({
        updateMode: UPDATE_MODE.ON_SUCCESS,
        updateQuery: 'UPDATE t SET processed = true WHERE id = ${id}',
      });
      const dispatcher = makeDispatcher((raw) => {
        const id = (JSON.parse(raw.content) as { id: number }).id;
        dispatched.push(id);
        return { messageId: id };
      });

      const a = new DatabaseReceiver(cfg, sharedPool);
      const b = new DatabaseReceiver(cfg, sharedPool);
      a.setDispatcher(dispatcher);
      b.setDispatcher(dispatcher);
      await a.onStart();
      await b.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect([...dispatched].sort()).toEqual([1, 2, 3]);
      expect(new Set(dispatched).size).toBe(dispatched.length);
      expect(table.every((r) => r.processed)).toBe(true);

      await a.onStop();
      await b.onStop();
    });
  });

  describe('failure visibility', () => {
    it('logs an error when the SELECT query fails (e.g. expired creds)', async () => {
      const { pool, queryFn } = makeMockPool();
      queryFn.mockResolvedValue({ ok: false, value: null, error: { name: 'Error', code: 'ECONNREFUSED', message: 'connection refused' } });
      const { logger, errors } = makeMockLogger();

      receiver = new DatabaseReceiver(makeConfig(), pool, logger);
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(errors.some((e) => e.msg.includes('SELECT failed'))).toBe(true);
    });

    it('logs an error when a mark-as-processed UPDATE fails', async () => {
      const { pool, queryFn } = makeMockPool();
      queryFn
        .mockResolvedValueOnce({ ok: true, value: { rows: [{ id: 1 }], rowCount: 1 }, error: null })
        .mockResolvedValueOnce({ ok: false, value: null, error: { name: 'Error', code: 'X', message: 'update failed' } });
      const { logger, errors } = makeMockLogger();

      receiver = new DatabaseReceiver(
        makeConfig({ updateMode: UPDATE_MODE.ALWAYS, updateQuery: 'UPDATE messages SET processed = true WHERE id = :id' }),
        pool,
        logger,
      );
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(errors.some((e) => e.msg.includes('UPDATE failed'))).toBe(true);
    });
  });
});

describe('DatabaseReceiver when the pipeline recorded an error', () => {
  it('marks the row processed under ON_SUCCESS, so it is not read and recorded again every poll', async () => {
    const { pool, queryFn } = makeMockPool();
    queryFn.mockResolvedValue({ ok: true, value: { rows: [{ id: 1 }], rowCount: 1 }, error: null });

    receiver = new DatabaseReceiver(makeConfig({
      updateMode: UPDATE_MODE.ON_SUCCESS,
      updateQuery: 'UPDATE messages SET processed = true WHERE id = ${id}',
    }), pool);
    receiver.setDispatcher(makeDispatcher(() => ({ messageId: 4, status: 'ERROR' })));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    const statements = queryFn.mock.calls.map((c) => String(c[0]));
    expect(statements.some((sql) => sql.startsWith('UPDATE messages SET processed = true'))).toBe(true);
  });

  it('logs that updateQuery names a column the row does not have, runs no update, and marks the other row (#411)', async () => {
    const { pool, queryFn } = makeMockPool();
    queryFn.mockResolvedValueOnce({ ok: true, value: { rows: [{ code: 1 }, { id: 2 }], rowCount: 2 }, error: null });
    const { logger, errors } = makeMockLogger();
    receiver = new DatabaseReceiver(makeConfig({ updateMode: UPDATE_MODE.ALWAYS, updateQuery: 'UPDATE t SET done = true WHERE id = ${id}' }), pool, logger);
    receiver.setDispatcher(makeDispatcher(() => ({ messageId: 1, variables: {} })));
    await receiver.onStart();

    await vi.advanceTimersByTimeAsync(5_000);

    expect(errors).toMatchObject([{ obj: { errMsg: 'The row has no column "id", which updateQuery names, and no script map had a variable of that name once its message had run' }, msg: expect.stringContaining('mark-as-processed UPDATE failed') as string }]);
    expect(queryFn.mock.calls.filter(([sql]) => String(sql).startsWith('UPDATE'))).toEqual([['UPDATE t SET done = true WHERE id = $1', [2]]]);
  });

  it('leaves the row for the next poll under ON_SUCCESS when the pipeline could not take the message', async () => {
    const { pool, queryFn } = makeMockPool();
    queryFn.mockResolvedValue({ ok: true, value: { rows: [{ id: 1 }], rowCount: 1 }, error: null });

    receiver = new DatabaseReceiver(makeConfig({
      updateMode: UPDATE_MODE.ON_SUCCESS,
      updateQuery: 'UPDATE messages SET processed = true WHERE id = ${id}',
    }), pool);
    receiver.setDispatcher(async () => ({ ok: false as const, value: null, error: new Error('store down') }) as never);
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    const statements = queryFn.mock.calls.map((c) => String(c[0]));
    expect(statements.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
  });

  it('marks a filtered row processed under ON_SUCCESS', async () => {
    const { pool, queryFn } = makeMockPool();
    queryFn.mockResolvedValue({ ok: true, value: { rows: [{ id: 1 }], rowCount: 1 }, error: null });

    receiver = new DatabaseReceiver(makeConfig({
      updateMode: UPDATE_MODE.ON_SUCCESS,
      updateQuery: 'UPDATE messages SET processed = true WHERE id = ${id}',
    }), pool);
    receiver.setDispatcher(makeDispatcher(() => ({ messageId: 4, status: 'FILTERED' })));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(queryFn).toHaveBeenCalledTimes(2);
  });
});

describe('DatabaseReceiver whose updateQuery names what the row does not have as written (#725)', () => {
  const UPDATE = 'UPDATE t SET note = ${note} WHERE id = ${id}';

  /** One poll of these rows; the later ones return none, unless `polls` says otherwise. */
  async function poll(
    rows: ReadonlyArray<Record<string, unknown>>, updateQuery: string, result: Partial<DispatchResult> = {},
  ): Promise<{ readonly updates: unknown[][]; readonly errors: string[]; readonly wanted: unknown[] }> {
    const { pool, queryFn } = makeMockPool();
    queryFn.mockResolvedValueOnce({ ok: true, value: { rows, rowCount: rows.length }, error: null });
    const { logger, errors } = makeMockLogger();
    const wanted: unknown[] = [];
    receiver = new DatabaseReceiver(makeConfig({ updateMode: UPDATE_MODE.ON_SUCCESS, updateQuery }), pool, logger);
    receiver.setDispatcher(makeDispatcher((raw) => { wanted.push(raw.variablesWanted); return { messageId: 1, ...result }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);
    return {
      updates: queryFn.mock.calls.filter(([sql]) => String(sql).startsWith('UPDATE')) as unknown[][],
      errors: errors.map((e) => String((e.obj as { errMsg?: unknown }).errMsg)),
      wanted,
    };
  }

  it.each([['ID', 'id'], ['id', 'ID'], ['Order_Id', 'order_ID']])('finds the column %s by the name %s, and asks the message for nothing', async (column, name) => {
    const { updates, errors, wanted } = await poll([{ [column]: 7 }], `UPDATE t SET done = true WHERE id = \${${name}}`);
    expect(updates).toEqual([['UPDATE t SET done = true WHERE id = $1', [7]]]);
    expect(errors).toEqual([]);
    expect(wanted).toEqual([undefined]);
  });

  it('takes the column written as the name when another differs from it only by case', async () => {
    const { updates } = await poll([{ ID: 1, id: 2 }], 'UPDATE t SET done = true WHERE id = ${id}');
    expect(updates).toEqual([['UPDATE t SET done = true WHERE id = $1', [2]]]);
  });

  it('marks nothing when two columns differ from the name only by case, whatever the message has', async () => {
    const { updates, errors } = await poll([{ ID: 1, Id: 2 }], 'UPDATE t SET done = true WHERE id = ${id}', { variables: { id: 3 } });
    expect(updates).toEqual([]);
    expect(errors).toEqual(['The row has the columns "ID" and "Id", and updateQuery names "id"; name one of them as it is written, or give them names that differ']);
  });

  it('binds a variable of the message for a name that is no column, and a column before a variable', async () => {
    const { updates, wanted } = await poll([{ id: 1 }], UPDATE, { variables: { note: 'sent', id: 99 } });
    expect(wanted).toEqual([['note']]);
    expect(updates).toEqual([['UPDATE t SET note = $1 WHERE id = $2', ['sent', 1]]]);
  });

  it('writes NULL for a variable that a script set to null', async () => {
    const { updates, errors } = await poll([{ id: 1 }], UPDATE, { variables: { note: null } });
    expect(updates).toEqual([['UPDATE t SET note = $1 WHERE id = $2', [null, 1]]]);
    expect(errors).toEqual([]);
  });

  it('marks nothing for a variable that the message does not have', async () => {
    const { updates, errors } = await poll([{ id: 1 }], UPDATE, { variables: {} });
    expect(updates).toEqual([]);
    expect(errors).toEqual(['The row has no column "note", which updateQuery names, and no script map had a variable of that name once its message had run']);
  });

  it('says that a message still to be processed has no variables yet', async () => {
    const { updates, errors } = await poll([{ id: 1 }], UPDATE, { queued: true });
    expect(updates).toEqual([]);
    expect(errors).toEqual(['The row has no column "note", which updateQuery names, and its message has no variables yet: the channel answers on receipt']);
  });

  const cut = `a${String.fromCharCode(0xd83d)}`;

  it.each([[cut], [['whole', [cut]]]])('refuses a variable cut through a character, which the database would get changed', async (note) => {
    const { updates, errors } = await poll([{ id: 1 }], UPDATE, { variables: { note } });
    expect(updates).toEqual([]);
    expect(errors[0]).toContain('The variable "note", which updateQuery names, holds');
  });

  it('keeps the variables of a row it could not mark until it can, and does not dispatch it again', async () => {
    const { pool, queryFn } = makeMockPool();
    let refuse = true;
    let dispatches = 0;
    const marked: unknown[] = [];
    queryFn.mockImplementation(async (sql: string, params: readonly unknown[]) => {
      if (!sql.startsWith('UPDATE')) return { ok: true, value: { rows: marked.length > 0 ? [] : [{ id: 1 }], rowCount: 1 }, error: null };
      if (refuse) return { ok: false, value: null, error: new Error('constraint') };
      marked.push(params);
      return { ok: true, value: { rows: [], rowCount: 1 }, error: null };
    });
    receiver = new DatabaseReceiver(makeConfig({ updateMode: UPDATE_MODE.ON_SUCCESS, updateQuery: UPDATE }), pool, makeMockLogger().logger);
    receiver.setDispatcher(makeDispatcher(() => { dispatches += 1; return { messageId: 1, variables: { note: 'sent' } }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(10_000);
    refuse = false;
    await vi.advanceTimersByTimeAsync(5_000);

    expect(dispatches).toBe(1);
    expect(marked).toEqual([['sent', 1]]);
  });

  it('marks each of two rows that read the same with the variables of a message of its own', async () => {
    const { pool, queryFn } = makeMockPool();
    const marked: unknown[] = [];
    let refused: unknown = 'first';
    queryFn.mockImplementation(async (sql: string, params: readonly unknown[]) => {
      if (!sql.startsWith('UPDATE')) {
        const rows = Array.from({ length: 2 - marked.length }, () => ({ id: 1 }));
        return { ok: true, value: { rows, rowCount: rows.length }, error: null };
      }
      if (params[0] === refused) return { ok: false, value: null, error: new Error('constraint') };
      marked.push(params);
      return { ok: true, value: { rows: [], rowCount: 1 }, error: null };
    });
    const notes = ['first', 'second'];
    receiver = new DatabaseReceiver(makeConfig({ updateMode: UPDATE_MODE.ON_SUCCESS, updateQuery: UPDATE }), pool, makeMockLogger().logger);
    receiver.setDispatcher(makeDispatcher(() => ({ messageId: 1, variables: { note: notes.shift() } })));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);
    refused = null;
    await vi.advanceTimersByTimeAsync(5_000);

    expect(marked).toEqual([['second', 1], ['first', 1]]);
  });

  it('asks for no variable when it marks no rows', async () => {
    const { pool, queryFn } = makeMockPool();
    queryFn.mockResolvedValueOnce({ ok: true, value: { rows: [{ id: 1 }], rowCount: 1 }, error: null });
    const wanted: unknown[] = [];
    receiver = new DatabaseReceiver(makeConfig({ updateQuery: UPDATE }), pool, makeMockLogger().logger);
    receiver.setDispatcher(makeDispatcher((raw) => { wanted.push(raw.variablesWanted); return { messageId: 1 }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(wanted).toEqual([undefined]);
  });
});

describe('DatabaseReceiver row limit', () => {
  const RETURNING = 'UPDATE t SET done = true WHERE NOT done RETURNING id';
  const CLAIMING = 'WITH t AS (UPDATE m SET taken = true RETURNING id) SELECT id FROM t FOR UPDATE';

  async function polled(rows: number, overrides: Partial<DatabaseReceiverConfig>, polls = 1): Promise<{ readonly dispatched: number; readonly warn: ReturnType<typeof vi.fn> }> {
    const { pool, queryFn } = makeMockPool();
    const all = Array.from({ length: rows }, (_, i) => ({ id: i + 1 }));
    queryFn.mockImplementation(async (sql: string) => ({ ok: true, value: sql === 'MARK' ? { rows: [], rowCount: 1 } : { rows: all, rowCount: rows }, error: null }));
    const warn = vi.fn();
    let dispatched = 0;
    receiver = new DatabaseReceiver(makeConfig(overrides), pool, { error: vi.fn(), warn, info: vi.fn(), debug: vi.fn() });
    receiver.setDispatcher(makeDispatcher(() => { dispatched += 1; return { messageId: 1 }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000 * polls);
    return { dispatched, warn };
  }

  it('sends at most 1,000 rows of a query that only reads, and says once that the query must leave out what was sent', async () => {
    const { dispatched, warn } = await polled(1_001, {}, 3);
    expect(dispatched).toBe(3_000);
    expect(warn.mock.calls).toEqual([[expect.objectContaining({ rows: 1_000, limit: 1_000 }), expect.stringContaining('only if selectQuery leaves out the rows that were sent')]]);
  });

  it('says nothing of a full poll whose rows are marked one by one', async () => {
    const { dispatched, warn } = await polled(1_001, { updateMode: UPDATE_MODE.ON_SUCCESS, updateQuery: 'MARK' });
    expect(dispatched).toBe(1_000);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    [RETURNING, UPDATE_MODE.NEVER],
    [CLAIMING, UPDATE_MODE.ALWAYS],
  ])('sends every row of a query that may mark them itself, and says once where the limit goes: %s', async (selectQuery, updateMode) => {
    const { dispatched, warn } = await polled(1_001, { selectQuery, updateMode, updateQuery: 'MARK' }, 3);
    expect(dispatched).toBe(3_003);
    const told = warn.mock.calls.filter(([, text]) => String(text).includes('Put a limit inside the statement'));
    expect(told).toEqual([[expect.objectContaining({ rows: 1_001 }), expect.any(String)]]);
  });

  it.each(['25006', 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION'])('sends every row when only the database can tell that the query writes, and asks it once (%s)', async (code) => {
    const { pool, queryFn } = makeMockPool();
    queryFn.mockResolvedValue({ ok: true, value: { rows: Array.from({ length: 1_001 }, (_, id) => ({ id })), rowCount: 1_001 }, error: null });
    const asked = vi.fn(async () => ({ ok: false, value: null, error: Object.assign(new Error('read-only transaction'), { code }) }));
    let dispatched = 0;
    receiver = new DatabaseReceiver(makeConfig({ selectQuery: 'SELECT * FROM a_view' }), Object.assign(pool, { firstReadOnly: asked }), makeMockLogger().logger);
    receiver.setDispatcher(makeDispatcher(() => { dispatched += 1; return { messageId: 1 }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(dispatched).toBe(2_002);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it.each(['onStop', 'onHalt'] as const)('does not start a query that writes once the source has ended (%s)', async (end) => {
    const { pool, queryFn } = makeMockPool();
    let ended: Promise<unknown> = Promise.resolve();
    const source = new DatabaseReceiver(makeConfig({ selectQuery: 'SELECT * FROM a_view' }), Object.assign(pool, {
      firstReadOnly: async () => {
        ended = source[end]();
        return { ok: false, value: null, error: Object.assign(new Error('read-only transaction'), { code: '25006' }) };
      },
    }), makeMockLogger().logger);
    source.setDispatcher(makeDispatcher());
    await source.onStart();
    await vi.advanceTimersByTimeAsync(5_000);
    await ended;
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('does not run a query again that failed for another reason', async () => {
    const { pool, queryFn } = makeMockPool();
    const asked = vi.fn(async () => ({ ok: false, value: null, error: Object.assign(new Error('no such table'), { code: '42P01' }) }));
    receiver = new DatabaseReceiver(makeConfig(), Object.assign(pool, { firstReadOnly: asked }), makeMockLogger().logger);
    receiver.setDispatcher(makeDispatcher());
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('says nothing of 1,000 rows of such a query', async () => {
    expect((await polled(1_000, { selectQuery: RETURNING })).warn).not.toHaveBeenCalled();
  });

  describe('when the source ends among the rows of a query that may mark them itself', () => {
    async function endedAtFirst(overrides: Partial<DatabaseReceiverConfig>, end: 'onStop' | 'onHalt'): Promise<{ readonly ids: unknown[]; readonly committed: boolean[]; readonly errors: unknown[][]; readonly marks: number }> {
      const { pool, queryFn, transactionFn } = makeMockPool();
      let marks = 0;
      queryFn.mockImplementation(async (sql: string) => {
        if (sql === 'MARK') marks += 1;
        return { ok: true, value: { rows: sql === 'MARK' ? [] : [{ id: 1 }, { id: 2 }, { id: 3 }], rowCount: 3 }, error: null };
      });
      const committed: boolean[] = [];
      const inner = transactionFn.getMockImplementation() as (fn: unknown) => Promise<{ ok: boolean }>;
      transactionFn.mockImplementation(async (fn: unknown) => { const result = await inner(fn); committed.push(result.ok); return result; });
      const error = vi.fn();
      const ids: unknown[] = [];
      const source = new DatabaseReceiver(makeConfig({ updateQuery: 'MARK', ...overrides }), pool, { error, warn: vi.fn(), info: vi.fn(), debug: vi.fn() });
      let ended: Promise<unknown> = Promise.resolve();
      source.setDispatcher(makeDispatcher((raw) => {
        ids.push((JSON.parse(raw.content) as { id: unknown }).id);
        if (ids.length === 1) ended = source[end]();
        return { messageId: 1 };
      }));
      await source.onStart();
      await vi.advanceTimersByTimeAsync(5_000);
      await ended;
      return { ids, committed, errors: error.mock.calls, marks };
    }

    it.each([
      [RETURNING, UPDATE_MODE.NEVER],
      [CLAIMING, UPDATE_MODE.ALWAYS],
    ])('a stop sends the rest first: %s', async (selectQuery, updateMode) => {
      const { ids, errors } = await endedAtFirst({ selectQuery, updateMode }, 'onStop');
      expect(ids).toEqual([1, 2, 3]);
      expect(errors).toEqual([]);
    });

    it('a halt sends no more, and says how many rows were left out', async () => {
      const { ids, errors } = await endedAtFirst({ selectQuery: RETURNING }, 'onHalt');
      expect(ids).toEqual([1]);
      expect(errors).toEqual([[expect.objectContaining({ rows: 2 }), expect.stringContaining('the rest was not sent')]]);
    });

    it('a halt undoes what a claiming query wrote, and marks only the row that was sent', async () => {
      const { ids, committed, errors, marks } = await endedAtFirst({ selectQuery: CLAIMING, updateMode: UPDATE_MODE.ALWAYS }, 'onHalt');
      expect(ids).toEqual([1]);
      expect(committed).toEqual([false, true]);
      expect(marks).toBe(2);
      expect(errors).toEqual([[expect.objectContaining({ errMsg: expect.stringContaining('is undone and the rest is read again') }), 'Database poll transaction failed']]);
    });
  });
});

describe('DatabaseReceiver with compareColumns (#881)', () => {
  const GUARDED = 'UPDATE t SET done = true WHERE id = ${id} AND version = ${version}';

  /** What two polls send and log. The statement that marks a row finds `found` rows, and `rows2` are those of the second poll. */
  async function polledTwice(rows: readonly Record<string, unknown>[], found: number, overrides: Partial<DatabaseReceiverConfig> = {}, rows2 = rows): Promise<{ readonly sent: number; readonly log: ReturnType<typeof makeMockLogger> }> {
    const { pool, queryFn } = makeMockPool();
    let polls = 0;
    queryFn.mockImplementation(async (sql: string) => ({ ok: true, value: { rows: sql.startsWith('SELECT') && ++polls > 1 ? rows2 : rows, rowCount: found }, error: null }));
    Object.assign(pool, { scanReadOnly: async () => ({ ok: true, value: new Map(), error: null }) });
    const log = makeMockLogger();
    let sent = 0;
    receiver = new DatabaseReceiver(makeConfig({ updateMode: UPDATE_MODE.ON_SUCCESS, updateQuery: GUARDED, compareColumns: 'id, version', ...overrides }), pool, log.logger);
    receiver.setDispatcher(makeDispatcher(() => ({ messageId: ++sent })));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(10_000);
    return { sent, log };
  }

  const notFound = (entries: readonly { readonly msg: string }[]): number => entries.filter(({ msg }) => msg.startsWith('updateQuery marked no row')).length;

  it('refuses to deploy when updateQuery does not compare one of them, naming it', async () => {
    const source = new DatabaseReceiver(makeConfig({ updateMode: UPDATE_MODE.ALWAYS, updateQuery: 'UPDATE t SET done = true WHERE id = ${ID}', compareColumns: 'id, version' }), makeMockPool().pool, makeMockLogger().logger);
    const result = await source.onDeploy();
    expect(result.error?.message).toContain('compareColumns names version, and updateQuery does not');
  });

  it('refuses to deploy with several statements, whose row count does not say whether the row was marked', async () => {
    const source = new DatabaseReceiver(makeConfig({ updateMode: UPDATE_MODE.ALWAYS, updateQuery: `${GUARDED}; DELETE FROM log`, compareColumns: 'id, version' }), makeMockPool().pool, makeMockLogger().logger);
    expect((await source.onDeploy()).error?.message).toContain('updateQuery has more than one statement');
  });

  it.each([UPDATE_MODE.NEVER, UPDATE_MODE.ONCE])('does not use them with %s', async (updateMode) => {
    const source = new DatabaseReceiver(makeConfig({ updateMode, updateQuery: 'UPDATE t SET done = true', compareColumns: 'id, version' }), makeMockPool().pool, makeMockLogger().logger);
    expect((await source.onDeploy()).ok).toBe(true);
  });

  it('sends a row once when the statement never finds it, and says so more loudly when the row is still there', async () => {
    const { sent, log } = await polledTwice([{ id: 1, version: 7, at: 'x' }], 0);
    expect(sent).toBe(1);
    expect([notFound(log.warnings), notFound(log.errors)]).toEqual([1, 1]);
  });

  it('takes a statement that counts no rows for one that marked its row, when it is a procedure', async () => {
    const { sent, log } = await polledTwice([{ id: 1, version: 7 }], 0, { updateQuery: 'CALL mark(${id}, ${version})' });
    expect(sent).toBe(2);
    expect([notFound(log.warnings), notFound(log.errors)]).toEqual([0, 0]);
  });

  it.each([
    ['again when one of them changed', { ID: 1, Version: 2, at: 'x' }, 2],
    ['once when another column changed', { ID: 1, Version: 1, at: 'y' }, 1],
  ])('sends a row that could not be marked %s, whatever the case of their names', async (_what, later, times) => {
    expect((await polledTwice([{ ID: 1, Version: 1, at: 'x' }], 0, {}, [later])).sent).toBe(times);
  });

  it.each([
    ['two rows of a poll have the same values in them', [{ id: 1, version: 1, line: 1 }, { id: 1, version: 1, line: 2 }], 'nothing tells them apart'],
    ['a row lacks one of them', [{ id: 1 }], 'The row has no column "version", which compareColumns names'],
    ['two columns could be one of them', [{ Id: 1, ID: 1, version: 1 }], 'compareColumns names "id"'],
  ])('sends nothing and says why when %s', async (_what, rows, why) => {
    const { sent, log } = await polledTwice(rows, 1);
    expect(sent).toBe(0);
    expect(JSON.stringify(log.errors)).toContain(JSON.stringify(why).slice(1, -1));
  });
});

describe('DatabaseReceiver when a row cannot be marked', () => {
  /** A table behind a pool: `held` ids are locked by others, `fails` says which ids the mark statement refuses, `broken` fails whole transactions at COMMIT. */
  function makeTable(rows: Array<Record<string, unknown>>): {
    readonly pool: ConnectionPool; rows: Array<Record<string, unknown>>; readonly held: Set<unknown>; readOnlyError: string | null; readonly fails: Set<unknown>; broken: boolean; onRead: () => void;
  } {
    const table = {
      rows,
      held: new Set<unknown>(),
      readOnlyError: null as string | null,
      fails: new Set<unknown>(),
      broken: false,
      onRead: (): void => undefined,
      pool: {
        create: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
        destroy: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
        query: vi.fn(),
        scanReadOnly: async (sql: string, fn: (batches: AsyncIterable<unknown>) => Promise<unknown>) => {
          if (table.readOnlyError !== null) return { ok: false, value: null, error: Object.assign(new Error('refused'), { code: table.readOnlyError }) };
          expect(sql).not.toContain('FOR UPDATE');
          const all = [...table.rows];
          return { ok: true, value: await fn((async function* () { yield all.slice(0, 1_000); yield all.slice(1_000); })()), error: null };
        },
        transaction: async (fn: (tx: Pick<TakingTx, 'first'> & { query: (sql: string, params: readonly unknown[]) => Promise<unknown> }) => Promise<unknown>) => {
          const marks: unknown[] = [];
          try {
            const value = await fn({
              first: async (_sql, limit) => {
                table.onRead();
                return table.rows.filter((row) => !table.held.has(row['id'])).slice(0, limit);
              },
              query: async (sql, params) => {
                if (!sql.startsWith('UPDATE')) return { rows: [], rowCount: 0 };
                if (table.fails.has(params[0])) throw new Error('constraint');
                marks.push(params[0]);
                return { rows: [], rowCount: 1 };
              },
            });
            if (table.broken) throw new Error('Connection lost');
            table.rows = table.rows.filter((row) => !marks.includes(row['id']));
            return { ok: true, value, error: null };
          } catch (error) {
            return { ok: false, value: null, error };
          }
        },
      } as unknown as ConnectionPool,
    };
    return table;
  }

  async function run(
    pool: ConnectionPool, updateMode: DatabaseReceiverConfig['updateMode'] = UPDATE_MODE.ON_SUCCESS, logger = makeMockLogger().logger, selectQuery = makeConfig().selectQuery,
  ): Promise<Array<Record<string, unknown>>> {
    const dispatched: Array<Record<string, unknown>> = [];
    receiver = new DatabaseReceiver(makeConfig({ selectQuery, updateMode, updateQuery: 'UPDATE t SET done = true WHERE id = ${id}' }), pool, logger);
    receiver.setDispatcher(makeDispatcher((raw) => {
      dispatched.push(JSON.parse(raw.content) as Record<string, unknown>);
      return { messageId: dispatched.length };
    }));
    await receiver.onStart();
    return dispatched;
  }

  const poll = async (): Promise<unknown> => vi.advanceTimersByTimeAsync(5_000);

  it.each([UPDATE_MODE.ON_SUCCESS, UPDATE_MODE.ALWAYS])('dispatches it once and marks it once it can (%s)', async (mode) => {
    const table = makeTable([{ id: 1 }, { id: 2 }]);
    table.fails.add(1);
    const dispatched = await run(table.pool, mode);

    await poll();
    await poll();
    await poll();
    expect(dispatched).toEqual([{ id: 1 }, { id: 2 }]);
    expect(table.rows).toEqual([{ id: 1 }]);

    table.fails.clear();
    await poll();
    expect(dispatched).toHaveLength(2);
    expect(table.rows).toEqual([]);
  });

  describe('and a later poll reads 1,000 others', () => {
    const OWN_LOCK = 'SELECT * FROM t WHERE NOT done FOR UPDATE';
    const others = Array.from({ length: 1_000 }, (_, i) => ({ id: i + 2 }));

    async function pushedOut(readOnlyError: string | null): Promise<{ readonly sent: number; readonly errors: readonly unknown[] }> {
      const table = makeTable([{ id: 1 }]);
      table.fails.add(1);
      const log = makeMockLogger();
      const dispatched = await run(table.pool, UPDATE_MODE.ON_SUCCESS, log.logger, OWN_LOCK);
      await poll();
      table.rows = [...others, { id: 1 }];
      table.readOnlyError = readOnlyError;
      await poll();
      table.readOnlyError = null;
      await poll();
      return { sent: dispatched.filter((row) => row['id'] === 1).length, errors: log.errors };
    }

    it('is looked for behind them, also without SKIP LOCKED, and is not dispatched again', async () => {
      expect((await pushedOut(null)).sent).toBe(1);
    });

    it('stays remembered when the source is stopped before the search has found it', async () => {
      const table = makeTable([{ id: 1 }]);
      table.fails.add(1);
      const dispatched = await run(table.pool, UPDATE_MODE.ON_SUCCESS, makeMockLogger().logger, OWN_LOCK);
      await poll();
      table.rows = [...others, { id: 1 }];
      let stopped: Promise<unknown> = Promise.resolve();
      const scan = table.pool.scanReadOnly.bind(table.pool);
      table.pool.scanReadOnly = (sql, fn) => scan(sql, async (batches) => fn((async function* () {
        for await (const batch of batches) {
          yield batch;
          stopped = receiver?.onStop() ?? stopped;
        }
      })()));
      await poll();
      await stopped;
      table.pool.scanReadOnly = scan;
      table.rows = [{ id: 1 }];
      await receiver?.onStart();
      await poll();
      expect(dispatched).toEqual([{ id: 1 }]);
    });

    it('stays remembered when the database refuses to look, which is said', async () => {
      const { sent, errors } = await pushedOut('25006');
      expect(sent).toBe(1);
      expect(JSON.stringify(errors)).toContain('Could not look for rows that were dispatched and not marked');
    });
  });

  it('dispatches it again when it changed, or when it was gone in between', async () => {
    const table = makeTable([{ id: 1, v: 'a' }]);
    table.fails.add(1);
    const dispatched = await run(table.pool);
    await poll();

    table.rows = [{ id: 1, v: 'b' }];
    await poll();
    table.rows = [];
    await poll();
    table.rows = [{ id: 1, v: 'b' }];
    await poll();

    expect(dispatched).toEqual([{ id: 1, v: 'a' }, { id: 1, v: 'b' }, { id: 1, v: 'b' }]);
  });

  it('does not dispatch it again after a poll that skipped it because another transaction held it', async () => {
    const table = makeTable([{ id: 1 }]);
    table.fails.add(1);
    const dispatched = await run(table.pool);
    await poll();
    table.held.add(1);
    await poll();
    table.held.clear();
    await poll();
    table.fails.clear();
    await poll();

    expect(dispatched).toEqual([{ id: 1 }]);
    expect(table.rows).toEqual([]);
  });

  it.each([
    ['counts it as gone when the query is one that writes (PostgreSQL)', '25006', 2],
    ['counts it as gone when the query is one that writes (MySQL)', 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION', 2],
    ['remembers it when it could not be looked for', 'ETIMEDOUT', 1],
  ])('%s', async (_what, code, times) => {
    const table = makeTable([{ id: 1 }]);
    table.fails.add(1);
    table.readOnlyError = code;
    const { logger, errors } = makeMockLogger();
    const dispatched = await run(table.pool, UPDATE_MODE.ON_SUCCESS, logger);
    await poll();
    table.held.add(1);
    await poll();
    table.held.clear();
    await poll();

    expect(dispatched).toHaveLength(times);
    expect(errors.filter((e) => e.msg.includes('Could not look for rows'))).toHaveLength(times === 1 ? 1 : 0);
  });

  it('dispatches a new row that reads the same as one that has gone', async () => {
    const table = makeTable([{ id: 1 }, { id: 1 }]);
    table.fails.add(1);
    const dispatched = await run(table.pool);
    await poll();
    table.rows = [{ id: 1 }];
    await poll();
    table.rows = [{ id: 1 }, { id: 1 }];
    await poll();

    expect(dispatched).toHaveLength(3);
  });

  it('dispatches another row that reads the same', async () => {
    const table = makeTable([{ id: 1 }]);
    table.fails.add(1);
    const dispatched = await run(table.pool);
    await poll();

    table.rows = [{ id: 1 }, { id: 1 }];
    await poll();
    await poll();

    expect(dispatched).toEqual([{ id: 1 }, { id: 1 }]);
  });

  it('marks and does not dispatch the rows of a poll whose transaction, and the one after it, failed', async () => {
    const table = makeTable([{ id: 1 }, { id: 2 }]);
    table.broken = true;
    const dispatched = await run(table.pool);
    await poll();
    await poll();
    expect(dispatched).toEqual([{ id: 1 }, { id: 2 }]);

    table.broken = false;
    // The wait after a second failure is two intervals.
    await poll();
    await poll();
    expect(dispatched).toHaveLength(2);
    expect(table.rows).toEqual([]);
  });

  it('marks the rows it sent when it is stopped while it polls again', async () => {
    const table = makeTable([{ id: 1 }, { id: 2 }]);
    table.broken = true;
    const dispatched = await run(table.pool);
    let reads = 0;
    table.onRead = () => {
      reads += 1;
      if (reads === 1) return;
      table.broken = false;
      table.rows = [...table.rows, { id: 3 }];
      void receiver?.onStop();
    };
    await poll();

    expect(dispatched).toEqual([{ id: 1 }, { id: 2 }]);
    expect(table.rows).toEqual([{ id: 3 }]);
  });

  it('dispatches a row the pipeline did not take at every poll', async () => {
    const table = makeTable([{ id: 1 }]);
    table.fails.add(1);
    let offers = 0;
    receiver = new DatabaseReceiver(makeConfig({ updateMode: UPDATE_MODE.ALWAYS, updateQuery: 'UPDATE t SET done = true WHERE id = ${id}' }), table.pool, makeMockLogger().logger);
    receiver.setDispatcher(async (raw) => { offers += 1; return makeFailDispatcher()(raw); });
    await receiver.onStart();
    await poll();
    await poll();
    expect(offers).toBe(2);
  });
});

describe('DatabaseReceiver on SQL Server, where the failed mark of a row can end the transaction of all', () => {
  const UPDATE = 'UPDATE t SET done = 1 WHERE id = @p1';
  const PROCEDURE = 'EXEC due';

  function makeTable(ids: readonly number[], bad: Set<unknown>): { readonly pool: ConnectionPool; left: readonly number[]; readonly statements: string[]; lost: boolean; note: string; settled: () => void } {
    const table = {
      left: ids,
      note: 'wrong',
      /** Called when a transaction ends, which is when a writer that waited for a row gets it. */
      settled: (): void => undefined,
      statements: [] as string[],
      lost: false,
      pool: {
        create: async () => ({ ok: true, value: undefined, error: null }),
        destroy: async () => ({ ok: true, value: undefined, error: null }),
        transaction: async (fn: (tx: object) => Promise<unknown>) => {
          const marks: unknown[] = [];
          let ended = false;
          const alive = (): void => { if (ended) throw Object.assign(new Error('SQL Server ended the transaction'), { code: 'ETRANSACTIONENDED' }); };
          try {
            const value = await fn({
              first: async (sql: string) => { table.statements.push(sql); return table.left.map((id) => ({ id, note: table.note })); },
              query: async (sql: string, params: readonly unknown[]) => {
                alive();
                table.statements.push(sql);
                if (sql === PROCEDURE) return { rows: table.left.map((id) => ({ id, note: table.note })), rowCount: table.left.length };
                if (sql !== UPDATE) return { rows: [], rowCount: 0 };
                if (bad.has(params[0])) {
                  ended = true;
                  throw new Error('Conversion failed');
                }
                marks.push(params[0]);
                return { rows: [], rowCount: 1 };
              },
            });
            alive();
            if (table.lost && marks.length > 0) throw new Error('Connection lost');
            table.left = table.left.filter((id) => !marks.includes(id));
            return { ok: true, value, error: null };
          } catch (error) {
            return { ok: false, value: null, error };
          } finally {
            table.settled();
          }
        },
      } as unknown as ConnectionPool,
    };
    return table;
  }

  async function run(pool: ConnectionPool, selectQuery = 'SELECT id FROM t'): Promise<{ readonly sent: unknown[]; readonly errors: ReturnType<typeof makeMockLogger>['errors'] }> {
    const sent: unknown[] = [];
    const { logger, errors } = makeMockLogger();
    receiver = new DatabaseReceiver(makeConfig({ vendor: 'sqlserver', selectQuery, updateMode: UPDATE_MODE.ON_SUCCESS, updateQuery: 'UPDATE t SET done = 1 WHERE id = ${id}' }), pool, logger);
    receiver.setDispatcher(makeDispatcher((raw) => {
      sent.push((JSON.parse(raw.content) as { id: number }).id);
      return { messageId: sent.length };
    }));
    await receiver.onStart();
    return { sent, errors };
  }

  it('sends each row once, and marks the others at once', async () => {
    const bad = new Set<unknown>([1]);
    const table = makeTable([1, 2, 3], bad);
    const { sent } = await run(table.pool);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toEqual([1, 2, 3]);
    expect(table.left).toEqual([1]);
    expect(table.statements[0]).toBe('SELECT id FROM t WITH (UPDLOCK, ROWLOCK)');
    expect(table.statements).toContain('SET NOCOUNT OFF; SAVE TRANSACTION ack_row');

    table.left = [1, 4];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(table.left).toEqual([1]);

    bad.clear();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(table.left).toEqual([]);
    expect(sent).toEqual([1, 2, 3, 4]);
  });

  it.each(['SELECT id FROM t', PROCEDURE])('marks the rest however many rows end their transaction, for %s', async (selectQuery) => {
    const wrong = Array.from({ length: 25 }, (_, i) => i + 1);
    const bad = new Set<unknown>(wrong);
    const table = makeTable([...wrong, 26, 27], bad);
    const { sent, errors } = await run(table.pool, selectQuery);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(table.left).toEqual(wrong);

    const failures = errors.length;
    table.left = [...wrong, 28];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(table.left).toEqual(wrong);
    expect(errors.slice(failures).map(({ msg }) => msg)).not.toContain('Database poll transaction failed');

    bad.clear();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(table.left).toEqual([]);
    expect(sent).toEqual([...wrong, 26, 27, 28]);
  });

  it('gives each of many such rows its turn', async () => {
    const wrong = Array.from({ length: 25 }, (_, i) => i + 1);
    const bad = new Set<unknown>(wrong);
    const table = makeTable(wrong, bad);
    await run(table.pool);
    await vi.advanceTimersByTimeAsync(300_000);
    bad.delete(25);
    bad.delete(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(table.left).toEqual(wrong.slice(1, 24));
  });

  it('offers a row that the pipeline refuses, and that ends the transaction, twice in a poll at most, and marks those after it', async () => {
    const table = makeTable([1, 2], new Set<unknown>([1]));
    const offered: number[] = [];
    receiver = new DatabaseReceiver(makeConfig({ vendor: 'sqlserver', selectQuery: 'SELECT id FROM t', updateMode: UPDATE_MODE.ALWAYS, updateQuery: 'UPDATE t SET done = 1 WHERE id = ${id}' }), table.pool, makeMockLogger().logger);
    receiver.setDispatcher(async (raw) => {
      const { id } = JSON.parse(raw.content) as { id: number };
      offered.push(id);
      return id === 1 ? makeFailDispatcher()(raw) : { ok: true, value: { messageId: id }, error: null };
    });
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(offered).toEqual([1, 1, 2]);
    expect(table.left).toEqual([1]);
  });

  it('sends a row again that was corrected before it could be marked', async () => {
    const bad = new Set<unknown>([1]);
    const table = makeTable([1], bad);
    const { sent } = await run(table.pool);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toEqual([1]);

    table.settled = () => { table.note = 'right'; bad.clear(); };
    await vi.advanceTimersByTimeAsync(5_000);
    expect(table.left).toEqual([1]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toEqual([1, 1]);
    expect(table.left).toEqual([]);
  });

  it('says so when the rows cannot be marked for another reason, and goes on at the next poll', async () => {
    const table = makeTable([1, 2], new Set());
    table.lost = true;
    const { sent, errors } = await run(table.pool);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(errors.map(({ msg }) => msg)).toEqual(['Database poll transaction failed', 'Database poll transaction failed']);

    table.lost = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(table.left).toEqual([]);
    expect(sent).toEqual([1, 2]);
  });
});

describe('DatabaseReceiver whose database is away', () => {
  const REFUSED = { ok: false, value: null, error: new Error('Connection refused') } as const;

  function started(answers: { readonly createFn: ReturnType<typeof vi.fn>; readonly pool: ConnectionPool }): Promise<Result<void>> {
    receiver = new DatabaseReceiver(makeConfig(), answers.pool, makeMockLogger().logger);
    receiver.setDispatcher(makeDispatcher());
    return receiver.onStart();
  }

  it('closes the pool of a connect that failed before it opens the next', async () => {
    const mock = makeMockPool();
    const calls: string[] = [];
    mock.createFn.mockImplementation(async () => { calls.push('create'); return REFUSED; });
    mock.destroyFn.mockImplementation(async () => { calls.push('destroy'); return { ok: true, value: undefined, error: null }; });

    expect((await started(mock)).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(calls).toEqual(['create', 'destroy', 'create', 'destroy']);
  });

  it.each([
    ['onStop', 'made', { ok: true, value: undefined, error: null }],
    ['onStop', 'refused', REFUSED],
    ['onHalt', 'made', { ok: true, value: undefined, error: null }],
    ['onHalt', 'refused', REFUSED],
  ] as const)('%s does not wait for a connect, and its pool is closed once the connection is %s', async (end, _what, answer) => {
    const mock = makeMockPool();
    let settle: (answer: unknown) => void = () => undefined;
    mock.createFn.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    await started(mock);

    expect((await receiver![end]()).ok).toBe(true);
    expect(mock.destroyFn).not.toHaveBeenCalled();

    settle(answer);
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.destroyFn).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mock.createFn).toHaveBeenCalledOnce();
    expect(mock.queryFn).not.toHaveBeenCalled();
  });

  it('opens one connection while the first is slow, however many polls come due', async () => {
    const mock = makeMockPool();
    let settle: (answer: unknown) => void = () => undefined;
    mock.createFn.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    await started(mock);

    await vi.advanceTimersByTimeAsync(12_000);
    expect(mock.createFn).toHaveBeenCalledOnce();

    settle({ ok: true, value: undefined, error: null });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mock.createFn).toHaveBeenCalledOnce();
    expect(mock.queryFn).toHaveBeenCalledOnce();
  });
});

describe('DatabaseReceiver stopped in mid-poll', () => {
  function makeBlockedSource(updateMode: DatabaseReceiverConfig['updateMode']): {
    readonly source: DatabaseReceiver; readonly destroyFn: ReturnType<typeof vi.fn>; readonly marked: () => unknown[]; readonly dispatched: string[]; readonly release: () => void;
  } {
    const { pool, queryFn, destroyFn } = makeMockPool();
    queryFn.mockResolvedValue({ ok: true, value: { rows: [{ id: 1 }, { id: 2 }], rowCount: 2 }, error: null });
    const dispatched: string[] = [];
    let release = (): void => {};
    const source = new DatabaseReceiver(makeConfig({ updateMode, updateQuery: 'UPDATE t SET done = true WHERE id = ${id}' }), pool, makeMockLogger().logger);
    source.setDispatcher(async (raw) => {
      dispatched.push(raw.content);
      await new Promise<void>((resolve) => { release = resolve; });
      return { ok: true, value: { messageId: 1 }, error: null };
    });
    const marked = (): unknown[] => queryFn.mock.calls.filter((call) => String(call[0]).startsWith('UPDATE')).map((call) => (call[1] as unknown[])[0]);
    return { source, destroyFn, marked, dispatched, release: () => { release(); } };
  }

  it.each([UPDATE_MODE.NEVER, UPDATE_MODE.ALWAYS, UPDATE_MODE.ON_SUCCESS])('a stop waits for the row in hand and takes no more (%s)', async (mode) => {
    const { source, destroyFn, marked, dispatched, release } = makeBlockedSource(mode);
    await source.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    const stopped = source.onStop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(destroyFn).not.toHaveBeenCalled();
    release();
    await stopped;

    expect(dispatched).toEqual(['{"id":1}']);
    expect(marked()).toEqual(mode === UPDATE_MODE.NEVER ? [] : [1]);
    expect(destroyFn).toHaveBeenCalledTimes(1);
  });

  it('a halt does not wait, and the cycle marks its row, marks no row it did not dispatch, and closes its pool', async () => {
    const { source, destroyFn, marked, dispatched, release } = makeBlockedSource(UPDATE_MODE.ALWAYS);
    await source.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    await source.onHalt();
    await source.onUndeploy();
    expect(destroyFn).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(0);

    expect(dispatched).toEqual(['{"id":1}']);
    expect(marked()).toEqual([1]);
    expect(destroyFn).toHaveBeenCalledTimes(1);
  });

  it('a start after a halt polls once the cycle in flight has ended', async () => {
    const { source, dispatched, release } = makeBlockedSource(UPDATE_MODE.ON_SUCCESS);
    await source.onStart();
    await vi.advanceTimersByTimeAsync(5_000);
    await source.onHalt();
    await source.onStart();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(dispatched).toHaveLength(1);

    release();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(dispatched).toHaveLength(2);
    const stopped = source.onStop();
    release();
    await stopped;
  });
});
