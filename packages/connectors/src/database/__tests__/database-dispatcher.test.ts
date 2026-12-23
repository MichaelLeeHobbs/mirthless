import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DatabaseDispatcher, type DatabaseDispatcherConfig } from '../database-dispatcher.js';
import type { DatabasePool, TxQuery } from '../connection-pool.js';
import { DATABASE_VENDOR } from '../database-vendor.js';
import type { ConnectorMessage } from '../../base.js';

function makeConfig(overrides?: Partial<DatabaseDispatcherConfig>): DatabaseDispatcherConfig {
  return {
    host: 'localhost',
    port: 5432,
    database: 'testdb',
    username: 'testuser',
    password: 'testpass',
    query: 'INSERT INTO messages (content, channel_id) VALUES (${content}, ${channelId})',
    useTransaction: false,
    returnGeneratedKeys: false,
    ...overrides,
  };
}

function makeMessage(overrides?: Partial<ConnectorMessage>): ConnectorMessage {
  return {
    channelId: '00000000-0000-0000-0000-000000000001',
    messageId: 42,
    metaDataId: 1,
    content: '{"name":"patient1","id":1}',
    dataType: 'JSON',
    ...overrides,
  };
}

function makeMockPool(): {
  pool: DatabasePool;
  createFn: ReturnType<typeof vi.fn>;
  queryFn: ReturnType<typeof vi.fn>;
  destroyFn: ReturnType<typeof vi.fn>;
  transactionFn: ReturnType<typeof vi.fn>;
  txQueryFn: ReturnType<typeof vi.fn>;
} {
  const createFn = vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null });
  const queryFn = vi.fn().mockResolvedValue({
    ok: true,
    value: { rows: [], rowCount: 1 },
    error: null,
  });
  const destroyFn = vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null });
  // Fails as a real pool does (an error Result) when the callback throws.
  const txQueryFn = vi.fn().mockResolvedValue({ rows: [{ id: 7 }], rowCount: 1 });
  const transactionFn = vi.fn().mockImplementation(async (fn: (tx: TxQuery) => Promise<unknown>) => {
    try {
      return { ok: true, value: await fn({ query: txQueryFn }), error: null };
    } catch (error) {
      return { ok: false, value: null, error };
    }
  });

  const pool: DatabasePool = {
    create: createFn,
    query: queryFn,
    destroy: destroyFn,
    transaction: transactionFn,
  } as unknown as DatabasePool;

  return { pool, createFn, queryFn, destroyFn, transactionFn, txQueryFn };
}

let dispatcher: DatabaseDispatcher | null = null;

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(async () => {
  if (dispatcher) {
    await dispatcher.onStop();
    await dispatcher.onUndeploy();
    dispatcher = null;
  }
});

