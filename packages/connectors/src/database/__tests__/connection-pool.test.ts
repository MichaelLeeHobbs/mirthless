import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import pg from 'pg';
import { ConnectionPool, type PoolConfig } from '../connection-pool.js';

const mockQuery = vi.fn();
const mockConnect = vi.fn();
const mockEnd = vi.fn();
const mockRelease = vi.fn();
const mockClientQuery = vi.fn();

vi.mock('pg', () => {
  const MockPool = vi.fn().mockImplementation(function () {
    return {
      query: mockQuery,
      connect: mockConnect,
      end: mockEnd,
      on: vi.fn(),
    };
  });

  return { default: { Pool: MockPool }, Pool: MockPool };
});

function makePoolConfig(overrides?: Partial<PoolConfig>): PoolConfig {
  return {
    host: 'localhost',
    port: 5432,
    database: 'testdb',
    user: 'testuser',
    password: 'testpass',
    maxConnections: 5,
    idleTimeoutMs: 30_000,
    connectionTimeoutMs: 10_000,
    ...overrides,
  };
}

let pool: ConnectionPool | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  mockConnect.mockResolvedValue({ release: mockRelease, query: mockClientQuery });
  mockClientQuery.mockResolvedValue({ rows: [], rowCount: 0 });
  mockEnd.mockResolvedValue(undefined);
});

afterEach(async () => {
  if (pool) {
    await pool.destroy();
    pool = null;
  }
});

