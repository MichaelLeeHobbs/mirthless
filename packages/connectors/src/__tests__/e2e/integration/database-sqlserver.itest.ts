import * as net from 'node:net';
import * as tls from 'node:tls';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { DatabaseDispatcher, DATABASE_VENDOR, SqlServerPool, type DatabaseDispatcherConfig, type PoolConfig } from '../../../index.js';
import { appendLockClause, unheldRowsReason, withoutLocks } from '../../../database/lock-clause.js';
import { gate, losingOneAnswer, openGates, pollAfterLoss, startSource, stopSource, type RunningSource } from './database-source.js';
import { describeSqlServer, requireSqlServer } from './gates.js';

const DATABASE = 'itest_db_connector';
const STATEMENT_TIMEOUT_MS = 1_500;
const vendor = DATABASE_VENDOR.SQLSERVER;

const STOPPED = 'The statement was stopped after 1.5 seconds, perhaps while it waited for a lock. What it had finished by then stays, unless it ran in a transaction';
const NOT_CONFIRMED = 'Failed to cancel request in 5000ms; the server gave no answer, so the statement may still take effect';
const WITHOUT_END = 'SELECT a.name, b.name AS other FROM sys.all_columns a CROSS JOIN sys.all_columns b';

/** A way to the server on which each connection gets nothing more from it after about `limit` bytes, and stays open. */
async function startMutingRelay({ host, port }: PoolConfig, limit: number): Promise<{ readonly port: number; readonly muted: () => number; readonly close: () => Promise<void> }> {
  const open = new Set<net.Socket>();
  let muted = 0;
  const relay = net.createServer((client) => {
    const upstream = net.connect(port, host);
    for (const [socket, other] of [[client, upstream], [upstream, client]] as const) {
      open.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => { open.delete(socket); other.destroy(); });
    }
    client.pipe(upstream);
    upstream.on('data', (chunk) => {
      client.write(chunk);
      if (upstream.bytesRead < limit) return;
      upstream.pause();
      muted += 1;
    });
  });
  await new Promise<void>((resolve) => { relay.listen(0, 'localhost', resolve); });
  return {
    port: (relay.address() as net.AddressInfo).port,
    muted: () => muted,
    close: async () => {
      for (const socket of open) socket.destroy();
      await new Promise((resolve) => { relay.close(resolve); });
    },
  };
}