describe('DatabaseDispatcher', () => {
  describe('onDeploy', () => {
    it('validates host is required', async () => {
      const { pool } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig({ host: '' }), pool);
      const result = await dispatcher.onDeploy();
      expect(result.ok).toBe(false);
    });

    it('validates database name is required', async () => {
      const { pool } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig({ database: '' }), pool);
      const result = await dispatcher.onDeploy();
      expect(result.ok).toBe(false);
    });

    it('validates query is required', async () => {
      const { pool } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig({ query: '' }), pool);
      const result = await dispatcher.onDeploy();
      expect(result.ok).toBe(false);
    });

    it('refuses a name between quotes for SQL Server, which would store the text @p1', async () => {
      const deploy = (query: string, vendor: DatabaseDispatcherConfig['vendor'] = DATABASE_VENDOR.SQLSERVER): ReturnType<DatabaseDispatcher['onDeploy']> => new DatabaseDispatcher(makeConfig({ query, vendor })).onDeploy();

      const refused = await deploy("INSERT INTO t (a) VALUES ('${content}')");
      expect(!refused.ok && refused.error.message).toContain('leave the quotes out');
      expect((await deploy('INSERT INTO t (a, b) VALUES (${content}, ${content})')).ok).toBe(true);
      expect((await deploy("INSERT INTO t (a) VALUES ('${content}')", DATABASE_VENDOR.MYSQL)).ok).toBe(true);
    });

    it('deploys with valid config', async () => {
      const { pool } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig(), pool);
      const result = await dispatcher.onDeploy();
      expect(result.ok).toBe(true);
    });
  });

  describe('onStart', () => {
    it('creates pool on start', async () => {
      const { pool, createFn } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig(), pool);
      const result = await dispatcher.onStart();

      expect(result.ok).toBe(true);
      expect(createFn).toHaveBeenCalledTimes(1);
    });

    it('opens the pool without a statement timeout and TLS off unless tls is true', async () => {
      const { pool, createFn } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig(), pool);

      await dispatcher.onStart();

      expect(createFn.mock.calls[0]![0]).toStrictEqual({
        host: 'localhost', port: 5432, database: 'testdb', user: 'testuser', password: 'testpass',
        maxConnections: 5, idleTimeoutMs: 30_000, connectionTimeoutMs: 10_000, tls: false,
      });
    });

    it('opens the pool with TLS when tls is true', async () => {
      const { pool, createFn } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig({ tls: true }), pool);

      await dispatcher.onStart();

      const config = createFn.mock.calls[0]![0] as Record<string, unknown>;
      expect(config['tls']).toBe(true);
      expect('statementTimeoutMs' in config).toBe(false);
    });

    it('fails if pool creation fails', async () => {
      const { pool, createFn } = makeMockPool();
      createFn.mockResolvedValue({
        ok: false,
        value: null,
        error: { name: 'Error', code: 'CONNECT_FAILED', message: 'Connection refused' },
      });

      dispatcher = new DatabaseDispatcher(makeConfig(), pool);
      const result = await dispatcher.onStart();

      expect(result.ok).toBe(false);
      dispatcher = null;
    });
  });

  describe('send (direct mode)', () => {
    it('errors when not started', async () => {
      const { pool } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig(), pool);

      const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

      expect(result.ok).toBe(false);
    });

    it('errors when signal is already aborted', async () => {
      const { pool } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig(), pool);
      await dispatcher.onStart();

      const controller = new AbortController();
      controller.abort();

      const result = await dispatcher.send(makeMessage(), controller.signal);

      expect(result.ok).toBe(false);
    });

    it('executes parameterized query', async () => {
      const { pool, queryFn, transactionFn } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig(), pool);
      await dispatcher.onStart();

      const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

      expect(result.ok).toBe(true);
      expect(queryFn).toHaveBeenCalledTimes(1);
      expect(transactionFn).not.toHaveBeenCalled();

      const [sql, params] = queryFn.mock.calls[0]!;
      expect(sql).toBe('INSERT INTO messages (content, channel_id) VALUES ($1, $2)');
      expect(params).toEqual(['{"name":"patient1","id":1}', '00000000-0000-0000-0000-000000000001']);
    });

    it('returns rowCount as content when returnGeneratedKeys is false', async () => {
      const { pool, queryFn } = makeMockPool();
      queryFn.mockResolvedValue({
        ok: true,
        value: { rows: [], rowCount: 1 },
        error: null,
      });

      dispatcher = new DatabaseDispatcher(makeConfig(), pool);
      await dispatcher.onStart();

      const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.status).toBe('SENT');
      expect(result.value.content).toBe('1');
    });

    it('returns rows as JSON when returnGeneratedKeys is true', async () => {
      const { pool, queryFn } = makeMockPool();
      queryFn.mockResolvedValue({
        ok: true,
        value: { rows: [{ id: 99 }], rowCount: 1 },
        error: null,
      });

      dispatcher = new DatabaseDispatcher(makeConfig({
        returnGeneratedKeys: true,
      }), pool);
      await dispatcher.onStart();

      const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.status).toBe('SENT');
      expect(JSON.parse(result.value.content)).toEqual([{ id: 99 }]);
    });

    it('returns error when query fails', async () => {
      const { pool, queryFn } = makeMockPool();
      queryFn.mockResolvedValue({
        ok: false,
        value: null,
        error: { name: 'Error', code: 'QUERY_FAILED', message: 'constraint violation' },
      });

      dispatcher = new DatabaseDispatcher(makeConfig(), pool);
      await dispatcher.onStart();

      const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

      expect(result.ok).toBe(false);
      expect(!result.ok && result.error.message).toContain('constraint violation');
    });

    it('parses JSON content for template substitution', async () => {
      const { pool, queryFn } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig({
        query: 'INSERT INTO patients (name, patient_id) VALUES (${name}, ${id})',
      }), pool);
      await dispatcher.onStart();

      const result = await dispatcher.send(
        makeMessage({ content: '{"name":"John","id":123}' }),
        AbortSignal.timeout(5_000),
      );

      expect(result.ok).toBe(true);
      const [sql, params] = queryFn.mock.calls[0]!;
      expect(sql).toBe('INSERT INTO patients (name, patient_id) VALUES ($1, $2)');
      expect(params).toEqual(['John', 123]);
    });

    it('uses raw content when message is not JSON', async () => {
      const { pool, queryFn } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig({
        query: 'INSERT INTO raw_messages (body) VALUES (${content})',
      }), pool);
      await dispatcher.onStart();

      const result = await dispatcher.send(
        makeMessage({ content: 'MSH|^~\\&|SENDER' }),
        AbortSignal.timeout(5_000),
      );

      expect(result.ok).toBe(true);
      const [_sql, params] = queryFn.mock.calls[0]!;
      expect(params).toEqual(['MSH|^~\\&|SENDER']);
    });

    it('binds parameters from the message variables, as parameters, not SQL', async () => {
      const { pool, queryFn } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig({
        query: 'INSERT INTO patients (mrn, family) VALUES (${mrn}, ${family})',
      }), pool);
      await dispatcher.onStart();

      const result = await dispatcher.send(
        makeMessage({ content: 'MSH|^~\\&|EHR', variables: { mrn: 'MRN1', family: "O'BRIEN); DROP TABLE patients;--" } }),
        AbortSignal.timeout(5_000),
      );

      expect(result.ok).toBe(true);
      const [sql, params] = queryFn.mock.calls[0]!;
      expect(sql).toBe('INSERT INTO patients (mrn, family) VALUES ($1, $2)');
      expect(params).toEqual(['MRN1', "O'BRIEN); DROP TABLE patients;--"]);
    });

    it.each([false, true])('refuses, for good, a message without a variable the query names, and runs nothing (#411), in a transaction: %s', async (useTransaction) => {
      const { pool, queryFn, txQueryFn } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig({ query: 'INSERT INTO t (a, b) VALUES (${mrn}, ${famly})', useTransaction }), pool);
      await dispatcher.onStart();

      const result = await dispatcher.send(makeMessage({ content: 'HL7', variables: { mrn: 'MRN1', family: 'DOE' } }), AbortSignal.timeout(5_000));

      expect(result.value).toMatchObject({ status: 'ERROR', final: true, errorMessage: expect.stringContaining('The message has no value for ${famly}, which the query names; nothing was sent') });
      expect(queryFn).not.toHaveBeenCalled();
      expect(txQueryFn).not.toHaveBeenCalled();
    });

    it('writes NULL for a variable, or a field of a JSON message, that is null', async () => {
      const { pool, queryFn } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig({ query: 'INSERT INTO t (a, b) VALUES (${middle}, ${suffix})' }), pool);
      await dispatcher.onStart();

      const result = await dispatcher.send(makeMessage({ content: '{"suffix":null}', variables: { middle: null } }), AbortSignal.timeout(5_000));

      expect(result.value?.status).toBe('SENT');
      expect(queryFn.mock.calls[0]).toEqual(['INSERT INTO t (a, b) VALUES ($1, $2)', [null, null]]);
    });

    it('lets a field of a JSON message win over a variable of the same name', async () => {
      const { pool, queryFn } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig({ query: 'INSERT INTO t (a) VALUES (${name})' }), pool);
      await dispatcher.onStart();

      await dispatcher.send(makeMessage({ content: '{"name":"from json"}', variables: { name: 'from map' } }), AbortSignal.timeout(5_000));

      expect(queryFn.mock.calls[0]![1]).toEqual(['from json']);
    });
  });

  // The driver writes U+FFFD in its place, without an error (#441).
  it.each([
    ['a variable', false, { content: 'HL7', variables: { name: 'a\ud83d' } }],
    ['a variable, in a transaction', true, { content: 'HL7', variables: { name: 'a\ud83d' } }],
    ['an item of an array, which the driver writes as text too', false, { content: 'HL7', variables: { name: ['b', ['a\ud83d']] } }],
    ['the message\'s own JSON', false, { content: '{"name":"a\\ud83d"}' }],
  ])('runs no statement with half of a surrogate pair from %s', async (_from, useTransaction, message) => {
    const { pool, queryFn, txQueryFn } = makeMockPool();
    dispatcher = new DatabaseDispatcher(makeConfig({ query: 'INSERT INTO t VALUES (${name})', useTransaction }), pool);
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(message), AbortSignal.timeout(5_000));

    expect(result.value).toMatchObject({ status: 'ERROR', final: true, errorMessage: expect.stringContaining('half of a character (U+D83D)') });
    expect(queryFn).not.toHaveBeenCalled();
    expect(txQueryFn).not.toHaveBeenCalled();
  });

  describe('send (transaction mode)', () => {
    it('runs the prepared query inside one pool transaction', async () => {
      const { pool, queryFn, transactionFn, txQueryFn } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig({ useTransaction: true, returnGeneratedKeys: true }), pool);
      await dispatcher.onStart();

      const result = await dispatcher.send(makeMessage({ content: 'hello' }), AbortSignal.timeout(5_000));

      expect(result.ok && result.value.content).toBe('[{"id":7}]');
      expect(transactionFn).toHaveBeenCalledTimes(1);
      expect(txQueryFn).toHaveBeenCalledWith(
        'INSERT INTO messages (content, channel_id) VALUES ($1, $2)',
        ['hello', '00000000-0000-0000-0000-000000000001'],
      );
      expect(queryFn).not.toHaveBeenCalled();
    });

    it('returns the row count when returnGeneratedKeys is false', async () => {
      const { pool, txQueryFn } = makeMockPool();
      txQueryFn.mockResolvedValue({ rows: [{ id: 7 }], rowCount: 3 });
      dispatcher = new DatabaseDispatcher(makeConfig({ useTransaction: true }), pool);
      await dispatcher.onStart();

      const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

      expect(result.ok && result.value).toStrictEqual({ status: 'SENT', content: '3' });
    });

    it('fails the send when the transaction fails', async () => {
      const { pool, txQueryFn } = makeMockPool();
      txQueryFn.mockRejectedValue(new Error('Constraint violation'));
      dispatcher = new DatabaseDispatcher(makeConfig({ useTransaction: true }), pool);
      await dispatcher.onStart();

      const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

      expect(result.ok).toBe(false);
      expect(!result.ok && result.error.message).toContain('Constraint violation');
    });

    it('lets a failed query throw inside the transaction so the pool rolls it back', async () => {
      const { pool, transactionFn, txQueryFn } = makeMockPool();
      txQueryFn.mockRejectedValue(new Error('Constraint violation'));
      dispatcher = new DatabaseDispatcher(makeConfig({ useTransaction: true }), pool);
      await dispatcher.onStart();

      await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

      const callback = transactionFn.mock.calls[0]![0] as (tx: TxQuery) => Promise<unknown>;
      await expect(callback({ query: txQueryFn } as unknown as TxQuery)).rejects.toThrow('Constraint violation');
    });
  });

  describe('a statement that the server refuses (#768)', () => {
    async function failingWith(vendor: DatabaseDispatcherConfig['vendor'], props: Record<string, unknown>, useTransaction = false): Promise<Awaited<ReturnType<DatabaseDispatcher['send']>>> {
      const { pool, queryFn, txQueryFn } = makeMockPool();
      const error = Object.assign(new Error('refused'), props);
      queryFn.mockResolvedValue({ ok: false, value: null, error });
      txQueryFn.mockRejectedValue(error);
      dispatcher = new DatabaseDispatcher(makeConfig({ useTransaction, ...(vendor ? { vendor } : {}) }), pool);
      await dispatcher.onStart();
      return dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));
    }

    it.each([
      ['a duplicate key', DATABASE_VENDOR.POSTGRESQL, { code: '23505' }],
      ['a value that does not fit', DATABASE_VENDOR.POSTGRESQL, { code: '22001' }],
      ['a missing table', DATABASE_VENDOR.POSTGRESQL, { code: '42P01' }],
      ['an exception of a trigger', DATABASE_VENDOR.POSTGRESQL, { code: 'P0001' }],
      ['a duplicate key', DATABASE_VENDOR.MYSQL, { code: 'ER_DUP_ENTRY', errno: 1062, sqlState: '23000' }],
      ['a missing table', DATABASE_VENDOR.MYSQL, { code: 'ER_NO_SUCH_TABLE', errno: 1146, sqlState: '42S02' }],
      ['a syntax error', DATABASE_VENDOR.MYSQL, { code: 'ER_PARSE_ERROR', errno: 1064, sqlState: '42000' }],
      ['a column without a value', DATABASE_VENDOR.MYSQL, { code: 'ER_NO_DEFAULT_FOR_FIELD', errno: 1364, sqlState: 'HY000' }],
      ['a broken check', DATABASE_VENDOR.MYSQL, { code: 'ER_CHECK_CONSTRAINT_VIOLATED', errno: 3819, sqlState: 'HY000' }],
      ['a value that is not in the list', DATABASE_VENDOR.MYSQL, { code: 'WARN_DATA_TRUNCATED', errno: 1265, sqlState: '01000' }],
      ['a signal of a trigger', DATABASE_VENDOR.MYSQL, { code: 'ER_SIGNAL_EXCEPTION', errno: 1644, sqlState: '45000' }],
      ['a duplicate key', DATABASE_VENDOR.SQLSERVER, { code: '2627', number: 2627 }],
      ['a value that does not fit', DATABASE_VENDOR.SQLSERVER, { code: '2628', number: 2628 }],
      ['a missing table', DATABASE_VENDOR.SQLSERVER, { code: '208', number: 208 }],
      ['an error that a trigger throws', DATABASE_VENDOR.SQLSERVER, { code: '51000', number: 51_000 }],
    ])('CPI-DST-22: gives %s (%s) as the answer of the database', async (_what, vendor, props) => {
      const answered = { status: 'ERROR', content: '', errorMessage: 'refused', answered: true };
      for (const useTransaction of [false, true]) {
        const result = await failingWith(vendor, props, useTransaction);
        expect(result.ok && result.value).toEqual(answered);
      }
    });

    it.each([
      ['a failed login', DATABASE_VENDOR.POSTGRESQL, { code: '28P01' }],
      ['a missing database', DATABASE_VENDOR.POSTGRESQL, { code: '3D000' }],
      ['a permission, which a login can lack too', DATABASE_VENDOR.POSTGRESQL, { code: '42501' }],
      ['too many connections', DATABASE_VENDOR.POSTGRESQL, { code: '53300' }],
      ['a server that shuts down', DATABASE_VENDOR.POSTGRESQL, { code: '57P01' }],
      ['a deadlock', DATABASE_VENDOR.POSTGRESQL, { code: '40P01' }],
      ['a refused connection', DATABASE_VENDOR.POSTGRESQL, { code: 'ECONNREFUSED' }],
      ['a broken pipe, whose code has five characters', DATABASE_VENDOR.POSTGRESQL, { code: 'EPIPE' }],
      ['an error without a code', DATABASE_VENDOR.POSTGRESQL, {}],
      ['a failed login', DATABASE_VENDOR.MYSQL, { code: 'ER_ACCESS_DENIED_ERROR', errno: 1045, sqlState: '28000' }],
      ['a missing database', DATABASE_VENDOR.MYSQL, { code: 'ER_BAD_DB_ERROR', errno: 1049, sqlState: '42000' }],
      ['too many connections of the user', DATABASE_VENDOR.MYSQL, { code: 'ER_TOO_MANY_USER_CONNECTIONS', errno: 1203, sqlState: '42000' }],
      ['a deadlock', DATABASE_VENDOR.MYSQL, { code: 'ER_LOCK_DEADLOCK', errno: 1213, sqlState: '40001' }],
      ['a lost connection', DATABASE_VENDOR.MYSQL, { code: 'PROTOCOL_CONNECTION_LOST' }],
      ['a missing right', DATABASE_VENDOR.SQLSERVER, { code: '229', number: 229 }],
      ['a deadlock', DATABASE_VENDOR.SQLSERVER, { code: '1205', number: 1205 }],
      ['a failed login', DATABASE_VENDOR.SQLSERVER, { code: 'ELOGIN' }],
    ])('CPI-DST-22: does not take %s (%s) for an answer to the message', async (_what, vendor, props) => {
      expect((await failingWith(vendor, props)).ok).toBe(false);
    });
  });

  describe('send (MySQL)', () => {
    it('writes ? placeholders, passing a value once per use', async () => {
      const { pool, queryFn } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig({
        vendor: DATABASE_VENDOR.MYSQL,
        query: 'INSERT INTO t (a, b, c) VALUES (${content}, ${channelId}, ${content})',
      }), pool);
      await dispatcher.onStart();

      await dispatcher.send(makeMessage({ content: 'x' }), AbortSignal.timeout(5_000));

      expect(queryFn).toHaveBeenCalledWith('INSERT INTO t (a, b, c) VALUES (?, ?, ?)', ['x', '00000000-0000-0000-0000-000000000001', 'x']);
    });
  });

  describe('lifecycle', () => {
    it('stops and destroys pool', async () => {
      const { pool, destroyFn } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig(), pool);
      await dispatcher.onStart();

      const stopResult = await dispatcher.onStop();
      expect(stopResult.ok).toBe(true);
      expect(destroyFn).toHaveBeenCalledTimes(1);

      dispatcher = null;
    });

    it('halt destroys pool', async () => {
      const { pool, destroyFn } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig(), pool);
      await dispatcher.onStart();

      const haltResult = await dispatcher.onHalt();
      expect(haltResult.ok).toBe(true);
      expect(destroyFn).toHaveBeenCalledTimes(1);

      dispatcher = null;
    });

    it('undeploy marks as not started', async () => {
      const { pool } = makeMockPool();
      dispatcher = new DatabaseDispatcher(makeConfig(), pool);
      await dispatcher.onStart();

      const undeployResult = await dispatcher.onUndeploy();
      expect(undeployResult.ok).toBe(true);

      const sendResult = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));
      expect(sendResult.ok).toBe(false);

      dispatcher = null;
    });
  });
});