describe('ConnectionPool', () => {
  describe('create', () => {
    it('creates pool and verifies connectivity', async () => {
      pool = new ConnectionPool();
      const result = await pool.create(makePoolConfig());

      expect(result.ok).toBe(true);
      expect(mockConnect).toHaveBeenCalledTimes(1);
      expect(mockRelease).toHaveBeenCalledTimes(1);
    });

    it('returns error when connectivity check fails', async () => {
      mockConnect.mockRejectedValue(new Error('Connection refused'));

      pool = new ConnectionPool();
      const result = await pool.create(makePoolConfig());

      expect(result.ok).toBe(false);
    });

    it('applies a default 30s statement_timeout when none is configured', async () => {
      pool = new ConnectionPool();
      await pool.create(makePoolConfig());

      const opts = vi.mocked(pg.Pool).mock.calls[0]![0] as Record<string, unknown>;
      expect(opts['statement_timeout']).toBe(30_000);
      expect(opts['query_timeout']).toBe(35_000);
    });

    it('honors a configured statement_timeout', async () => {
      pool = new ConnectionPool();
      await pool.create(makePoolConfig({ statementTimeoutMs: 5_000 }));

      const opts = vi.mocked(pg.Pool).mock.calls[0]![0] as Record<string, unknown>;
      expect(opts['statement_timeout']).toBe(5_000);
      expect(opts['query_timeout']).toBe(10_000);
    });
  });

  describe('transaction', () => {
    it('BEGINs, runs the callback, and COMMITs on success', async () => {
      pool = new ConnectionPool();
      await pool.create(makePoolConfig());
      mockRelease.mockClear(); // ignore the create() connectivity-ping release

      const result = await pool.transaction(async (tx) => {
        await tx.query('UPDATE t SET x = 1', []);
        return 'done';
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value).toBe('done');
      const sqls = mockClientQuery.mock.calls.map((c) => c[0]);
      expect(sqls[0]).toBe('BEGIN');
      expect(sqls).toContain('COMMIT');
      expect(mockRelease).toHaveBeenCalledTimes(1);
    });

    it('ROLLBACKs and returns an error when the callback throws', async () => {
      pool = new ConnectionPool();
      await pool.create(makePoolConfig());
      mockRelease.mockClear(); // ignore the create() connectivity-ping release

      const result = await pool.transaction(async () => {
        throw new Error('boom');
      });

      expect(result.ok).toBe(false);
      const sqls = mockClientQuery.mock.calls.map((c) => c[0]);
      expect(sqls).toContain('ROLLBACK');
      expect(sqls).not.toContain('COMMIT');
      expect(mockRelease).toHaveBeenCalledTimes(1);
    });

    it('closes the connection when the rollback fails, reporting the first error', async () => {
      pool = new ConnectionPool();
      await pool.create(makePoolConfig());
      mockRelease.mockClear();
      mockClientQuery.mockImplementation(async (text: unknown) => {
        if (text === 'ROLLBACK') throw new Error('Query read timeout');
        return { rows: [], rowCount: 0 };
      });

      const result = await pool.transaction(async () => {
        throw new Error('boom');
      });

      expect(!result.ok && result.error.message).toContain('boom');
      expect(mockRelease.mock.calls).toEqual([[true]]);
    });

    it('returns an error when the pool is not initialized', async () => {
      pool = new ConnectionPool();
      const result = await pool.transaction(async () => 1);
      expect(result.ok).toBe(false);
      pool = null;
    });
  });

  describe('reading through a cursor', () => {
    const texts = (): unknown[] => mockClientQuery.mock.calls.map(([sent]) => (typeof sent === 'string' ? sent : (sent as { text: string }).text));

    it('takes the first rows of a query and closes the cursor before the transaction goes on', async () => {
      pool = new ConnectionPool();
      await pool.create(makePoolConfig());
      mockClientQuery.mockImplementation(async (sent: string | { text: string }) => (typeof sent !== 'string' && sent.text.startsWith('FETCH') ? { rows: [{ id: 1 }], rowCount: 1 } : { rows: [], rowCount: 0 }));

      const result = await pool.transaction((tx) => tx.first('SELECT id FROM t', 7));

      expect(result.ok && result.value).toEqual([{ id: 1 }]);
      expect(texts()).toEqual(['BEGIN', 'DECLARE galvanigraph_rows NO SCROLL CURSOR FOR SELECT id FROM t', 'FETCH 7 FROM galvanigraph_rows', 'CLOSE galvanigraph_rows', 'COMMIT']);
    });

    it('takes them in a transaction that cannot write', async () => {
      pool = new ConnectionPool();
      await pool.create(makePoolConfig());
      expect((await pool.firstReadOnly('SELECT id FROM t', 7)).ok).toBe(true);
      expect(texts()).toEqual(['BEGIN READ ONLY', 'DECLARE galvanigraph_rows NO SCROLL CURSOR FOR SELECT id FROM t', 'FETCH 7 FROM galvanigraph_rows', 'CLOSE galvanigraph_rows', 'COMMIT']);
    });

    it('scans in parts, in a transaction that cannot write, and reads no further than it is asked to', async () => {
      pool = new ConnectionPool();
      await pool.create(makePoolConfig());
      mockClientQuery.mockResolvedValue({ rows: Array.from({ length: 1_000 }, () => ({})), rowCount: 1_000 });

      const result = await pool.scanReadOnly('SELECT id FROM t', async (batches) => {
        for await (const rows of batches) return rows.length;
        return 0;
      });

      expect(result.ok && result.value).toBe(1_000);
      expect(texts()).toEqual(['BEGIN READ ONLY', 'DECLARE galvanigraph_rows NO SCROLL CURSOR FOR SELECT id FROM t', 'FETCH 1000 FROM galvanigraph_rows', 'COMMIT']);
    });
  });

  describe('queryReadOnly', () => {
    it('runs one statement in a READ ONLY transaction using the extended protocol', async () => {
      pool = new ConnectionPool();
      await pool.create(makePoolConfig());
      mockRelease.mockClear();

      const result = await pool.queryReadOnly('SELECT $1::int', [1]);

      expect(result.ok).toBe(true);
      const calls = mockClientQuery.mock.calls.map((c) => c[0]);
      expect(calls[0]).toBe('BEGIN READ ONLY');
      // Extended protocol accepts a single statement, so `COMMIT; DELETE ...` cannot escape.
      expect(calls[1]).toEqual({ text: 'SELECT $1::int', values: [1], queryMode: 'extended' });
      expect(calls).toContain('COMMIT');
      expect(mockRelease).toHaveBeenCalledTimes(1);
    });

    it('does not force the extended protocol on ordinary transactions', async () => {
      pool = new ConnectionPool();
      await pool.create(makePoolConfig());

      await pool.transaction(async (tx) => tx.query('UPDATE t SET x = 1', []));

      const calls = mockClientQuery.mock.calls.map((c) => c[0]);
      expect(calls).toContainEqual({ text: 'UPDATE t SET x = 1', values: [] });
    });

    it('returns an error when the pool is not initialized', async () => {
      pool = new ConnectionPool();
      const result = await pool.queryReadOnly('SELECT 1', []);
      expect(result.ok).toBe(false);
    });
  });

  describe('query', () => {
    it('executes query and returns rows', async () => {
      mockQuery.mockResolvedValue({
        rows: [{ id: 1, name: 'test' }],
        rowCount: 1,
      });

      pool = new ConnectionPool();
      await pool.create(makePoolConfig());

      const result = await pool.query('SELECT * FROM t WHERE id = $1', [1]);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.rows).toEqual([{ id: 1, name: 'test' }]);
      expect(result.value.rowCount).toBe(1);
    });

    it('passes params to pg query', async () => {
      mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });

      pool = new ConnectionPool();
      await pool.create(makePoolConfig());

      await pool.query('SELECT * FROM t WHERE a = $1 AND b = $2', ['val1', 42]);

      expect(mockQuery).toHaveBeenCalledWith(
        'SELECT * FROM t WHERE a = $1 AND b = $2',
        ['val1', 42],
      );
    });

    it('returns error when pool not initialized', async () => {
      pool = new ConnectionPool();

      const result = await pool.query('SELECT 1', []);

      expect(result.ok).toBe(false);
    });

    it('returns error when query fails', async () => {
      mockQuery.mockRejectedValue(new Error('Syntax error'));

      pool = new ConnectionPool();
      await pool.create(makePoolConfig());

      const result = await pool.query('INVALID SQL', []);

      expect(result.ok).toBe(false);
    });

    it('handles null rowCount', async () => {
      mockQuery.mockResolvedValue({
        rows: [{ id: 1 }],
        rowCount: null,
      });

      pool = new ConnectionPool();
      await pool.create(makePoolConfig());

      const result = await pool.query('SELECT 1', []);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.rowCount).toBe(0);
    });
  });

  describe('acquireClient', () => {
    it('acquires a client from the pool', async () => {
      const mockClient = { release: mockRelease, query: mockQuery };
      mockConnect.mockResolvedValue(mockClient);

      pool = new ConnectionPool();
      await pool.create(makePoolConfig());

      const result = await pool.acquireClient();

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value).toBe(mockClient);
    });

    it('returns error when pool not initialized', async () => {
      pool = new ConnectionPool();

      const result = await pool.acquireClient();

      expect(result.ok).toBe(false);
    });
  });

  describe('destroy', () => {
    it('drains and closes the pool', async () => {
      pool = new ConnectionPool();
      await pool.create(makePoolConfig());

      const result = await pool.destroy();

      expect(result.ok).toBe(true);
      expect(mockEnd).toHaveBeenCalledTimes(1);
      pool = null; // Already destroyed
    });

    it('succeeds when pool not initialized', async () => {
      pool = new ConnectionPool();

      const result = await pool.destroy();

      expect(result.ok).toBe(true);
      pool = null;
    });

    it('returns error when end fails', async () => {
      mockEnd.mockRejectedValue(new Error('End failed'));

      pool = new ConnectionPool();
      await pool.create(makePoolConfig());

      const result = await pool.destroy();

      expect(result.ok).toBe(false);
      pool = null;
    });
  });

  describe('TLS', () => {
    const base = { host: 'db', port: 5432, database: 'd', user: 'u', password: 'p', maxConnections: 1, idleTimeoutMs: 1, connectionTimeoutMs: 1 };

    it('connects without TLS unless asked', async () => {
      const pg = (await import('pg')).default;
      await new ConnectionPool().create(base);
      expect((pg.Pool as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0]).toMatchObject({ ssl: false });
    });

    it('uses TLS and verifies the server certificate when tls is on', async () => {
      const pg = (await import('pg')).default;
      await new ConnectionPool().create({ ...base, tls: true });
      expect((pg.Pool as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0]).toMatchObject({ ssl: { rejectUnauthorized: true } });
    });
  });
});
