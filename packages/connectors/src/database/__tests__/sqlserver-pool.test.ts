// database-sqlserver.itest.ts runs the same against a real SQL Server.

import { EventEmitter } from 'node:events';
import type { LookupFunction } from 'node:net';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PoolConfig } from '../connection-pool.js';

interface Reply {
  readonly columns?: readonly string[];
  readonly rows?: readonly (readonly unknown[])[];
  /** Writes, in the order the server counts them. */
  readonly counts?: readonly number[];
  readonly error?: Error;
  /** The server ended the transaction. */
  readonly ends?: boolean;
  readonly cursor?: number;
  /** It never answers. */
  readonly hangs?: boolean;
  readonly afterMs?: number;
}

class FakeRequest extends EventEmitter {
  readonly parameters: (readonly [name: string, type: string, value: unknown])[] = [];
  constructor(readonly sql: string, readonly done: (err?: Error | null) => void) { super(); }
  addParameter(name: string, type: { readonly name: string }, value: unknown): void { this.parameters.push([name, type.name, value]); }
  addOutputParameter(name: string, type: { readonly name: string }, value: unknown): void { this.addParameter(name, type, value); }
}

const coded = (message: string, code: string): Error => Object.assign(new Error(message), { code });
const numbered = (number: number, message = 'refused'): Error => Object.assign(new Error(message), { code: 'EREQUEST', number });

let connections: FakeConnection[] = [];
/** What the server is asked to do, but for the login. */
let asked: string[] = [];
let requests: FakeRequest[] = [];
let server: (sql: string, connection: FakeConnection) => Reply = () => ({});
let login: (connection: FakeConnection) => Error | undefined = () => undefined;
let resets: (connection: FakeConnection) => Error | undefined = () => undefined;

class FakeConnection extends EventEmitter {
  closed = false;
  inTransaction = false;
  private pending: ((err: Error) => void) | null = null;

  constructor(readonly config: { readonly server: string; readonly authentication: unknown; readonly options: Record<string, unknown> }) {
    super();
    connections.push(this);
  }

  connect(done: (err?: Error) => void): void {
    queueMicrotask(() => { done(login(this)); });
  }

  reset(done: (err?: Error) => void): void {
    asked.push('reset');
    queueMicrotask(() => { done(resets(this)); });
  }

  execSql(request: FakeRequest): void { this.request(request); }
  execSqlBatch(request: FakeRequest): void { this.request(request); }
  callProcedure(request: FakeRequest): void { this.request(request); }

  private request(request: FakeRequest): void {
    asked.push(request.sql);
    requests.push(request);
    const reply = server(request.sql, this);
    if (reply.hangs) {
      this.pending = request.done;
      return;
    }
    if (reply.afterMs !== undefined) {
      this.pending = request.done;
      setTimeout(() => {
        if (this.pending !== request.done) return;
        this.pending = null;
        this.answer(request, reply);
      }, reply.afterMs);
      return;
    }
    queueMicrotask(() => { this.answer(request, reply); });
  }

  private answer(request: FakeRequest, { columns, rows = [], counts = [], error, ends, cursor }: Reply): void {
    if (/\bBEGIN TRANSACTION$/.test(request.sql)) this.inTransaction = true;
    if ((/^(?:COMMIT|ROLLBACK) TRANSACTION$/.test(request.sql) && !error) || ends) this.inTransaction = false;
    if (columns) {
      request.emit('columnMetadata', columns.map((colName) => ({ colName })));
      for (const row of rows) request.emit('row', row.map((value) => ({ value })));
      request.emit('doneInProc', rows.length);
    }
    for (const count of counts) request.emit('done', count);
    if (cursor !== undefined) request.emit('returnValue', 'cursor', cursor);
    request.done(error ?? null);
  }

  cancel(): void { this.stop(coded('Canceled.', 'ECANCEL')); }

  close(): void {
    this.closed = true;
    this.stop(coded('Connection closed', 'ECLOSE'));
  }

  private stop(err: Error): void {
    const { pending } = this;
    this.pending = null;
    pending?.(err);
  }
}

vi.mock('tedious', async (original) => ({ ...await original<object>(), Connection: FakeConnection, Request: FakeRequest }));

const { SqlServerPool } = await import('../sqlserver-pool.js');

const CONFIG: PoolConfig = { host: 'db', port: 1433, database: 'lab', user: 'u', password: 'p', maxConnections: 2, idleTimeoutMs: 30_000, connectionTimeoutMs: 10_000 };
const READ_COMMITTED = 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED; BEGIN TRANSACTION';

