// database-mysql.itest.ts runs the same against a real MySQL and MariaDB.

import { generateKeyPairSync } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { UNIT_WAIT } from '../../../../test-limits.js';
import type { PoolConfig } from '../connection-pool.js';

const OK = [{ affectedRows: 0, insertId: 0 }, undefined];
const INTERRUPTED = Object.assign(new Error('Query execution was interrupted'), { errno: 1317, code: 'ER_QUERY_INTERRUPTED' });
const LOST = Object.assign(new Error('Connection lost'), { fatal: true });

/** The bits of the server's status after a statement. */
const IN_TRANSACTION = 1;
const AUTOCOMMIT = 2;
const settings = (): string[] => statements().filter((sql) => /^(?:USE|SET NAMES|SET SESSION)\b/.test(sql));

/** Answers as a server of this name does; everything else is OK. */
function answer(server: string): (sql: string) => Promise<unknown> {
  return async (sql) => (sql.includes('CONNECTION_ID()') ? [[{ name: server, id: 77 }], []] : OK);
}

function makeConnection(): {
  threadId: number; connection: { serverStatus: number }; execute: ReturnType<typeof vi.fn>; query: ReturnType<typeof vi.fn>;
  reset: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>;
} {
  return {
    threadId: 77, connection: { serverStatus: AUTOCOMMIT }, execute: vi.fn(), query: vi.fn(answer('db1')),
    reset: vi.fn(async () => undefined), release: vi.fn(), destroy: vi.fn(), end: vi.fn(async () => undefined),
  };
}