describeSqlServer('DATABASE on a real SQL Server', () => {
  const master = new SqlServerPool();
  const admin = new SqlServerPool();
  let limited: SqlServerPool;
  let sources: RunningSource[] = [];
  const config = (): PoolConfig => ({ ...requireSqlServer(), database: DATABASE });

  async function open(pool: SqlServerPool, of: PoolConfig): Promise<void> {
    const created = await pool.create(of);
    if (!created.ok) throw created.error;
  }

  async function sql(text: string, params: readonly unknown[] = [], pool = admin): Promise<readonly Record<string, unknown>[]> {
    const result = await pool.query(text, params);
    if (!result.ok) throw result.error;
    return result.value.rows;
  }

  async function start(...args: Parameters<typeof startSource> extends [unknown, infer S, ...infer Rest] ? [S, ...Rest] : never): Promise<RunningSource> {
    const [settings, ...rest] = args;
    const source = await startSource(config(), { vendor, ...settings }, ...rest);
    sources.push(source);
    return source;
  }

  async function send(settings: Pick<DatabaseDispatcherConfig, 'query'> & Partial<DatabaseDispatcherConfig>, variables: Record<string, unknown> = {}): Promise<unknown> {
    const { host, port, database, user, password } = config();
    const dispatcher = new DatabaseDispatcher({ vendor, host, port, database, username: user, password, useTransaction: false, returnGeneratedKeys: false, ...settings });
    const started = await dispatcher.onStart();
    if (!started.ok) throw started.error;
    try {
      const result = await dispatcher.send({ channelId: 'c', messageId: 1, metaDataId: 1, content: 'x', dataType: 'RAW', variables }, AbortSignal.timeout(30_000));
      return result.ok ? result.value : result.error;
    } finally {
      await dispatcher.onStop();
    }
  }

  const doneIds = async (): Promise<readonly unknown[]> => (await sql('SELECT id FROM q WHERE done = 1 ORDER BY id')).map((row) => row['id']);
  const ids = (source: RunningSource): readonly unknown[] => source.rows.map((row) => row['id']);
  const waiting = 'SELECT id FROM q WHERE done = 0 ORDER BY id';
  const mark = 'UPDATE q SET done = 1 WHERE id = ${id}';
  const fill = (rows: number): Promise<unknown> => sql(`DELETE FROM q; INSERT q (id) SELECT TOP ${String(rows)} ROW_NUMBER() OVER (ORDER BY (SELECT 1)) FROM sys.all_columns a CROSS JOIN sys.all_columns b`);

  beforeAll(async () => {
    await open(master, requireSqlServer());
    await sql(`IF DB_ID('${DATABASE}') IS NOT NULL BEGIN ALTER DATABASE ${DATABASE} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DATABASE} END; CREATE DATABASE ${DATABASE}`, [], master);
    await open(admin, config());
  });

  beforeEach(async () => {
    await sql('DROP VIEW IF EXISTS v; DROP TABLE IF EXISTS q, r');
    await sql('CREATE TABLE q (id INT PRIMARY KEY, done BIT NOT NULL DEFAULT 0, note VARCHAR(20))');
    await sql('INSERT q (id) VALUES (1), (2), (3)');
    limited = new SqlServerPool();
    await open(limited, { ...config(), statementTimeoutMs: STATEMENT_TIMEOUT_MS });
  });

  afterEach(async () => {
    openGates();
    for (const source of sources) await stopSource(source);
    sources = [];
    await limited.destroy();
  });

  afterAll(async () => {
    await admin.destroy();
    await sql(`ALTER DATABASE ${DATABASE} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DATABASE}`, [], master);
    await master.destroy();
  });

  describe('values', () => {
    const VALUES: readonly (readonly [type: string, value: string, read: unknown])[] = [
      ['bigint', '9223372036854775807', '9223372036854775807'],
      ['int', '-5', -5],
      ['bit', '1', true],
      ['decimal(38, 10)', '-1234567890123456789012345678.0123456789', '-1234567890123456789012345678.0123456789'],
      ['numeric(5, 2)', '0.10', '0.10'],
      ['money', '922337203685477.5807', '922337203685477.5807'],
      ['smallmoney', '-0.0001', '-0.0001'],
      ['float', '0.1', 0.1],
      ['real', '5.3', 5.3],
      ['date', "'0001-01-01'", '0001-01-01'],
      ['datetime', "'2026-01-15T00:30:00.997'", '2026-01-15T00:30:00.997'],
      ['datetime', "'1753-01-01T00:00:00.003'", '1753-01-01T00:00:00.003'],
      ['smalldatetime', "'2026-01-15T00:30:00'", '2026-01-15T00:30:00.000'],
      ['datetime2(7)', "'9999-12-31T23:59:59.1234567'", '9999-12-31T23:59:59.1234567'],
      ['datetime2(0)', "'2026-01-15T00:30:01'", '2026-01-15T00:30:01.000'],
      ['datetimeoffset(7)', "'2026-01-15T00:30:00.1234567+05:30'", '2026-01-15T00:30:00.1234567+05:30'],
      ['datetimeoffset(3)', "'2026-01-15T23:30:00.120-08:00'", '2026-01-15T23:30:00.120-08:00'],
      ['time(7)', "'23:59:59.9999999'", '23:59:59.9999999'],
      ['nvarchar(max)', "N'Zoë 患者 😀'", 'Zoë 患者 😀'],
      ['varchar(20)', "'Zoë'", 'Zoë'],
      ['char(3)', "'Zoë'", 'Zoë'],
      ['uniqueidentifier', "'6F9619FF-8B86-D011-B42D-00C04FC964FF'", '6F9619FF-8B86-D011-B42D-00C04FC964FF'],
      ['xml', "'<a>1</a>'", '<a>1</a>'],
    ];

    it.each(VALUES)('gives a %s of %s exactly, also in a sql_variant, and takes it back', async (type, value, read) => {
      const plain = await sql(`DECLARE @v ${type} = ${value}; SELECT @v AS v`);
      expect(plain).toEqual([{ v: read }]);
      await sql(`CREATE TABLE r (v ${type} NOT NULL)`);
      await sql(`INSERT r VALUES (${value})`);
      expect(await sql('SELECT v FROM r')).toEqual([{ v: read }]);
      if (type === 'xml') return;
      expect(await sql('SELECT count(*) AS n FROM r WHERE v = @p1', [read])).toEqual([{ n: 1 }]);
      if (type.endsWith('(max)')) return;
      expect(await sql(`SELECT CAST(v AS sql_variant) AS v FROM r`)).toEqual([{ v: read }]);
    });

    it('gives NULL, bytes and a text of any length, and takes them back', async () => {
      const long = 'ab😀'.repeat(50_000);
      await sql('CREATE TABLE r (a varbinary(max), b nvarchar(max), c decimal(9, 2), d datetime2, e money)');
      await sql('INSERT r VALUES (@p1, @p2, @p3, @p3, @p3)', [Buffer.from([0, 1, 255]), long, null]);
      expect(await sql('SELECT * FROM r')).toEqual([{ a: Buffer.from([0, 1, 255]), b: long, c: null, d: null, e: null }]);
      await sql('DELETE r; INSERT r (a) VALUES (CAST(@p1 AS varbinary(max)))', [null]);
      expect(await sql('SELECT a FROM r')).toEqual([{ a: null }]);
    });

    it('reads a date as the language of the login says, unless it is cast', async () => {
      const [read] = await sql("SET LANGUAGE British; SELECT CAST(@p1 AS datetime) AS bare, CAST(CAST(@p1 AS date) AS datetime) AS cast_first, CAST(@p2 AS datetime) AS with_time", ['2026-03-04', '2026-03-04T00:00:00']);
      expect(read).toEqual({ bare: '2026-04-03T00:00:00.000', cast_first: '2026-03-04T00:00:00.000', with_time: '2026-03-04T00:00:00.000' });
    });

    it('binds a number so that a text column is not turned into numbers', async () => {
      await sql("INSERT q (id, note) VALUES (10, 'abc'), (11, '123')");
      expect(await sql('SELECT id FROM q WHERE note = @p1', [123])).toEqual([{ id: 11 }]);
      expect(await sql('SELECT @p1 AS a, @p2 AS b, @p1 AS c', [0.1, { x: 1 }])).toEqual([{ a: '0.1', b: '{"x":1}', c: '0.1' }]);
    });

    it('names a column without a name by its place, and puts the pieces of FOR JSON and FOR XML together', async () => {
      await fill(2_000);
      expect(await sql('SELECT 1, 2')).toEqual([{ column1: 1, column2: 2 }]);
      const [json] = await sql('SELECT id FROM q ORDER BY id FOR JSON PATH');
      expect(JSON.parse(String(json?.['column1']))).toHaveLength(2_000);
      const xml = await sql("SELECT id FROM q ORDER BY id FOR XML PATH('q')");
      expect(xml).toHaveLength(1);
      expect(String(xml[0]?.['column1'])).toMatch(/^<q><id>1<\/id>.*<id>2000<\/id><\/q>$/);
    });
  });

  describe('a destination', () => {
    it('answers with how many rows its statement wrote, not those of a trigger', async () => {
      await sql('CREATE TABLE r (id INT)');
      await sql('CREATE TRIGGER log_q ON q AFTER INSERT, UPDATE AS INSERT r SELECT id FROM inserted UNION ALL SELECT 0 UNION ALL SELECT 0');
      expect(await send({ query: 'UPDATE q SET note = ${note} WHERE id > 1' }, { note: "O'Brien; --" })).toEqual({ status: 'SENT', content: '2' });
      expect(await sql('SELECT DISTINCT note FROM q WHERE id > 1')).toEqual([{ note: "O'Brien; --" }]);
    });

    it.each([
      ['OUTPUT', 'INSERT r (a) OUTPUT inserted.id VALUES (${a})'],
      ['SCOPE_IDENTITY', 'INSERT r (a) VALUES (${a}); SELECT SCOPE_IDENTITY() AS id'],
    ])('gives back the generated key with %s', async (_how, query) => {
      await sql('CREATE TABLE r (id INT IDENTITY(7, 1), a NVARCHAR(10))');
      const answer = await send({ query, returnGeneratedKeys: true }, { a: 'x' }) as { readonly content: string };
      expect(JSON.parse(answer.content)).toEqual([{ id: expect.toSatisfy((id) => Number(id) === 7) as unknown }]);
    });

    it.each([
      ['a duplicate key', 'INSERT q (id) VALUES (1)', 'duplicate key'],
      ['a missing table', 'INSERT missing (id) VALUES (1)', 'Invalid object name'],
      ['a missing column', 'UPDATE q SET missing = 1', 'Invalid column name'],
      ['NULL where none may be', 'UPDATE q SET done = NULL', 'NULL'],
      ['a text that is too long', "UPDATE q SET note = REPLICATE('x', 21)", 'truncated'],
      ['a text that is no number', "UPDATE q SET done = 0 WHERE id = 'x'", 'Conversion failed'],
      ['a syntax error', 'UPDATE q SETT done = 1', 'Incorrect syntax'],
      ['an error of a procedure', "THROW 50001, 'not on a Sunday', 1", 'not on a Sunday'],
    ])('CPI-DST-22: gives %s as the answer of the database', async (_what, query, reason) => {
      for (const useTransaction of [false, true]) {
        expect(await send({ query, useTransaction })).toEqual({ status: 'ERROR', content: '', answered: true, errorMessage: expect.stringContaining(reason) as string });
      }
      expect(await doneIds()).toEqual([]);
    });

    it('undoes all of a text in a transaction, and says so when a statement leaves one open', async () => {
      const both = "UPDATE q SET done = 1 WHERE id = 1; INSERT q (id) VALUES (2)";
      expect(await send({ query: both, useTransaction: true })).toMatchObject({ status: 'ERROR' });
      expect(await doneIds()).toEqual([]);
      expect(await send({ query: 'BEGIN TRANSACTION; UPDATE q SET done = 1' })).toMatchObject({ message: expect.stringContaining('did not end it') as string });
      expect(await doneIds()).toEqual([]);
    });

    it('refuses a name between quotes, which SQL Server would store as it stands', async () => {
      const { host, port, database, user, password } = config();
      const dispatcher = new DatabaseDispatcher({ vendor, host, port, database, username: user, password, useTransaction: false, returnGeneratedKeys: false, query: "UPDATE q SET note = '${note}'" });
      const deployed = await dispatcher.onDeploy();
      expect(!deployed.ok && deployed.error.message).toContain('leave the quotes out');
      expect((await admin.query("SELECT '@p1' AS a", ['x'])).ok).toBe(false);
    });
  });

  describe('time limits and lost connections', () => {
    // WAITFOR counts the server's own ticks (sys.dm_os_sys_info), which can run too fast in CI: 8 seconds were once over in half a second (#929).
    it.each([
      ['a statement', "WAITFOR DELAY '01:00:00'; UPDATE q SET done = 1"],
      ['a statement with a parameter', "WAITFOR DELAY '01:00:00'; UPDATE q SET done = 1 WHERE id <> @p1"],
    ])('stops %s over its limit, and it does not take effect', async (_what, statement) => {
      const result = await limited.query(statement, statement.includes('@p1') ? [9] : []);
      expect(result.ok ? 'done' : result.error.message).toContain('stopped after 1.5 seconds');
      expect(await sql("SELECT session_id FROM sys.dm_exec_requests WHERE wait_type = 'WAITFOR'")).toEqual([]);
      expect(await doneIds()).toEqual([]);
      expect((await limited.query('SELECT 1 AS one', [])).ok).toBe(true);
    });

    // The confirmation comes after the rows that are on their way (some MB), so on a busy machine it can take over 5 seconds (#935).
    it.each(['query', 'queryReadOnly'] as const)('stops a result of %s that keeps coming, and says so if the server did not confirm it', async (method) => {
      const result = await limited[method](WITHOUT_END, []);
      expect([STOPPED, NOT_CONFIRMED]).toContain(!result.ok && result.error.message);
      expect((await limited.query('SELECT 1 AS one', [])).ok).toBe(true);
    });

    it('says that a statement may still take effect when the server does not confirm the stop, and goes on with another connection', async () => {
      const relay = await startMutingRelay(config(), 100_000);
      const pool = new SqlServerPool();
      try {
        await open(pool, { ...config(), host: 'localhost', port: relay.port, maxConnections: 1, statementTimeoutMs: STATEMENT_TIMEOUT_MS });
        const result = await pool.query(WITHOUT_END, []);
        expect(!result.ok && result.error.message).toBe(NOT_CONFIRMED);
        expect(relay.muted()).toBe(1);
        expect(await sql('SELECT 1 AS one', [], pool)).toEqual([{ one: 1 }]);
      } finally {
        await pool.destroy();
        await relay.close();
      }
    });

    it('stops a statement that waits for a row, and rolls its transaction back', async () => {
      const held = await admin.transaction(async (tx) => {
        await tx.query('UPDATE q SET done = 1 WHERE id = 3', []);
        return limited.transaction(async (other) => {
          await other.query('UPDATE q SET done = 1 WHERE id = 1', []);
          await other.query('UPDATE q SET done = 1 WHERE id = 3', []);
        });
      });
      expect(held.ok && !held.value.ok && held.value.error.message).toContain('lock');
      expect(await doneIds()).toEqual([3]);
    });

    it('opens another connection in place of one that the server ended', async () => {
      const id = async (): Promise<unknown> => (await sql('SELECT @@SPID AS id', [], limited))[0]?.['id'];
      const lost = await limited.transaction(async (tx) => {
        await sql(`KILL ${String((await tx.query('SELECT @@SPID AS id', [])).rows[0]?.['id'])}`);
        await tx.query('UPDATE q SET done = 1', []);
      });
      expect(lost.ok).toBe(false);
      expect(await doneIds()).toEqual([]);

      const idle = await id();
      expect(idle).toEqual(expect.any(Number));
      await sql(`KILL ${String(idle)}`);
      expect((await limited.query('SELECT 1 AS one', [])).ok).toBe(true);
    });

    it('runs nothing outside a transaction that an error ended', async () => {
      const result = await limited.transaction(async (tx) => {
        await tx.query('UPDATE q SET done = 1 WHERE id = 1', []);
        await tx.query("UPDATE q SET done = 1 WHERE id = 'x'", []).catch(() => undefined);
        await tx.query('UPDATE q SET done = 1 WHERE id = 2', []);
      });
      expect(!result.ok && result.error.message).toContain('ended the transaction');
      expect(await doneIds()).toEqual([]);
    });

    it('gives the connection back as new', async () => {
      await sql("CREATE TABLE #t (a INT); SET LANGUAGE French; SET ROWCOUNT 1", [], limited);
      expect(await sql("SELECT OBJECT_ID('tempdb..#t') AS t, @@LANGUAGE AS l UNION ALL SELECT 1, 'x'", [], limited)).toEqual([{ t: null, l: 'us_english' }, { t: 1, l: 'x' }]);
    });
  });

  describe('a read that cannot write', () => {
    it.each([
      'UPDATE q SET done = 1', 'COMMIT; UPDATE q SET done = 1', 'SELECT 1 AS a; UPDATE q SET done = 1', 'SELECT 1 AS a UPDATE q SET done = 1', "EXEC ('UPDATE q SET done = 1')",
      'UPDATE q SET done = 1 OUTPUT inserted.id', 'SELECT * INTO r FROM q', 'WITH x AS (SELECT * FROM q) UPDATE x SET done = 1', 'ROLLBACK; BEGIN TRANSACTION; UPDATE q SET done = 1; COMMIT',
    ])('refuses %s', async (query) => {
      expect((await limited.queryReadOnly(query, [])).ok).toBe(false);
      expect((await limited.firstReadOnly(query, 10)).ok).toBe(false);
      expect(await doneIds()).toEqual([]);
      expect(await sql("SELECT OBJECT_ID('r') AS r")).toEqual([{ r: null }]);
    });

    it.each(["EXEC ('SELECT 1 AS a')", 'SELECT 1 AS a; SELECT 2 AS b', 'DECLARE @a INT = 1; SELECT @a AS a', 'SELECT id FROM q FOR JSON PATH', "SELECT id FROM q FOR XML PATH('')"])('says that it takes one SELECT, for %s', async (query) => {
      const result = await limited.queryReadOnly(query, []);
      expect(!result.ok && result.error.message).toContain('takes one SELECT');
    });

    it('changes nothing that a SELECT or a procedure could, and says that it takes one SELECT', async () => {
      await sql('CREATE SEQUENCE numbers START WITH 1');
      await sql('CREATE PROCEDURE taken AS SELECT NEXT VALUE FOR numbers AS n');
      const refused = ['SELECT NEXT VALUE FOR numbers AS n', 'SELECT NEXT /**/ VALUE FOR numbers AS n FROM q', 'EXEC taken', 'taken', '[taken]', "SELECT * FROM OPENQUERY(other, 'DELETE t')", "SELECT * FROM OPENROWSET('MSOLEDBSQL', 'x', 'DELETE t')"];
      for (const query of refused) {
        const result = await limited.queryReadOnly(query, []);
        expect(!result.ok && result.error.message, query).toContain('takes one SELECT');
      }
      expect(await sql("SELECT CAST(current_value AS int) AS n FROM sys.sequences WHERE name = 'numbers'")).toEqual([{ n: 1 }]);
      const named = await limited.queryReadOnly(";WITH x AS (SELECT 'next value for' AS [next value for], 1 AS [openquery (]) SELECT * FROM x", []);
      expect(named.ok && named.value.rows).toEqual([{ 'next value for': 'next value for', 'openquery (': 1 }]);
    });

    it('reads FOR JSON and FOR XML in a subquery, and says what else is wrong with a query', async () => {
      const result = await limited.queryReadOnly("SELECT (SELECT id FROM q WHERE id < @p1 FOR JSON PATH) AS j, (SELECT id FROM q WHERE id = 1 FOR XML PATH('')) AS x", [3]);
      expect(result.ok && result.value.rows).toEqual([{ j: '[{"id":1},{"id":2}]', x: '<id>1</id>' }]);
      const wrong = await limited.queryReadOnly('SELECT missing FROM q', []);
      expect(!wrong.ok && wrong.error.message).toContain('Invalid column name');
    });

    it('reads a result of any length, with parameters', async () => {
      await fill(2_500);
      const result = await limited.queryReadOnly('SELECT id, note FROM q WHERE id > @p1 AND done = @p2 ORDER BY id', [100, false]);
      expect(result.ok && [result.value.rowCount, result.value.rows[0], result.value.rows.at(-1)]).toEqual([2_400, { id: 101, note: null }, { id: 2_500, note: null }]);
    });
  });

  describe('the lock of a poll', () => {
    beforeEach(async () => {
      await sql('CREATE TABLE r (id INT PRIMARY KEY, qid INT)');
      await sql('INSERT r SELECT id, id FROM q WHERE id < 3');
      await sql('CREATE VIEW v AS SELECT q.id, r.qid FROM q LEFT JOIN r ON r.qid = q.id');
    });

    it.each([
      ['a table', 'SELECT * FROM q', 'q=3'],
      ['its first rows', 'SELECT TOP 2 * FROM q ORDER BY id', 'q=2'],
      ['a join', 'SELECT q.id FROM q LEFT JOIN r ON r.qid = q.id', 'q=3 r=2'],
      ['a view', 'SELECT * FROM v', 'q=3 r=2'],
      ['a WITH query', 'WITH w AS (SELECT id FROM q) SELECT * FROM w', 'q=3'],
      ['a query in FROM', 'SELECT * FROM (SELECT TOP 5 id FROM q ORDER BY id) x', 'q=3'],
      ['a UNION', 'SELECT id FROM q UNION ALL SELECT id FROM r', 'q=3 r=2'],
      ['a recursive WITH query', 'WITH w AS (SELECT id FROM q WHERE id = 1 UNION ALL SELECT q.id FROM w JOIN q ON q.id = w.id + 1) SELECT id FROM w', 'q=3'],
      ['groups', 'SELECT done, count(*) AS n FROM q GROUP BY done', 'q=3'],
      ['a sample', 'SELECT * FROM q AS s TABLESAMPLE (100 PERCENT) REPEATABLE (1)', 'q=3'],
      ['an APPLY', "SELECT q.id FROM q CROSS APPLY STRING_SPLIT('a,b', ',') s", 'q=3'],
      ['an own hint', 'SELECT * FROM q WITH (INDEX(1), READPAST)', 'q=3'],
      ['an own hint without WITH', 'SELECT * FROM q (REPEATABLEREAD)', 'q=3'],
      ['a VALUES beside a table', 'SELECT q.id FROM (VALUES (1), (2)) w (id) JOIN q ON q.id = w.id CROSS APPLY (VALUES (q.id), (q.done)) x (v)', 'q=2'],
      ['a function without arguments beside a table', 'SELECT q.id FROM q CROSS JOIN sys.fn_helpcollations() c WHERE q.id = 1', 'q=1'],
      ['a WINDOW', 'SELECT sum(id) OVER w AS n FROM q WINDOW w AS (ORDER BY id)', 'q=3'],
      ['a PIVOT', 'SELECT * FROM (SELECT id, done FROM q) s PIVOT (max(id) FOR done IN ([0], [1])) p', 'q=3'],
      ['a join in parentheses', 'SELECT q.id FROM (q JOIN r ON r.qid = q.id)', 'q=2 r=2'],
    ])('holds the rows of %s, and only its own', async (_what, query, held) => {
      expect(unheldRowsReason(query, vendor)).toBeNull();
      const locked = await admin.transaction(async (tx) => {
        expect((await tx.first(appendLockClause(query, vendor), 1_000)).length).toBeGreaterThan(0);
        return tx.query(`SELECT o.name, count(*) AS n FROM sys.dm_tran_locks l JOIN sys.partitions p ON p.hobt_id = l.resource_associated_entity_id JOIN sys.objects o ON o.object_id = p.object_id
          WHERE l.request_session_id = @@SPID AND l.resource_type = 'KEY' AND l.request_mode = 'U' GROUP BY o.name ORDER BY o.name`, []);
      });
      if (!locked.ok) throw locked.error;
      expect(locked.value.rows.map((row) => `${String(row['name'])}=${String(row['n'])}`).join(' ')).toBe(held);
      expect((await admin.scanReadOnly(withoutLocks(appendLockClause(query, vendor), vendor), async (parts) => { for await (const part of parts) return part.length; return 0; })).ok).toBe(true);
    });

    it('gives each row to one of two sources', async () => {
      await fill(40);
      const first = await start({ selectQuery: `SELECT TOP 5 id FROM q WHERE done = 0 ORDER BY id`, updateQuery: mark });
      const second = await start({ selectQuery: `SELECT TOP 5 id FROM q WHERE done = 0 ORDER BY id`, updateQuery: mark });
      await expect.poll(async () => (await doneIds()).length).toBe(40);
      expect([...ids(first), ...ids(second)].map(Number).sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    });

    it('goes past the rows that another source holds with a READPAST of its own', async () => {
      const release = gate();
      const own = 'SELECT TOP 1 id FROM q WITH (UPDLOCK, READPAST, ROWLOCK) WHERE done = 0 ORDER BY id';
      const first = await start({ selectQuery: own, updateQuery: mark }, () => release.opened);
      await expect.poll(() => first.rows.length).toBe(1);
      const second = await start({ selectQuery: own, updateQuery: mark });
      await expect.poll(doneIds).toEqual([2, 3]);
      release.open();
      await expect.poll(doneIds).toEqual([1, 2, 3]);
      expect(ids(first)).toEqual([1]);
      expect(ids(second)).toEqual([2, 3]);
    });
  });

  describe('a source that marks each row', () => {
    it('reads and locks only the rows it sends', async () => {
      await fill(1_500);
      const first = gate();
      const source = await start({ selectQuery: waiting, updateQuery: mark }, () => first.opened);
      await expect.poll(() => source.rows.length).toBe(1);
      const free = await sql('SELECT id FROM q WITH (UPDLOCK, READPAST, ROWLOCK) WHERE done = 0 ORDER BY id');
      expect(free.map((row) => row['id'])).toEqual(Array.from({ length: 500 }, (_, i) => i + 1_001));
      const stopped = source.receiver.onStop();
      first.open();
      await stopped;
      expect(await doneIds()).toEqual([1]);
      expect(source.log.errors).toEqual([]);
    });

    it('sends all rows of a function that reads more than one poll takes', async () => {
      await fill(3_000);
      await sql(`CREATE OR ALTER FUNCTION all_due() RETURNS @due TABLE (id INT, urgent BIT) AS
        BEGIN INSERT @due SELECT id, CASE WHEN id > 2990 THEN 1 ELSE 0 END FROM q WHERE done = 0; RETURN END`);
      const source = await start({ selectQuery: 'SELECT id FROM dbo.all_due() WHERE urgent = 1 ORDER BY id', updateQuery: 'UPDATE q SET done = 1 WHERE id = ${id}' });
      await expect.poll(async () => (await doneIds()).length).toBe(10);
      expect(ids(source)).toEqual(Array.from({ length: 10 }, (_, i) => i + 2_991));
    });

    it('sends a correction that waited for the lock of the poll, of a row that could not be marked before', async () => {
      await sql("ALTER TABLE q ADD CONSTRAINT two_waits CHECK (id <> 2 OR done = 0 OR ISNULL(note, '') = 'right')");
      const four = gate();
      const source = await start({ selectQuery: 'SELECT id, note FROM q WHERE done = 0 ORDER BY id', updateQuery: mark }, async (row) => { if (row['id'] === 4) await four.opened; });
      await expect.poll(doneIds).toEqual([1, 3]);
      await sql('INSERT q (id) VALUES (4)');
      await expect.poll(() => source.rows.length).toBe(4);
      const corrected = sql("UPDATE q SET note = 'right' WHERE id = 2");
      await expect.poll(() => sql('SELECT session_id FROM sys.dm_exec_requests WHERE blocking_session_id <> 0 AND database_id = DB_ID()')).toHaveLength(1);
      four.open();
      await corrected;
      await expect.poll(doneIds).toEqual([1, 2, 3, 4]);
      expect(source.rows.slice(4)).toEqual([{ id: 2, note: 'right' }]);
    });

    it.each([
      ['only reads', 'SELECT id, note FROM q WHERE done = 0 AND id < 3 ORDER BY id'],
      ['may write', 'EXEC due_orders'],
    ])('sends a correction that waited for the lock of a poll that lost its connection, and the other row once, for a query that %s (#849)', async (_what, selectQuery) => {
      await sql('CREATE OR ALTER PROCEDURE due_orders AS SELECT id, note FROM q WITH (UPDLOCK) WHERE done = 0 AND id < 3 ORDER BY id');
      const second = gate();
      const source = await start({ selectQuery, updateQuery: mark }, async (row) => { if (row['id'] === 2) await second.opened; });
      await expect.poll(() => source.rows.length).toBe(2);
      const corrected = sql("UPDATE q SET note = 'right' WHERE id = 1");
      const holders = (): Promise<readonly Record<string, unknown>[]> => sql('SELECT blocking_session_id AS id FROM sys.dm_exec_requests WHERE blocking_session_id <> 0 AND database_id = DB_ID()');
      await expect.poll(holders).toHaveLength(1);
      await sql(`KILL ${String((await holders())[0]?.['id'])}`);
      second.open();
      await corrected;

      await expect.poll(doneIds).toEqual([1, 2]);
      expect(source.rows).toEqual([{ id: 1, note: null }, { id: 2, note: null }, { id: 1, note: 'right' }]);
    });

    const THROWS_FOR_TWO = "CREATE TRIGGER no_two ON q AFTER UPDATE AS IF EXISTS (SELECT * FROM inserted WHERE id = 2 AND done = 1) THROW 50001, 'not two', 1";

    it.each([
      ['only reads', 'SELECT id, note FROM q WHERE done = 0 ORDER BY id'],
      ['may write', 'EXEC due_orders'],
    ])('sends a correction that waited for the lock of a poll whose next row ended its transaction, for a query that %s (#849)', async (_what, selectQuery) => {
      await sql('CREATE OR ALTER PROCEDURE due_orders AS SELECT id, note FROM q WITH (UPDLOCK) WHERE done = 0 ORDER BY id');
      await sql(THROWS_FOR_TWO);
      const second = gate();
      const source = await start({ selectQuery, updateQuery: mark }, async (row) => { if (row['id'] === 2) await second.opened; });
      await expect.poll(() => source.rows.length).toBe(2);
      const corrected = sql("UPDATE q SET note = 'right' WHERE id = 1");
      await expect.poll(() => sql('SELECT session_id FROM sys.dm_exec_requests WHERE blocking_session_id <> 0 AND database_id = DB_ID()')).toHaveLength(1);
      second.open();
      await corrected;

      await expect.poll(doneIds).toEqual([1, 3]);
      expect(source.rows.filter((row) => row['id'] === 1)).toEqual([{ id: 1, note: null }, { id: 1, note: 'right' }]);
      expect(ids(source).filter((id) => id !== 1)).toEqual([2, 3]);
    });

    it.each([
      ['only reads', 'SELECT id, note FROM q WHERE done = 0 AND id < 3 ORDER BY id'],
      ['may write', 'EXEC due_orders'],
    ])('sends a correction that won a deadlock against the poll, and the other row once, for a query that %s (#849)', async (_what, selectQuery) => {
      await sql('CREATE OR ALTER PROCEDURE due_orders AS SELECT id, note FROM q WITH (UPDLOCK) WHERE done = 0 AND id < 3 ORDER BY id');
      await sql('CREATE TABLE r (id INT PRIMARY KEY, n INT)');
      await sql('INSERT r VALUES (1, 0)');
      const second = gate();
      const updateQuery = 'UPDATE r SET n = n + 1 WHERE ${id} = 2; UPDATE q SET done = 1 WHERE id = ${id}';
      const source = await start({ selectQuery, updateQuery }, async (row) => { if (row['id'] === 2) await second.opened; });
      await expect.poll(() => source.rows.length).toBe(2);
      const corrected = sql("SET DEADLOCK_PRIORITY HIGH; BEGIN TRAN; UPDATE r SET n = 10; UPDATE q SET note = 'right' WHERE id = 1; COMMIT");
      await expect.poll(() => sql('SELECT session_id FROM sys.dm_exec_requests WHERE blocking_session_id <> 0 AND database_id = DB_ID()')).toHaveLength(1);
      second.open();
      await corrected;

      await expect.poll(doneIds).toEqual([1, 2]);
      expect(source.rows).toEqual([{ id: 1, note: null }, { id: 2, note: null }, { id: 1, note: 'right' }]);
    });

    const writesAndSkips = 'UPDATE TOP (100) q WITH (ROWLOCK, READPAST) SET note = NULL OUTPUT inserted.id WHERE done = 0';

    it('does not send rows twice that are still held during the poll at once, for a statement with READPAST that writes (#912)', async () => {
      const pool = new SqlServerPool();
      const transaction = pool.transaction.bind(pool);
      const free = gate();
      let polls = 0;
      let holding: Promise<unknown> = Promise.resolve();
      pool.transaction = async (fn) => {
        polls += 1;
        if (polls === 1) {
          const lost = await transaction(async (tx) => { await fn(tx); throw new Error('Connection terminated unexpectedly'); });
          await new Promise<void>((held) => {
            holding = admin.transaction(async (tx) => { await tx.query('UPDATE q SET note = NULL', []); held(); await free.opened; });
          });
          return lost;
        }
        const result = await transaction(fn);
        free.open();
        await holding;
        return result;
      };
      const source = await start({ selectQuery: writesAndSkips, updateQuery: mark }, undefined, pool);
      await expect.poll(doneIds).toEqual([1, 2, 3]);

      expect(ids(source)).toEqual([1, 2, 3]);
      expect(polls).toBeGreaterThan(2);
    });

    it('sends a row again that was put back after a commit whose answer was lost, for a statement with READPAST that writes (#849)', async () => {
      const pool = losingOneAnswer(new SqlServerPool());
      const nextPoll = pollAfterLoss(pool);
      const source = await start({ selectQuery: writesAndSkips, updateQuery: mark }, undefined, pool);
      await nextPoll();
      await sql('UPDATE q SET done = 0 WHERE id = 1');
      await expect.poll(doneIds).toEqual([1, 2, 3]);

      expect(ids(source)).toEqual([1, 2, 3, 1]);
      expect(source.log.errors.map(({ msg }) => msg)).toEqual(['Database poll transaction failed']);
    });

    it('sends a correction of a row whose mark ended the transaction, though its procedure cannot be asked again (#881)', async () => {
      await sql('ALTER TABLE q ADD version ROWVERSION');
      await sql('CREATE OR ALTER PROCEDURE due_orders AS SELECT id, note, version FROM q WITH (UPDLOCK) WHERE done = 0 ORDER BY id');
      await sql("CREATE TRIGGER no_two ON q AFTER UPDATE AS IF EXISTS (SELECT * FROM inserted WHERE id = 2 AND done = 1 AND ISNULL(note, '') <> 'right') THROW 50001, 'not two', 1");
      const four = gate();
      const source = await start(
        { selectQuery: 'EXEC due_orders', updateQuery: 'UPDATE q SET done = 1 WHERE id = ${id} AND version = ${version}', compareColumns: 'id, version' },
        async (row) => { if (row['id'] === 4) await four.opened; },
      );
      await expect.poll(doneIds).toEqual([1, 3]);
      await sql('INSERT q (id) VALUES (4)');
      await expect.poll(() => source.rows.length).toBe(4);
      const corrected = sql("UPDATE q SET note = 'right' WHERE id = 2");
      await expect.poll(() => sql('SELECT session_id FROM sys.dm_exec_requests WHERE blocking_session_id <> 0 AND database_id = DB_ID()')).toHaveLength(1);
      four.open();
      await corrected;

      await expect.poll(doneIds).toEqual([1, 2, 3, 4]);
      expect(source.rows.map(({ id, note }) => ({ id, note }))).toEqual([{ id: 1, note: null }, { id: 2, note: null }, { id: 3, note: null }, { id: 4, note: null }, { id: 2, note: 'right' }]);
      expect(source.log.errors.filter(({ msg }) => msg.startsWith('updateQuery marked no row'))).toHaveLength(1);
    });

    it('marks each row without a word when the session counts no rows (#881)', async () => {
      await sql('ALTER TABLE q ADD version ROWVERSION');
      await sql('CREATE OR ALTER PROCEDURE due_orders AS SELECT id, version FROM q WITH (UPDLOCK) WHERE done = 0 ORDER BY id');
      const source = await start({ selectQuery: 'SET NOCOUNT ON; EXEC due_orders', updateQuery: 'UPDATE q SET done = 1 WHERE id = ${id} AND version = ${version}', compareColumns: 'id, version' });
      await expect.poll(doneIds).toEqual([1, 2, 3]);
      expect(ids(source)).toEqual([1, 2, 3]);
      expect(source.log.warnings.filter(({ msg }) => msg.startsWith('updateQuery marked no row'))).toEqual([]);
    });

    it('does not mark a row whose text was corrected in its case, its accent or a space at its end, by the comparison in the reference (#881)', async () => {
      await sql("UPDATE q SET note = CASE id WHEN 1 THEN 'Smith' WHEN 2 THEN 'Muller' ELSE 'Jones' END; INSERT q (id) VALUES (4)");
      const exact = (value: string): string => `CAST(CAST(${value} AS nvarchar(max)) AS varbinary(max))`;
      const updateQuery = `UPDATE q SET done = 1 WHERE id = \${id} AND EXISTS (SELECT ${exact('note')} INTERSECT SELECT ${exact('${note}')})`;
      const corrected: Record<string, string> = { Smith: 'SMITH', Jones: 'Jones ', Muller: 'M\u00fcller' };
      // The source's own transaction holds the lock, so the query must not take one: it reads what was there before.
      const source = await start({ selectQuery: 'SELECT id, note FROM q WITH (NOLOCK) WHERE done = 0 ORDER BY id', updateQuery, compareColumns: 'id, note' }, async (row) => {
        const next = corrected[String(row['note'])];
        if (next !== undefined) await sql(`UPDATE q SET note = N'${next}' WHERE id = ${String(row['id'])}`);
      });
      await expect.poll(doneIds).toEqual([1, 2, 3, 4]);
      expect(source.rows.map(({ note }) => note).sort()).toEqual(['Muller', 'M\u00fcller', 'SMITH', 'Smith', 'Jones', 'Jones ', null].sort());
    });

    it.each([waiting, 'EXEC due_orders'])('goes on when several rows end their transaction, for %s', async (selectQuery) => {
      await fill(8);
      await sql('CREATE OR ALTER PROCEDURE due_orders AS SELECT id FROM q WITH (UPDLOCK) WHERE done = 0 ORDER BY id');
      await sql(THROWS_FOR_TWO.replace('id = 2', 'id < 5'));
      const source = await start({ selectQuery, updateQuery: mark });
      await expect.poll(doneIds).toEqual([5, 6, 7, 8]);
      await sql('INSERT q (id) VALUES (9)');
      await expect.poll(doneIds).toEqual([5, 6, 7, 8, 9]);
      expect(ids(source)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    });

    it.each([
      ['a value that does not convert', "ALTER TABLE q ADD bad AS CASE WHEN id = 2 THEN 'x' ELSE '1' END", "UPDATE q SET done = 1 WHERE id = ${id} AND CAST(CASE WHEN id = ${id} THEN bad ELSE '1' END AS INT) = 1"],
      ['a trigger that raises an error', "CREATE TRIGGER no_two ON q AFTER UPDATE AS IF EXISTS (SELECT * FROM inserted WHERE id = 2) THROW 50001, 'not two', 1", mark],
      ['a constraint', 'ALTER TABLE q ADD CONSTRAINT two_waits CHECK (id <> 2 OR done = 0)', mark],
    ])('marks the other rows when one meets %s, and sends none twice', async (_what, setup, updateQuery) => {
      await sql(setup);
      const source = await start({ selectQuery: waiting, updateQuery });
      await expect.poll(doneIds).toEqual([1, 3]);
      const failures = (): number => source.log.errors.filter((e) => e.msg.includes('UPDATE failed')).length;
      const before = failures();
      await expect.poll(failures).toBeGreaterThan(before + 2);
      await sql('INSERT q (id) VALUES (4)');
      await expect.poll(doneIds).toEqual([1, 3, 4]);
      expect(ids(source)).toEqual([1, 2, 3, 4]);
    });

    it('sends the rows that a statement marks itself, or a procedure returns, all of them', async () => {
      await fill(1_200);
      const dequeue = await start({ selectQuery: 'UPDATE q SET done = 1 OUTPUT inserted.id WHERE done = 0' });
      await expect.poll(() => dequeue.rows.length).toBe(1_200);
      await stopSource(dequeue);
      await sql('CREATE OR ALTER PROCEDURE due AS BEGIN SET NOCOUNT ON; DECLARE @n TABLE (id INT); UPDATE q SET done = 0 OUTPUT inserted.id INTO @n WHERE done = 1 AND id < 4; SELECT id FROM @n ORDER BY id; SELECT 0 AS other END');
      const procedure = await start({ selectQuery: 'EXEC due' });
      await expect.poll(() => procedure.rows.length).toBe(3);
      expect(procedure.rows).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    });
  });

  describe('a source that marks all rows once', () => {
    const once = { selectQuery: waiting, updateQuery: 'UPDATE q SET done = 1 WHERE done = 0', updateMode: 'ONCE' as const };

    it('sends all rows first, and marks none after a stop in mid-poll', async () => {
      await fill(2_500);
      const reached = gate();
      const go = gate();
      const first = await start(once, async (row) => {
        if (row['id'] !== 1_200) return;
        reached.open();
        await go.opened;
      });
      await reached.opened;
      const stop = first.receiver.onStop();
      go.open();
      await stop;
      expect(first.rows).toHaveLength(1_200);
      expect(await doneIds()).toEqual([]);

      const second = await start(once);
      await expect.poll(async () => (await doneIds()).length).toBe(2_500);
      expect(second.rows).toHaveLength(2_500);
    });

    it('leaves a row that came meanwhile unmarked, and sends one that changed again, where the database keeps versions', async () => {
      await sql(`ALTER DATABASE ${DATABASE} SET ALLOW_SNAPSHOT_ISOLATION ON`, [], master);
      try {
        let changed = false;
        const source = await start({ ...once, selectQuery: 'SELECT id, note FROM q WHERE done = 0 ORDER BY id' }, async () => {
          if (changed) return;
          changed = true;
          await sql("INSERT q (id) VALUES (4); UPDATE q SET note = 'new' WHERE id = 2");
        });
        await expect.poll(doneIds).toEqual([1, 2, 3, 4]);
        expect(source.rows).toEqual([1, 2, 3].map((id) => ({ id, note: null })).concat([{ id: 2, note: 'new' as unknown as null }, { id: 4, note: null }]));
      } finally {
        for (const source of sources) await stopSource(source);
        await sql(`ALTER DATABASE ${DATABASE} SET ALLOW_SNAPSHOT_ISOLATION OFF`, [], master);
      }
    });
  });

  describe('TLS', () => {
    const connect = async (of: Partial<PoolConfig>): Promise<{ readonly ok: boolean; readonly text: string }> => {
      const pool = new SqlServerPool();
      const created = await pool.create({ ...requireSqlServer(), tls: true, ...of });
      const encrypted = created.ok ? await pool.query('SELECT encrypt_option AS e FROM sys.dm_exec_connections WHERE session_id = @@SPID', []) : created;
      await pool.destroy();
      return { ok: encrypted.ok, text: encrypted.ok ? String(encrypted.value.rows[0]?.['e']) : encrypted.error.message };
    };

    it('takes only a certificate of a known authority that is for this host', async () => {
      expect(await connect({ host: 'localhost' })).toEqual({ ok: false, text: expect.stringContaining('self-signed certificate') as string });

      const [cert] = await sql("SELECT BulkColumn AS pem FROM OPENROWSET(BULK '/var/opt/mssql/tls/cert.pem', SINGLE_CLOB) f");
      const before = tls.getCACertificates('default');
      tls.setDefaultCACertificates([...before, String(cert?.['pem'])]);
      try {
        expect(await connect({ host: 'localhost' })).toEqual({ ok: true, text: 'TRUE' });
        expect(await connect({ host: '127.0.0.1' })).toEqual({ ok: false, text: expect.stringContaining('does not match certificate') as string });
      } finally {
        tls.setDefaultCACertificates(before);
      }
    });

    it('says what is wrong with a login or a database', async () => {
      expect(await connect({ tls: false, password: 'wrong' })).toEqual({ ok: false, text: expect.stringContaining('Login failed') as string });
      expect(await connect({ tls: false, database: 'missing' })).toEqual({ ok: false, text: expect.stringContaining('missing') as string });
      expect(await connect({ tls: false, user: 'HOSPITAL\\mirth' })).toEqual({ ok: false, text: expect.stringContaining('Windows login') as string });
    });
  });
});