async function created(config: Partial<PoolConfig> = {}): Promise<InstanceType<typeof SqlServerPool>> {
  const pool = new SqlServerPool();
  const result = await pool.create({ ...CONFIG, ...config });
  if (!result.ok) throw result.error;
  return pool;
}

const failureOf = (result: { readonly ok: boolean; readonly error: unknown }): { readonly message: string; readonly code?: unknown } => {
  expect(result.ok).toBe(false);
  return result.error as { readonly message: string };
};

/** Replies with each part of a cursor in turn, then with none. */
function cursorOf(...parts: (readonly (readonly unknown[])[])[]): (sql: string) => Reply {
  const left = [...parts];
  return (sql) => {
    if (sql === 'sp_cursoropen') return { columns: ['id', 'ROWSTAT'], rows: left.shift() ?? [], cursor: 7 };
    return sql === 'sp_cursorfetch' ? { columns: ['id', 'ROWSTAT'], rows: left.shift() ?? [] } : {};
  };
}

beforeEach(() => {
  connections = [];
  asked = [];
  requests = [];
  server = () => ({});
  login = () => undefined;
  resets = () => undefined;
});

describe('SqlServerPool', () => {
  describe('connecting', () => {
    it('checks the certificate when TLS is on, and leaves the formats of the login as they are', async () => {
      await created({ tls: true });
      await created();

      expect(connections[0]?.config).toMatchObject({ server: 'db', authentication: { type: 'default', options: { userName: 'u', password: 'p' } } });
      expect(connections[0]?.config.options).toMatchObject({ port: 1433, database: 'lab', encrypt: true, trustServerCertificate: false, language: null, dateFormat: null, datefirst: null });
      expect(connections[1]?.config.options).toMatchObject({ encrypt: false });
    });

    it('asks a server for the port of its named instance', async () => {
      await created({ host: 'db\\LAB' });

      expect(connections[0]?.config).toMatchObject({ server: 'db', options: { instanceName: 'LAB' } });
      expect(connections[0]?.config.options).not.toHaveProperty('port');
    });

    describe('to a named instance with a lookup of its own', () => {
      const lookup: LookupFunction = (_host, _options, done) => { done(null, [{ address: 'fd00::5', family: 6 }, { address: '10.0.0.5', family: 4 }]); };
      const instance = { host: 'db\\LAB', lookup, tls: true };
      const at = (address: string, refusal: Error) => ({ config }: FakeConnection): Error | undefined => (config.server === address ? refusal : undefined);

      it('asks an address for the port, and checks the certificate against the name', async () => {
        await created(instance);

        expect(connections.map(({ config }) => config)).toMatchObject([{ server: 'fd00::5', options: { instanceName: 'LAB', serverName: 'db', connectTimeout: 5_000 } }]);
      });

      it.each(['EINSTLOOKUP', 'ESOCKET', 'ETIMEOUT'])('goes on to the next address when there is no connection to one (%s)', async (code) => {
        login = at('fd00::5', coded('no answer', code));
        await created(instance);

        expect(connections.map(({ config }) => config.server)).toEqual(['fd00::5', '10.0.0.5']);
      });

      it('goes on to no other address when the server refuses the login', async () => {
        login = at('fd00::5', coded('Login failed', 'ELOGIN'));

        expect(failureOf(await new SqlServerPool().create({ ...CONFIG, ...instance })).message).toBe('Login failed');
        expect(connections).toHaveLength(1);
      });

      it('says what is wrong with each address when there is a connection to none', async () => {
        login = ({ config }) => coded(`no answer from ${config.server}`, 'ETIMEOUT');

        expect(failureOf(await new SqlServerPool().create({ ...CONFIG, ...instance })).message).toBe('no answer from fd00::5; no answer from 10.0.0.5');
      });

      it('asks nobody when the lookup refuses the server', async () => {
        const refuses: LookupFunction = (host, _options, done) => { done(new Error(`${host} is refused`), '', 0); };

        expect(failureOf(await new SqlServerPool().create({ ...CONFIG, ...instance, lookup: refuses })).message).toBe('db is refused');
        expect(connections).toHaveLength(0);
      });
    });

    it.each<[string, Partial<PoolConfig>, (connection: FakeConnection) => Error | undefined, string]>([
      ['a Windows login', { user: 'HOSPITAL\\mirth' }, () => undefined, 'Give it a SQL Server login'],
      ['a server that needs TLS', {}, () => new Error('Server requires encryption, set `encrypt`'), 'Turn on tls'],
      ['a missing database', {}, (connection) => {
        for (const message of ['Cannot open database "lab"', 'Login failed']) connection.emit('errorMessage', { message });
        return new Error('Login failed');
      }, 'Cannot open database "lab"'],
      ['a server that is away', {}, () => new Error('Failed to connect to db:1433'), 'Failed to connect to db:1433'],
    ])('says what is wrong with %s', async (_what, config, refusal, text) => {
      login = refusal;
      expect(failureOf(await new SqlServerPool().create({ ...CONFIG, ...config })).message).toContain(text);
    });

    it('refuses a query before create', async () => {
      expect(failureOf(await new SqlServerPool().query('SELECT 1', [])).message).toContain('not initialized');
    });
  });

  describe('a statement', () => {
    it('binds what text says as text, so that no column is turned into another type', async () => {
      const pool = await created();
      await pool.query('INSERT t VALUES (@p1, @p2, @p3, @p4, @p5, @p6, @p7, @p8)', [12, 'x', null, undefined, true, new Uint8Array([1]), new Date(0), { a: 1 }]);
      await pool.query('SELECT @p1', [new Date(NaN)]);

      expect(requests[0]?.parameters).toEqual([
        ['p1', 'NVarChar', '12'], ['p2', 'NVarChar', 'x'], ['p3', 'NVarChar', null], ['p4', 'NVarChar', null],
        ['p5', 'Bit', true], ['p6', 'VarBinary', Buffer.from([1])], ['p7', 'NVarChar', '1970-01-01T00:00:00.000Z'], ['p8', 'NVarChar', '{"a":1}'],
      ]);
      expect(requests[1]?.parameters).toEqual([['p1', 'NVarChar', 'Invalid Date']]);
    });

    it.each(["INSERT t VALUES ('@p1')", "INSERT t VALUES (@p1, 'for @p1')", 'INSERT t VALUES (@p10) -- @p1', 'INSERT t VALUES (1)'])('is refused when it does not use a parameter, or has it between quotes: %s', async (sql) => {
      const pool = await created();
      expect(failureOf(await pool.query(sql, ['x'])).message).toContain('does not use its parameter @p1');
      expect(asked).not.toContain(sql);
      expect((await pool.query('INSERT t VALUES (@p1) -- once @p1', ['x'])).ok).toBe(true);
    });

    it.each<[string, Reply, { rows: unknown; rowCount: number }]>([
      ['the rows of a SELECT', { columns: ['a', 'b'], rows: [[1, 2], [3, 4]] }, { rows: [{ a: 1, b: 2 }, { a: 3, b: 4 }], rowCount: 2 }],
      ['the count of a write, after that of its trigger', { counts: [5, 1] }, { rows: [], rowCount: 1 }],
      ['no count, as after SET NOCOUNT ON', {}, { rows: [], rowCount: 0 }],
      ['columns without a name', { columns: ['', 'b', ''], rows: [[1, 2, 3]] }, { rows: [{ column1: 1, b: 2, column3: 3 }], rowCount: 1 }],
      ['the pieces of FOR JSON', { columns: ['JSON_F52E2B61-18A1-11d1-B105-00805F49916B'], rows: [['[{"a"'], [':1}]']] }, { rows: [{ column1: '[{"a":1}]' }], rowCount: 1 }],
      ['FOR JSON without a row', { columns: ['JSON_F52E2B61-18A1-11d1-B105-00805F49916B'], rows: [] }, { rows: [], rowCount: 0 }],
    ])('gives %s', async (_what, reply, expected) => {
      const pool = await created();
      server = () => reply;
      const result = await pool.query('SELECT a FROM t', []);
      expect(result.ok && result.value).toEqual(expected);
    });

    it('gives the first of several results, as Mirth does', async () => {
      const pool = await created();
      const pending = pool.query('EXEC two_results', []);
      server = () => ({ hangs: true });
      await vi.waitFor(() => { expect(requests).toHaveLength(1); }, { interval: 1, timeout: 5_000 });
      const [request] = requests;
      for (const value of [1, 2]) {
        request?.emit('columnMetadata', [{ colName: `r${String(value)}` }]);
        request?.emit('row', [{ value }]);
        request?.emit('doneInProc', 1);
      }
      request?.done();
      const result = await pending;
      expect(result.ok && result.value.rows).toEqual([{ r1: 1 }]);
    });

    it.each<[string, Error, unknown, string]>([
      ['the number of an error', numbered(2627, 'Violation of PRIMARY KEY'), '2627', 'Violation of PRIMARY KEY'],
      ['a conflict of a snapshot as PostgreSQL does', numbered(3960), '40001', 'refused'],
      ['the first of several errors', new AggregateError([numbered(245, 'Conversion failed'), numbered(3621, 'The statement has been terminated')]), '245', 'Conversion failed'],
      ['that a lost answer leaves open what happened', coded('Connection lost', 'ESOCKET'), 'ESOCKET', 'may still take effect'],
      ['any other error', coded('Bad parameter', 'EPARAM'), 'EPARAM', 'Bad parameter'],
    ])('reports %s', async (_what, error, code, text) => {
      const pool = await created();
      server = () => ({ error });
      const reported = failureOf(await pool.query('DELETE t', []));
      expect(reported.code).toBe(code);
      expect(reported.message).toContain(text);
    });

    it('that leaves a transaction open is undone with its connection', async () => {
      const pool = await created();
      expect(failureOf(await pool.query('DELETE t; BEGIN TRANSACTION', [])).message).toContain('Add a COMMIT TRANSACTION');
      expect(connections[0]?.closed).toBe(true);
    });
  });

  describe('a transaction', () => {
    it('commits what its work wrote, and takes only the first rows it asks for', async () => {
      const pool = await created();
      server = cursorOf([[1, 1], [2, 1]], [[3, 1], [4, 1]], [[5, 1]]);
      const result = await pool.transaction(async (tx) => {
        await tx.query('UPDATE t SET a = @p1', [1]);
        return tx.first('SELECT id FROM t', 3);
      });

      expect(result.ok && result.value).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
      expect(asked).toEqual(['reset', READ_COMMITTED, 'UPDATE t SET a = @p1', 'sp_cursoropen', 'sp_cursorfetch', 'sp_cursorclose', 'COMMIT TRANSACTION']);
    });

    it('rolls back when its work fails, and closes a connection that does not', async () => {
      const pool = await created();
      const fail = async (): Promise<never> => { throw new Error('mine'); };
      expect(failureOf(await pool.transaction(fail)).message).toBe('mine');
      expect(asked.at(-1)).toBe('ROLLBACK TRANSACTION');
      expect(connections[0]?.closed).toBe(false);

      server = (sql) => (sql.startsWith('ROLLBACK') ? { error: numbered(596) } : {});
      expect(failureOf(await pool.transaction(fail)).message).toBe('mine');
      expect(connections[0]?.closed).toBe(true);
    });

    it('runs and commits nothing after the server ended it', async () => {
      const pool = await created();
      server = (sql) => (sql === 'DELETE t' ? { error: numbered(245), ends: true } : {});
      const result = await pool.transaction(async (tx) => {
        await tx.query('DELETE t', []).catch(() => undefined);
        await tx.query('DELETE u', []);
      });
      expect(failureOf(result).code).toBe('ETRANSACTIONENDED');
      const committed = await pool.transaction(async (tx) => { await tx.query('DELETE t', []).catch(() => undefined); });
      expect(failureOf(committed).code).toBe('ETRANSACTIONENDED');
      expect(asked).not.toContain('DELETE u');
      expect(asked).not.toContain('COMMIT TRANSACTION');
    });

    it('fails when the connection is lost in it', async () => {
      const pool = await created();
      const result = await pool.transaction(async () => { connections[0]?.close(); });
      expect(failureOf(result).message).toContain('connection was lost');
    });
  });

  describe('reading', () => {
    it('gives a result in parts, without the column of the cursor, until one is empty', async () => {
      const pool = await created();
      server = cursorOf([[1, 1], [2, 1]], [[3, 1]]);
      const parts: unknown[] = [];
      const result = await pool.scanReadOnly('SELECT id FROM t', async (rows) => { for await (const part of rows) parts.push(part); });

      expect(result.ok).toBe(true);
      expect(parts).toEqual([[{ id: 1 }, { id: 2 }], [{ id: 3 }]]);
      expect(asked).toEqual(['reset', READ_COMMITTED, 'sp_cursoropen', 'sp_cursorfetch', 'sp_cursorfetch', 'sp_cursorclose', 'ROLLBACK TRANSACTION']);
    });

    it('closes the cursor of a reader that stops early', async () => {
      const pool = await created();
      server = cursorOf([[1, 1]], [[2, 1]]);
      await pool.scanReadOnly('SELECT id FROM t', async (rows) => { for await (const part of rows) return part; return []; });
      expect(asked.slice(2)).toEqual(['sp_cursoropen', 'sp_cursorclose', 'ROLLBACK TRANSACTION']);
    });

    it('runs a query that cannot write in a cursor, with its parameters, and rolls back', async () => {
      const pool = await created();
      server = cursorOf([[1, 1]]);
      const result = await pool.queryReadOnly('SELECT id FROM t WHERE a = @p1 AND b = @p2', ['x', true]);

      expect(result.ok && result.value).toEqual({ rows: [{ id: 1 }], rowCount: 1 });
      expect(requests.find(({ sql }) => sql === 'sp_cursoropen')?.parameters).toEqual(expect.arrayContaining([['paramdef', 'NVarChar', '@p1 nvarchar(max), @p2 bit'], ['p1', 'NVarChar', 'x'], ['p2', 'Bit', true]]));
      expect(asked.at(-1)).toBe('ROLLBACK TRANSACTION');
      expect(failureOf(await pool.queryReadOnly('SELECT 1', ['x'])).message).toContain('does not use its parameter');
    });

    it('takes the first rows in a transaction that it rolls back', async () => {
      const pool = await created();
      server = cursorOf([[1, 1]]);
      const result = await pool.firstReadOnly('SELECT id FROM t', 5);
      expect(result.ok && result.value).toEqual([{ id: 1 }]);
      expect(asked.at(-1)).toBe('ROLLBACK TRANSACTION');
    });
  });

  describe('a transaction that reads a whole result', () => {
    const SNAPSHOT = 'SET TRANSACTION ISOLATION LEVEL SNAPSHOT; BEGIN TRANSACTION';
    const versions = (state: number, then: (sql: string) => Reply = () => ({})) => (sql: string): Reply => (sql.includes('snapshot_isolation_state') ? { columns: ['state'], rows: [[state]] } : then(sql));

    it('reads one state of the database where that keeps versions of its rows', async () => {
      const pool = await created();
      server = versions(1);
      expect((await pool.readingTransaction(async () => 1)).ok).toBe(true);
      expect(asked).toContain(SNAPSHOT);

      asked = [];
      server = versions(0);
      expect((await pool.readingTransaction(async () => 1)).ok).toBe(true);
      expect(asked).toContain(READ_COMMITTED);
    });

    it('does without from the next time on when another database that it reads keeps none', async () => {
      const pool = await created();
      server = versions(1, (sql) => (sql.startsWith('SELECT') ? { error: numbered(3952), ends: true } : {}));
      const read = (): Promise<{ readonly ok: boolean; readonly error: unknown }> => pool.readingTransaction((tx) => tx.query('SELECT id FROM other.dbo.t', []));
      expect(failureOf(await read()).code).toBe('3952');

      asked = [];
      await read();
      expect(asked).toContain(READ_COMMITTED);
      expect(asked).not.toContain(SNAPSHOT);
    });

    it('reads a SELECT in parts, and what is more than one whole', async () => {
      const pool = await created();
      const cursor = cursorOf([[1, 1]], [[2, 1]]);
      server = versions(0, (sql) => (sql.startsWith('EXEC') ? { columns: ['id'], rows: [[1], [2]] } : cursor(sql)));
      const parts = async (sql: string): Promise<unknown> => {
        const result = await pool.readingTransaction(async (tx) => {
          const read: unknown[] = [];
          for await (const part of tx.batches(sql)) read.push(part);
          return read;
        });
        return result.ok ? result.value : result.error;
      };
      expect(await parts('SELECT id FROM t')).toEqual([[{ id: 1 }], [{ id: 2 }]]);
      expect(await parts('EXEC due')).toEqual([[{ id: 1 }, { id: 2 }]]);
    });
  });

  describe('its connections', () => {
    it('are given on as new, and replaced when the server ended them', async () => {
      const pool = await created();
      await pool.query('SELECT 1', []);
      expect(asked).toEqual(['reset', 'SELECT 1']);
      expect(connections).toHaveLength(1);

      resets = (connection) => (connection === connections[0] ? coded('Connection lost', 'ESOCKET') : undefined);
      expect((await pool.query('SELECT 2', [])).ok).toBe(true);
      expect(connections.map(({ closed }) => closed)).toEqual([true, false]);
    });

    it('do not end the process when one is lost between two statements', async () => {
      await created();
      expect(() => connections[0]?.emit('error', new Error('socket hang up'))).not.toThrow();
    });

    it('are no more than the most there may be, and the next user waits for one', async () => {
      const pool = await created();
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const first = [1, 2].map((n) => pool.transaction(async () => { await held; return n; }));
      const third = pool.transaction(async () => 3);
      await vi.waitFor(() => { expect(asked.filter((sql) => sql === READ_COMMITTED)).toHaveLength(2); }, { interval: 1, timeout: 5_000 });
      release();

      expect((await Promise.all([...first, third])).map((result) => result.ok && result.value)).toEqual([1, 2, 3]);
      expect(connections).toHaveLength(2);
    });

    it('are closed only when their work has ended', async () => {
      const pool = await created();
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const running = pool.transaction(() => held);
      await vi.waitFor(() => { expect(asked).toContain(READ_COMMITTED); }, { interval: 1, timeout: 5_000 });
      const destroyed = pool.destroy();
      expect(connections[0]?.closed).toBe(false);
      release();

      expect((await running).ok).toBe(true);
      expect((await destroyed).ok).toBe(true);
      expect(connections[0]?.closed).toBe(true);
      expect((await pool.query('SELECT 1', [])).ok).toBe(false);
    });

    it('are closed with the pool when nobody uses them', async () => {
      const pool = await created();
      expect((await pool.destroy()).ok).toBe(true);
      expect(connections[0]?.closed).toBe(true);
    });
  });

  describe('in time', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it.each([
      ['5 s before a send would end', {}, 25],
      ['at a limit of its own', { statementTimeoutMs: 100 }, 0.1],
    ])('stops a statement %s and rolls its transaction back', async (_when, config, seconds) => {
      const pool = await created(config);
      server = (sql) => ({ hangs: sql === 'DELETE t' });
      const running = pool.transaction((tx) => tx.query('DELETE t', []));
      await vi.advanceTimersByTimeAsync(seconds * 1_000 - 1);
      expect(asked.at(-1)).toBe('DELETE t');
      await vi.advanceTimersByTimeAsync(1);

      const stopped = failureOf(await running);
      expect(stopped).toMatchObject({ code: 'ECANCEL' });
      expect(stopped.message).toContain(`stopped after ${String(seconds)} seconds`);
      expect(asked.at(-1)).toBe('ROLLBACK TRANSACTION');
      expect(connections[0]?.closed).toBe(false);
    });

    it('stops a read-only query at its limit, also when each part of its rows comes in time', async () => {
      const pool = await created({ statementTimeoutMs: 100 });
      server = (sql) => (/^sp_cursor(?:open|fetch)$/.test(sql) ? { columns: ['id', 'ROWSTAT'], rows: [[1, 1]], cursor: 7, afterMs: 40 } : {});
      const running = pool.queryReadOnly('SELECT id FROM t', []);
      await vi.advanceTimersByTimeAsync(100);

      expect(asked.slice(2)).toEqual(['sp_cursoropen', 'sp_cursorfetch', 'sp_cursorfetch', 'sp_cursorclose', 'ROLLBACK TRANSACTION']);
      expect(failureOf(await running).message).toContain('stopped after 0.1 seconds');
    });

    it('gives up on a free connection after the time to connect, and then does not run the statement', async () => {
      const pool = await created({ maxConnections: 1, connectionTimeoutMs: 1_000 });
      server = (sql) => (sql === 'DELETE t' ? { afterMs: 1_500 } : {});
      const first = pool.query('DELETE t', []);
      const second = pool.query('INSERT t DEFAULT VALUES', []);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(failureOf(await second).message).toContain('No connection came free within 1 second');
      await vi.advanceTimersByTimeAsync(500);

      expect((await first).ok).toBe(true);
      expect(asked).not.toContain('INSERT t DEFAULT VALUES');
      expect((await pool.query('SELECT 1', [])).ok).toBe(true);
    });

    it('stops no COMMIT, and says that one without an answer may still take effect', async () => {
      const pool = await created();
      server = (sql) => ({ hangs: sql === 'COMMIT TRANSACTION' });
      const cancel = vi.spyOn(FakeConnection.prototype, 'cancel');
      const running = pool.transaction(async () => 1);
      await vi.advanceTimersByTimeAsync(30_000);

      expect(failureOf(await running).message).toContain('may still take effect');
      expect(cancel).not.toHaveBeenCalled();
      expect(connections[0]?.closed).toBe(true);
    });

    it('closes a connection that nobody has used for the idle time', async () => {
      const pool = await created();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(connections[0]?.closed).toBe(true);
      expect((await pool.query('SELECT 1', [])).ok).toBe(true);
      expect(connections).toHaveLength(2);
    });
  });
});