let connection = makeConnection();
const pool = { getConnection: vi.fn(), end: vi.fn() };
const createPool = vi.fn((_options: object) => pool);
function deferred(): { readonly promise: Promise<unknown>; readonly resolve: (value: unknown) => void; readonly reject: (err: Error) => void } {
  let resolve: (value: unknown) => void = () => {};
  let reject: (err: Error) => void = () => {};
  const promise = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** The connection that stops a statement on another. */
let stopper = makeConnection();
const createConnection = vi.fn(async (_options: object) => stopper);

vi.mock('mysql2/promise', () => ({ default: { createPool, createConnection } }));

const { MysqlPool } = await import('../mysql-pool.js');

const CONFIG = {
  host: 'db', port: 3306, database: 'partner', user: 'u', password: 'p',
  maxConnections: 5, idleTimeoutMs: 30_000, connectionTimeoutMs: 10_000,
};

beforeEach(() => {
  vi.clearAllMocks();
  connection = makeConnection();
  stopper = makeConnection();
  pool.getConnection.mockImplementation(async () => connection);
});

async function created(config: Partial<PoolConfig> = {}): Promise<InstanceType<typeof MysqlPool>> {
  const p = new MysqlPool();
  const result = await p.create({ ...CONFIG, ...config });
  expect(result.ok).toBe(true);
  return p;
}

function statements(): string[] {
  return connection.query.mock.calls.map((call) => String(call[0]));
}

describe('MysqlPool', () => {
  it('creates a pool that keeps values exact, and uses TLS only when asked', async () => {
    await created();
    expect(createPool).toHaveBeenCalledWith(expect.objectContaining({
      host: 'db', port: 3306, database: 'partner', connectionLimit: 5,
      supportBigNumbers: true, bigNumberStrings: true, dateStrings: true, gracefulEnd: true,
    }));
    expect(createPool.mock.calls[0]![0]).not.toHaveProperty('ssl');
    expect(createPool.mock.calls[0]![0]).toHaveProperty('authPlugins', { client_ed25519: expect.any(Function) as unknown });
    expect(connection.release).toHaveBeenCalledTimes(1);

    await new MysqlPool().create({ ...CONFIG, tls: true });
    expect(createPool.mock.calls[1]![0]).toMatchObject({ ssl: { rejectUnauthorized: true, verifyIdentity: true } });
  });

  describe('without TLS, on a server that asks for a full login', () => {
    const pem = (type: 'rsa' | 'ec'): string => {
      const { publicKey } = type === 'rsa' ? generateKeyPairSync('rsa', { modulusLength: 2048 }) : generateKeyPairSync('ec', { namedCurve: 'P-256' });
      return publicKey.export({ type: 'spki', format: 'pem' }).toString();
    };

    it('gives the driver the server key someone set', async () => {
      const key = pem('rsa');
      const result = await new MysqlPool().create({ ...CONFIG, serverPublicKey: `\n${key}\n` });

      expect(result.ok).toBe(true);
      expect(createPool.mock.calls[0]![0]).toMatchObject({ serverPublicKey: key.trim() });
    });

    it.each(['', '  \n'])('gives the driver no key, and no leave to ask the server for it, when none is set (%j)', async (serverPublicKey) => {
      await new MysqlPool().create({ ...CONFIG, serverPublicKey });

      expect(createPool.mock.calls[0]![0]).not.toHaveProperty('serverPublicKey');
      expect(createPool.mock.calls[0]![0]).not.toHaveProperty('allowPublicKeyRetrieval');
    });

    it.each([
      ['text that is no key', 'junk'],
      ['a key of another kind', pem('ec')],
      ['a private key', generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()],
    ])('fails create at once on %s, naming the setting', async (_what, serverPublicKey) => {
      const result = await new MysqlPool().create({ ...CONFIG, serverPublicKey });

      expect(!result.ok && result.error.message).toContain('serverPublicKey');
      expect(createPool).not.toHaveBeenCalled();
    });

    it('says what to set when the login needs the key and there is none', async () => {
      const refused = Object.assign(new Error('Server requested authentication using caching_sha2_password, set `allowPublicKeyRetrieval`'), { code: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED', fatal: true });
      const p = await created();
      pool.getConnection.mockRejectedValue(refused);

      const result = await p.query('SELECT 1', []);

      const error = result.ok ? undefined : result.error;
      expect(error?.message).toContain('turn on tls');
      expect(error?.message).toContain('username or password is wrong');
      expect(error?.message).toContain('serverPublicKey');
      expect(error?.message).not.toContain('allowPublicKeyRetrieval');
    });
  });

  it('sets server-side limits below the client timeout, once per connection', async () => {
    const p = await created();
    connection.execute.mockResolvedValue([[], []]);
    await p.query('SELECT 1 WHERE ? = 1', [1]);
    await p.query('SELECT 1 WHERE ? = 1', [1]);

    expect(settings()).toEqual([
      'USE `partner`',
      'SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci, SESSION autocommit = 1, SESSION innodb_lock_wait_timeout = 25, SESSION lock_wait_timeout = 25',
      'SET SESSION max_execution_time = 25000',
    ]);
  });

  it('gives the server the whole of a limit that is set', async () => {
    await created({ statementTimeoutMs: 1_500 });

    expect(settings()).toEqual([
      'USE `partner`',
      'SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci, SESSION autocommit = 1, SESSION innodb_lock_wait_timeout = 2, SESSION lock_wait_timeout = 2',
      'SET SESSION max_execution_time = 1500',
    ]);
  });

  it('sets max_statement_time, in seconds, on a server that does not know max_execution_time', async () => {
    connection.query.mockImplementation(async (sql: string) => {
      if (sql.includes('max_execution_time')) throw Object.assign(new Error("Unknown system variable 'max_execution_time'"), { errno: 1193 });
      return answer('mariadb')(sql);
    });
    await created();
    expect(statements()).toContain('SET SESSION max_statement_time = 25');
    expect(connection.destroy).not.toHaveBeenCalled();
  });

  it('fails create, closing the connection, when the limits cannot be set', async () => {
    connection.query.mockRejectedValue(Object.assign(new Error('access denied'), { errno: 1227 }));
    const result = await new MysqlPool().create(CONFIG);
    expect(!result.ok && result.error.message).toContain('access denied');
    expect(connection.destroy).toHaveBeenCalledTimes(1);
  });

  it('fails create when the database cannot be reached', async () => {
    pool.getConnection.mockRejectedValue(new Error('ECONNREFUSED'));
    const result = await new MysqlPool().create(CONFIG);
    expect(!result.ok && result.error.message).toContain('ECONNREFUSED');
  });

  it('returns selected rows, sending undefined parameters as NULL', async () => {
    const p = await created();
    connection.execute.mockResolvedValue([[{ a: '1' }, { a: '2' }], []]);

    const result = await p.query('SELECT a FROM t WHERE b = ? AND c = ?', ['x', undefined]);

    expect(result.ok && result.value).toEqual({ rows: [{ a: '1' }, { a: '2' }], rowCount: 2 });
    expect(connection.execute).toHaveBeenCalledWith('SELECT a FROM t WHERE b = ? AND c = ?', ['x', null]);
  });

  it('returns a write as its affected rows and generated id', async () => {
    const p = await created();
    connection.execute.mockResolvedValue([{ affectedRows: 1, insertId: 42 }, undefined]);
    expect(await p.query('INSERT INTO t VALUES (?)', [1])).toMatchObject({ ok: true, value: { rows: [{ insertId: 42 }], rowCount: 1 } });

    connection.execute.mockResolvedValue([{ affectedRows: 3, insertId: 0 }, undefined]);
    expect(await p.query('UPDATE t SET a = ?', [1])).toMatchObject({ ok: true, value: { rows: [], rowCount: 3 } });
  });

  it.each([
    ['its rows', [[{ id: 1 }, { id: 2 }], OK[0]], [{ id: 1 }, { id: 2 }], 2],
    ['no rows of an empty result', [[], OK[0]], [], 0],
    ['the first of two results', [[{ id: 1 }], [{ other: 2 }], OK[0]], [{ id: 1 }], 1],
  ])('gives of a stored procedure %s (#789)', async (_what, answered, rows, rowCount) => {
    const p = await created();
    connection.query.mockResolvedValue([answered, []]);
    expect(await p.query('CALL orders_to_send()', [])).toMatchObject({ ok: true, value: { rows, rowCount } });
  });

  it('sends a statement without parameters as written', async () => {
    const p = await created();
    await p.query('SAVEPOINT ack_row', []);
    expect(statements()).toContain('SAVEPOINT ack_row');
    expect(connection.execute).not.toHaveBeenCalled();
  });

  it('returns a connection after a SQL error, and closes one that was lost', async () => {
    const p = await created();
    connection.release.mockClear();
    connection.execute.mockRejectedValueOnce(Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' }));
    expect((await p.query('INSERT INTO t VALUES (?)', [1])).ok).toBe(false);
    expect(connection.release).toHaveBeenCalledTimes(1);
    expect(connection.destroy).not.toHaveBeenCalled();

    connection.execute.mockRejectedValueOnce(LOST);
    expect((await p.query('INSERT INTO t VALUES (?)', [1])).ok).toBe(false);
    expect(connection.destroy).toHaveBeenCalledTimes(1);
  });

  it('commits a transaction whose callback resolves', async () => {
    const p = await created();
    connection.execute.mockResolvedValue([[{ id: 1 }], []]);

    const result = await p.transaction(async (tx) => (await tx.query('SELECT id FROM t WHERE a = ? FOR UPDATE SKIP LOCKED', [1])).rows);

    expect(result.ok && result.value).toEqual([{ id: 1 }]);
    expect(statements().slice(-2)).toEqual(['START TRANSACTION', 'COMMIT']);
    expect(connection.destroy).not.toHaveBeenCalled();
  });

  it('rolls back and reports the callback error, returning the connection', async () => {
    const p = await created();
    const result = await p.transaction(async () => { throw new Error('duplicate key'); });

    expect(!result.ok && result.error.message).toContain('duplicate key');
    expect(statements()).toContain('ROLLBACK');
    expect(statements()).not.toContain('COMMIT');
    expect(connection.destroy).not.toHaveBeenCalled();
  });

  it('closes the connection when the rollback fails or the connection broke, reporting the first error', async () => {
    const p = await created();
    connection.query.mockImplementation(async (sql: string) => {
      if (sql === 'ROLLBACK') throw new Error('connection lost');
      return OK;
    });
    const result = await p.transaction(async () => { throw new Error('duplicate key'); });
    expect(!result.ok && result.error.message).toContain('duplicate key');
    expect(connection.destroy).toHaveBeenCalledTimes(1);

    connection.query.mockImplementation(async (sql: string) => {
      if (sql === 'COMMIT') throw LOST;
      return OK;
    });
    const commitLost = await p.transaction(async () => 'done');
    expect(!commitLost.ok && commitLost.error.message).toContain('Connection lost');
    expect(connection.destroy).toHaveBeenCalledTimes(2);
  });

  it('refuses queries before create, and ends the pool once on destroy', async () => {
    const fresh = new MysqlPool();
    expect((await fresh.query('SELECT 1', [])).ok).toBe(false);
    expect((await fresh.destroy()).ok).toBe(true);

    const p = await created();
    await p.destroy();
    await p.destroy();
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it('reads in a transaction that cannot write', async () => {
    const p = await created();
    connection.execute.mockResolvedValue([[{ id: 1 }], []]);
    const result = await p.queryReadOnly('SELECT id FROM t WHERE a = ?', [1]);
    expect(result.ok && result.value.rows).toEqual([{ id: 1 }]);
    expect(statements().slice(-2)).toEqual(['START TRANSACTION READ ONLY', 'COMMIT']);
  });

  it.each([
    'SELECT 1', ' ( select 1)', '-- the orders\nSELECT 1', 'WITH o AS (SELECT 1) SELECT * FROM o', 'TABLE t', 'VALUES ROW(1)',
    "SHOW TABLES LIKE 'a'", 'DESCRIBE t', 'EXPLAIN SELECT 1',
  ])('reads with %j', async (sql) => {
    const p = await created();
    expect((await p.queryReadOnly(sql, [])).ok).toBe(true);
    expect(statements().slice(-3)).toEqual(['START TRANSACTION READ ONLY', sql, 'COMMIT']);
  });

  it.each([
    ['a procedure, which can end the transaction and write', 'CALL p()'],
    ['a setting of the server', 'SET GLOBAL max_connections = 1'],
    ['a temporary table, which the transaction lets through', 'CREATE TEMPORARY TABLE t (id INT)'],
    ['a write', 'DELETE FROM t'],
    ['a file on the server', "SELECT id FROM t INTO/**/OUTFILE '/tmp/t'"],
    ['a file of one value', "SELECT id FROM t INTO DUMPFILE '/tmp/t'"],
    ['a comment that the server runs', '/*!50000 SET GLOBAL max_connections = 1, @a = */ (SELECT 1)'],
    ['a comment that MariaDB runs', '/*M! SET GLOBAL max_connections = 1, @a = */ (SELECT 1)'],
    ['nothing', ' '],
  ])('refuses %s, before anything is sent', async (_what, sql) => {
    const p = await created();
    const before = statements().length;

    const result = await p.queryReadOnly(sql, []);

    expect(!result.ok && result.error.message).toContain('A read-only data source on MySQL takes one query');
    expect(statements()).toHaveLength(before);
  });

  describe('what a statement leaves behind', () => {
    it.each([
      ['a transaction it began', AUTOCOMMIT | IN_TRANSACTION],
      ['the one that a write begins once autocommit is off', IN_TRANSACTION],
    ])('undoes %s, and says so', async (_what, serverStatus) => {
      const p = await created();
      connection.release.mockClear();
      connection.query.mockImplementation(async () => {
        connection.connection.serverStatus = serverStatus;
        return OK;
      });

      const result = await p.query('START TRANSACTION', []);

      expect(!result.ok && result.error.message).toContain('is undone');
      expect(connection.destroy).toHaveBeenCalledTimes(1);
      expect(connection.release).not.toHaveBeenCalled();
    });

    it('is no failure of a write whose answer does not say whether autocommit is on, as through a proxy', async () => {
      const p = await created();
      connection.connection.serverStatus = 0;
      expect((await p.query('INSERT INTO t VALUES (1)', [])).ok).toBe(true);
    });

    it.each([
      'SET SESSION sql_mode = ""', 'USE other', 'LOCK TABLES t WRITE', 'CALL p()', "SELECT GET_LOCK('a', 0)", 'SELECT @last := id FROM t', "SELECT take_lock('a')",
      'INSERT INTO t (a) VALUES (lab.next_id())', "SELECT nextval('a')", 'SELECT 1 /*!50000 , GET_LOCK("a", 0) */',
    ])('is gone after %j, and the connection is made ready again', async (sql) => {
      const p = await created();
      const ready = settings();
      await p.query(sql, []);
      expect(connection.reset).toHaveBeenCalledTimes(1);
      expect(connection.reset.mock.invocationCallOrder[0]).toBeLessThan(connection.release.mock.invocationCallOrder[1]!);

      connection.query.mockClear();
      await p.query('SELECT 1', []);
      expect(settings()).toEqual(ready);
    });

    it.each([
      'SELECT 1', 'INSERT INTO t VALUES (1)', 'INSERT INTO lab.t (a, b) VALUES (?, NOW())', 'INSERT INTO `my table` (a) VALUES (1) ON DUPLICATE KEY UPDATE a = VALUES(a)',
      'update t set a = 1', "DELETE FROM t WHERE note = 'f(x)'",
    ])('is nothing after %j', async (sql) => {
      const p = await created();
      await p.query(sql, []);
      expect(connection.reset).not.toHaveBeenCalled();
    });

    it('is a role, which a reset does not take back, so the connection is closed', async () => {
      const p = await created();
      expect((await p.query('SET ROLE reporting', [])).ok).toBe(true);
      expect(connection.reset).not.toHaveBeenCalled();
      expect(connection.destroy).toHaveBeenCalledTimes(1);
    });

    it.each(['SELECT role FROM staff', "UPDATE staff SET role = 'nurse'", "INSERT INTO staff (role) VALUES ('nurse')"])('is no role after %j, which only names a column so', async (sql) => {
      const p = await created();
      expect((await p.query(sql, [])).ok).toBe(true);
      expect(connection.destroy).not.toHaveBeenCalled();
    });

    it('is no reason to lose the answer when the reset fails, but the connection is closed', async () => {
      const p = await created();
      connection.reset.mockRejectedValue(LOST);

      expect((await p.query('CALL p()', [])).ok).toBe(true);
      expect(connection.destroy).toHaveBeenCalledTimes(1);
    });
  });

  it('scans in a transaction that cannot write', async () => {
    const p = await created();
    connection.query.mockImplementation(async (sql: string) => (sql.startsWith('SELECT') ? [[{ id: 1 }], []] : OK));
    const result = await p.scanReadOnly('SELECT id FROM t', async (batches) => {
      const all: unknown[] = [];
      for await (const rows of batches) all.push(...rows);
      return all;
    });
    expect(result.ok && result.value).toEqual([{ id: 1 }]);
    expect(statements().slice(-3)).toEqual(['START TRANSACTION READ ONLY', 'SELECT id FROM t', 'COMMIT']);
  });

  describe('taking the first rows of a query', () => {
    const LIMIT = 'SET SESSION sql_select_limit = 2';
    const NO_LIMIT = 'SET SESSION sql_select_limit = DEFAULT';
    const QUERY = 'SELECT id FROM t LIMIT 3';

    async function take(answers: Readonly<Record<string, () => unknown>>): Promise<Awaited<ReturnType<InstanceType<typeof MysqlPool>['transaction']>>> {
      const p = await created();
      connection.query.mockImplementation(async (sql: string) => answers[sql]?.() ?? OK);
      return p.transaction((tx) => tx.first(QUERY, 2));
    }

    it('limits what the server returns for that query alone, and cuts a query whose own LIMIT is higher', async () => {
      const result = await take({ [QUERY]: () => [[{ id: 1 }, { id: 2 }, { id: 3 }], []] });
      expect(result).toMatchObject({ ok: true, value: [{ id: 1 }, { id: 2 }] });
      expect(statements().slice(-5)).toEqual(['START TRANSACTION', LIMIT, QUERY, NO_LIMIT, 'COMMIT']);
      expect(connection.destroy).not.toHaveBeenCalled();
    });

    it('takes the limit off after a query that failed', async () => {
      const result = await take({ [QUERY]: () => { throw new Error('no such table'); } });
      expect(!result.ok && result.error.message).toBe('no such table');
      expect(statements().slice(-4)).toEqual([LIMIT, QUERY, NO_LIMIT, 'ROLLBACK']);
      expect(connection.destroy).not.toHaveBeenCalled();
    });

    it('closes a connection that may still have the limit, and gives no rows', async () => {
      const result = await take({ [QUERY]: () => [[{ id: 1 }], []], [NO_LIMIT]: () => { throw new Error('refused'); } });
      expect(result.ok).toBe(false);
      expect(connection.destroy).toHaveBeenCalledTimes(1);
      expect(connection.release).toHaveBeenCalledTimes(1);
    });
  });

  it('ends the pool only when the transaction in flight has committed', async () => {
    const p = await created();
    let finish = (): void => {};
    const transaction = p.transaction(() => new Promise<void>((resolve) => { finish = resolve; }));
    await vi.waitFor(() => expect(statements()).toContain('START TRANSACTION'), UNIT_WAIT);

    const destroyed = p.destroy();
    finish();
    await destroyed;

    expect((await transaction).ok).toBe(true);
    const committed = connection.query.mock.invocationCallOrder[statements().indexOf('COMMIT')]!;
    expect(pool.end.mock.invocationCallOrder[0]).toBeGreaterThan(committed);
  });
});

describe('MysqlPool when a statement is over its limit', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** A statement that has no answer yet. */
  function pending(): ReturnType<typeof deferred> {
    const statement = deferred();
    connection.execute.mockReturnValueOnce(statement.promise);
    return statement;
  }

  function stops(): unknown[] {
    return stopper.query.mock.calls.map((call) => String(call[0])).filter((sql) => sql.startsWith('KILL'));
  }

  it('stops it on the server 5 s before the client gives up, and reports the answer', async () => {
    const p = await created();
    connection.release.mockClear();
    const statement = pending();
    const result = p.query('INSERT INTO t VALUES (?)', [1]);

    await vi.advanceTimersByTimeAsync(24_999);
    expect(createConnection).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stops()).toEqual(['KILL QUERY 77']);
    statement.reject(INTERRUPTED);

    const failed = await result;
    expect(!failed.ok && failed.error.message).toBe('Query execution was interrupted');
    expect(stopper.destroy).toHaveBeenCalledTimes(1);
    expect(connection.destroy).toHaveBeenCalledTimes(1);
    expect(connection.release).not.toHaveBeenCalled();
  });

  it('reports one that was done all the same as done', async () => {
    const p = await created();
    const statement = pending();
    const result = p.query('INSERT INTO t VALUES (?)', [1]);
    await vi.advanceTimersByTimeAsync(25_000);
    statement.resolve([{ affectedRows: 1, insertId: 0 }, undefined]);

    expect(await result).toMatchObject({ ok: true, value: { rowCount: 1 } });
    expect(connection.destroy).toHaveBeenCalledTimes(1);
  });

  it('stops nothing on another server, and says the statement may still take effect', async () => {
    stopper.query.mockImplementation(answer('db2'));
    const p = await created();
    const statement = pending();
    const result = p.query('INSERT INTO t VALUES (?)', [1]);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(stops()).toEqual([]);
    expect(stopper.destroy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);

    const failed = await result;
    expect(!failed.ok && failed.error.message).toBe('MySQL statement timed out after 30000ms; the server gave no answer, so the statement may still take effect');
    statement.reject(INTERRUPTED);
  });

  it('stops nothing when the server calls the connection otherwise than it did at its start, as behind a proxy', async () => {
    connection.threadId = 5;
    const p = await created();
    pending();
    const result = p.query('INSERT INTO t VALUES (?)', [1]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(createConnection).not.toHaveBeenCalled();
    const failed = await result;
    expect(!failed.ok && failed.error.message).toContain('may still take effect');
  });

  it.each([
    ['cannot be opened', (): void => { createConnection.mockRejectedValueOnce(new Error('Too many connections')); }],
    ['never opens', (): void => { createConnection.mockReturnValueOnce(new Promise<never>(() => {})); }],
  ])('reports no answer when the connection to stop it on %s', async (_what, prepare) => {
    prepare();
    const p = await created();
    pending();
    const result = p.query('INSERT INTO t VALUES (?)', [1]);
    await vi.advanceTimersByTimeAsync(35_000);

    const failed = await result;
    expect(!failed.ok && failed.error.message).toContain('may still take effect');
    expect(connection.destroy).toHaveBeenCalledTimes(1);
  });

  it('rolls back the transaction of a stopped statement, then closes its connection', async () => {
    const p = await created();
    const statement = pending();
    const result = p.transaction((tx) => tx.query('INSERT INTO t VALUES (?)', [1]));
    await vi.advanceTimersByTimeAsync(25_000);
    statement.reject(INTERRUPTED);

    expect((await result).ok).toBe(false);
    expect(statements().at(-1)).toBe('ROLLBACK');
    expect(connection.destroy).toHaveBeenCalledTimes(1);
  });

  it('does not stop a COMMIT, and says one without an answer may still take effect', async () => {
    const p = await created();
    connection.query.mockImplementation((sql: string) => (sql === 'COMMIT' ? new Promise<never>(() => {}) : answer('db1')(sql)));
    const result = p.transaction(async () => 'done');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(createConnection).not.toHaveBeenCalled();

    const failed = await result;
    expect(!failed.ok && failed.error.message).toContain('may still take effect');
    expect(statements()).not.toContain('ROLLBACK');
  });

  it('sends no stop once the statement has ended', async () => {
    const opening = deferred();
    createConnection.mockReturnValueOnce(opening.promise as Promise<typeof stopper>);
    const p = await created();
    const statement = pending();
    const result = p.query('INSERT INTO t VALUES (?)', [1]);
    await vi.advanceTimersByTimeAsync(25_000);
    statement.resolve(OK);
    await vi.advanceTimersByTimeAsync(0);
    opening.resolve(stopper);

    expect((await result).ok).toBe(true);
    expect(stops()).toEqual([]);
    expect(stopper.destroy).toHaveBeenCalledTimes(1);
  });

  it('does not go on with a transaction that a stop without an answer may still reach', async () => {
    stopper.query.mockImplementation((sql: string) => (sql.startsWith('KILL') ? new Promise<never>(() => {}) : answer('db1')(sql)));
    const p = await created();
    const statement = pending();
    const result = p.transaction((tx) => tx.query('INSERT INTO t VALUES (?)', [1]));
    await vi.advanceTimersByTimeAsync(25_000);
    statement.resolve(OK);
    await vi.advanceTimersByTimeAsync(5_000);

    const failed = await result;
    expect(!failed.ok && failed.error.message).toBe('The MySQL connection was lost');
    expect(statements()).not.toContain('COMMIT');
    expect(connection.destroy).toHaveBeenCalledTimes(1);
  });

  it('gives up on a statement that is never prepared', async () => {
    const p = await created();
    pending();
    const result = p.query('INSERT INTO t VALUES (?)', [1]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await result).ok).toBe(false);
    expect((await p.destroy()).ok).toBe(true);
  });

  it('stops one at the limit that is set, and waits 5 s longer for the answer', async () => {
    const p = await created({ statementTimeoutMs: 100 });
    pending();
    const result = p.query('INSERT INTO t VALUES (?)', [1]);

    await vi.advanceTimersByTimeAsync(99);
    expect(createConnection).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stops()).toEqual(['KILL QUERY 77']);
    await vi.advanceTimersByTimeAsync(5_000);

    const failed = await result;
    expect(!failed.ok && failed.error.message).toContain('timed out after 5100ms');
  });

  it('does not run a statement for which no connection came free in the time to connect, and gives a late one back', async () => {
    const p = await created();
    connection.release.mockClear();
    const late = deferred();
    pool.getConnection.mockReturnValueOnce(late.promise);
    const result = p.query('INSERT INTO t VALUES (?)', [1]);
    await vi.advanceTimersByTimeAsync(10_000);

    const failed = await result;
    expect(!failed.ok && failed.error.message).toBe('No connection to the MySQL server within 10 seconds, so the statement was not run');
    late.resolve(connection);
    await vi.advanceTimersByTimeAsync(0);
    expect(connection.release).toHaveBeenCalledTimes(1);
    expect(connection.execute).not.toHaveBeenCalled();
  });

  it('closes a connection that nobody used for the idle time, and none in use', async () => {
    const p = await created({ idleTimeoutMs: 8_000 });
    await vi.advanceTimersByTimeAsync(7_999);
    const slow = deferred();
    connection.execute.mockReturnValueOnce(slow.promise);
    const result = p.query('SELECT * FROM t WHERE id = ?', [1]);
    await vi.advanceTimersByTimeAsync(9_000);
    slow.resolve([[]]);
    await result;
    await vi.advanceTimersByTimeAsync(7_999);
    expect(connection.end).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(connection.end).toHaveBeenCalledTimes(1);
  });

  it('leaves a statement that ends in time alone', async () => {
    const p = await created();
    connection.execute.mockResolvedValue(OK);
    await p.query('INSERT INTO t VALUES (?)', [1]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(createConnection).not.toHaveBeenCalled();
    expect(connection.destroy).not.toHaveBeenCalled();
  });
});
