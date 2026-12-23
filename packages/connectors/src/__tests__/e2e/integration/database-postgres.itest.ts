import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { ConnectionPool } from '../../../index.js';
import { gate, losingOneAnswer, openGates, startSource, stopSource, type RunningSource } from './database-source.js';
import { describeDb, requireDb } from './gates.js';

const TABLE = 'itest_db_source';

describeDb('DATABASE source (real PostgreSQL)', () => {
  const pool = new ConnectionPool();
  let sources: RunningSource[] = [];
  const zone = process.env['TZ'];

  async function sql(text: string): Promise<readonly Record<string, unknown>[]> {
    const result = await pool.query(text, []);
    if (!result.ok) throw result.error;
    return result.value.rows;
  }

  async function start(...args: Parameters<typeof startSource> extends [unknown, ...infer Rest] ? Rest : never): Promise<RunningSource> {
    const source = await startSource(requireDb(), ...args);
    sources.push(source);
    return source;
  }

  async function doneIds(): Promise<readonly unknown[]> {
    return (await sql(`SELECT id FROM ${TABLE} WHERE done ORDER BY id`)).map((row) => row['id']);
  }

  beforeAll(async () => {
    const created = await pool.create(requireDb());
    if (!created.ok) throw created.error;
  });

  beforeEach(async () => {
    await sql(`DROP TABLE IF EXISTS ${TABLE}`);
  });

  afterEach(async () => {
    openGates();
    for (const source of sources) await stopSource(source);
    sources = [];
    if (zone === undefined) delete process.env['TZ'];
    else process.env['TZ'] = zone;
  });

  afterAll(async () => {
    await sql(`DROP TABLE IF EXISTS ${TABLE}`);
    await sql('DROP VIEW IF EXISTS itest_db_claimed');
    await sql('DROP FUNCTION IF EXISTS itest_db_due(int), itest_db_claim()');
    await pool.destroy();
  });

  it.each(['America/Los_Angeles', 'Asia/Tokyo', 'UTC'])('sends every value whole and unshifted with the server in %s', async (tz) => {
    process.env['TZ'] = tz;
    await sql(`CREATE TABLE ${TABLE} (
      d date, ts timestamp, tz timestamptz, ds date[], tss timestamp[], n numeric, ns numeric[], f float8, fs float8[],
      j json, jb jsonb, js jsonb[], i8 bigint, t time, forever timestamptz, iv interval, done boolean NOT NULL DEFAULT false)`);
    await sql(`INSERT INTO ${TABLE} VALUES (
      '2026-01-15', '2026-01-15 00:30:00.123456', '2026-01-15 00:30:00.123456+09', '{2026-01-15,NULL}', '{"2026-01-15 00:30:00.5"}',
      1.10, '{1.10,12345678901234567890.123}', 'NaN', '{1.5,Infinity}',
      '{"a":12345678901234567890,"b":1.5,"c":0.12345678901234567891,"d":"12345678901234567890"}', '[12345678901234567890, 7]',
      ARRAY['{"n":9007199254740993}'::jsonb], 9007199254740993, '00:30:00.123456', 'infinity', '1 day 02:00:00')`);

    const source = await start({ selectQuery: `SELECT * FROM ${TABLE} WHERE NOT done`, updateQuery: `UPDATE ${TABLE} SET done = true` });
    await expect.poll(() => source.rows.length).toBe(1);

    expect(source.rows[0]).toEqual({
      d: '2026-01-15',
      ts: '2026-01-15T00:30:00.123456',
      tz: '2026-01-14T15:30:00.123456Z',
      ds: ['2026-01-15', null],
      tss: ['2026-01-15T00:30:00.500'],
      n: '1.10',
      ns: ['1.10', '12345678901234567890.123'],
      f: 'NaN',
      fs: [1.5, 'Infinity'],
      j: { a: '12345678901234567890', b: 1.5, c: '0.12345678901234567891', d: '12345678901234567890' },
      jb: ['12345678901234567890', 7],
      js: [{ n: '9007199254740993' }],
      i8: '9007199254740993',
      t: '00:30:00.123456',
      forever: 'infinity',
      iv: { days: 1, hours: 2 },
      done: false,
    });
  });

  it('gives the mark statement the values the row has, so it finds the row by its time', async () => {
    process.env['TZ'] = 'America/Los_Angeles';
    await sql(`CREATE TABLE ${TABLE} (id int, d date, ts timestamp, tz timestamptz, ns numeric[], done boolean NOT NULL DEFAULT false)`);
    await sql(`INSERT INTO ${TABLE} VALUES (1, '2026-01-15', '2026-01-15 00:30:00.123456', '2026-01-15 00:30:00.654321+09', '{1.10,12345678901234567890.123}')`);

    await start({
      selectQuery: `SELECT * FROM ${TABLE} WHERE NOT done`,
      updateQuery: `UPDATE ${TABLE} SET done = true WHERE d = \${d} AND ts = \${ts} AND tz = \${tz} AND ns = \${ns}`,
    });

    await expect.poll(doneIds).toEqual([1]);
  });

  it('dispatches a row once when the statement that marks it fails, and marks it once it can', async () => {
    await sql(`CREATE TABLE ${TABLE} (id int, done boolean NOT NULL DEFAULT false, CONSTRAINT two_waits CHECK (id <> 2 OR NOT done))`);
    await sql(`INSERT INTO ${TABLE} (id) VALUES (1), (2), (3)`);

    const source = await start({
      selectQuery: `SELECT id FROM ${TABLE} WHERE NOT done ORDER BY id`,
      updateQuery: `UPDATE ${TABLE} SET done = true WHERE id = \${id}`,
    });
    await expect.poll(doneIds).toEqual([1, 3]);
    const failures = (): number => source.log.errors.filter((e) => e.msg.includes('UPDATE failed')).length;
    await expect.poll(failures).toBeGreaterThan(3);
    expect(source.rows.map((row) => row['id'])).toEqual([1, 2, 3]);

    await sql(`ALTER TABLE ${TABLE} DROP CONSTRAINT two_waits`);
    await expect.poll(doneIds).toEqual([1, 2, 3]);
    expect(source.rows.map((row) => row['id'])).toEqual([1, 2, 3]);
  });

  it('does not dispatch an unmarked row again after another transaction held it', async () => {
    await sql(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, done boolean NOT NULL DEFAULT false, CONSTRAINT two_waits CHECK (id <> 2 OR NOT done))`);
    await sql(`INSERT INTO ${TABLE} (id) VALUES (2), (3)`);
    const source = await start({
      // A read-only transaction refuses the inner lock, so the look-up has to leave that out as well.
      selectQuery: `SELECT id FROM ${TABLE} WHERE NOT done AND EXISTS (SELECT 1 FROM ${TABLE} AS any_row FOR KEY SHARE SKIP LOCKED) ORDER BY id`,
      updateQuery: `UPDATE ${TABLE} SET done = true WHERE id = \${id}`,
    });
    await expect.poll(doneIds).toEqual([3]);
    const failures = (): number => source.log.errors.filter((e) => e.msg.includes('UPDATE failed')).length;

    const held = await pool.transaction(async (tx) => {
      await tx.query(`SELECT id FROM ${TABLE} WHERE id = 2 FOR UPDATE`, []);
      // No poll that began before the lock still runs, and one that began after it has ended: both take row 3.
      for (const round of [1, 2]) {
        await sql(`UPDATE ${TABLE} SET done = false WHERE id = 3`);
        await expect.poll(() => source.rows.filter((row) => row['id'] === 3).length).toBe(round + 1);
        await expect.poll(doneIds).toEqual([3]);
      }
    });
    expect(held.ok).toBe(true);

    const before = failures();
    await expect.poll(failures).toBeGreaterThan(before + 1);
    expect(source.rows.filter((row) => row['id'] === 2)).toHaveLength(1);
  });

  it('claims the rows of a query that asks for a share lock', async () => {
    await sql(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, done boolean NOT NULL DEFAULT false)`);
    await sql(`INSERT INTO ${TABLE} (id) VALUES (1)`);
    const release = gate();
    const settings = {
      selectQuery: `SELECT id FROM ${TABLE} WHERE NOT done FOR SHARE`,
      updateQuery: `UPDATE ${TABLE} SET done = true WHERE id = \${id}`,
    };

    const first = await start(settings, () => release.opened);
    await expect.poll(() => first.rows.length).toBe(1);
    const second = await start(settings);
    const waiting = `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'FETCH %'`;
    await expect.poll(async () => second.rows.length + (await sql(waiting)).length).toBeGreaterThan(0);
    release.open();
    await expect.poll(doneIds).toEqual([1]);
    await stopSource(second);

    expect([...first.rows, ...second.rows]).toHaveLength(1);
  });

  it('takes no more rows once it is stopped, and marks the one it dispatched', async () => {
    await sql(`CREATE TABLE ${TABLE} (id int, done boolean NOT NULL DEFAULT false)`);
    await sql(`INSERT INTO ${TABLE} (id) VALUES (1), (2), (3)`);
    const release = gate();
    const source = await start({
      selectQuery: `SELECT id FROM ${TABLE} WHERE NOT done ORDER BY id`,
      updateQuery: `UPDATE ${TABLE} SET done = true WHERE id = \${id}`,
    }, () => release.opened);
    await expect.poll(() => source.rows.length).toBe(1);

    const stopped = source.receiver.onStop();
    release.open();
    await stopped;

    expect(source.rows.map((row) => row['id'])).toEqual([1]);
    expect(await doneIds()).toEqual([1]);
  });

  it('reports a statement over its limit as the server stopped it, so it has not taken effect', async () => {
    await sql(`CREATE TABLE ${TABLE} (id int)`);
    const limited = new ConnectionPool();
    expect((await limited.create({ ...requireDb(), statementTimeoutMs: 300 })).ok).toBe(true);
    try {
      const result = await limited.query(`INSERT INTO ${TABLE} SELECT 1 FROM pg_sleep(20)`, []);
      expect(!result.ok && result.error.message).toContain('canceling statement due to statement timeout');
      expect(await sql(`SELECT * FROM ${TABLE}`)).toEqual([]);
    } finally {
      await limited.destroy();
    }
  });

  describe('whose query returns more than one poll sends (#780)', () => {
    const waiting = `SELECT id FROM ${TABLE} WHERE NOT done ORDER BY id`;

    beforeEach(async () => {
      await sql(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, done boolean NOT NULL DEFAULT false)`);
      await sql(`INSERT INTO ${TABLE} (id) SELECT n FROM generate_series(1, 1500) AS n`);
    });

    it('reads and locks only the rows it sends', async () => {
      const first = gate();
      const source = await start({ selectQuery: waiting, updateQuery: `UPDATE ${TABLE} SET done = true WHERE id = \${id}` }, () => first.opened);
      await expect.poll(() => source.rows.length).toBe(1);

      const free = await sql(`${waiting} FOR UPDATE SKIP LOCKED`);
      expect(free.map((row) => row['id'])).toEqual(Array.from({ length: 500 }, (_, i) => i + 1001));

      const stopped = source.receiver.onStop();
      first.open();
      await stopped;
      expect(await doneIds()).toEqual([1]);
      expect(source.log.errors).toEqual([]);
    });

    it.each([
      ['an UPDATE', `UPDATE ${TABLE} SET done = true WHERE NOT done RETURNING id`],
      ['a WITH that holds one', `WITH taken AS (UPDATE ${TABLE} SET done = true WHERE NOT done RETURNING id) SELECT id FROM taken`],
    ])('sends every row of a query that marks them itself: %s', async (_what, selectQuery) => {
      const source = await start({ selectQuery, updateMode: 'NEVER' });

      await expect.poll(() => source.rows.length).toBe(1500);
      expect(await doneIds()).toHaveLength(1500);
    });

    it('sends every row of a function that marks them, which runs to its end for the first row', async () => {
      await sql(`CREATE OR REPLACE FUNCTION ${TABLE}_take() RETURNS SETOF int LANGUAGE sql AS 'UPDATE ${TABLE} SET done = true WHERE NOT done RETURNING id'`);
      try {
        const source = await start({ selectQuery: `SELECT * FROM ${TABLE}_take() AS id`, updateMode: 'NEVER' });
        await expect.poll(() => source.rows.length).toBe(1500);
      } finally {
        await sql(`DROP FUNCTION ${TABLE}_take()`);
      }
    });

    it('sends every row of a view that marks them, which its text does not say', async () => {
      await sql(`CREATE OR REPLACE FUNCTION ${TABLE}_take() RETURNS SETOF int LANGUAGE sql AS 'UPDATE ${TABLE} SET done = true WHERE NOT done RETURNING id'`);
      await sql(`CREATE OR REPLACE VIEW ${TABLE}_view AS SELECT ${TABLE}_take() AS id`);
      try {
        const source = await start({ selectQuery: `SELECT * FROM ${TABLE}_view`, updateMode: 'NEVER' });
        await expect.poll(() => source.rows.length).toBe(1500);
        expect(await doneIds()).toHaveLength(1500);
      } finally {
        await sql(`DROP VIEW ${TABLE}_view`);
        await sql(`DROP FUNCTION ${TABLE}_take()`);
      }
    });

    it('sends every row of a query with a function that marks the row', async () => {
      await sql(`CREATE OR REPLACE FUNCTION ${TABLE}_mark(n int) RETURNS int LANGUAGE plpgsql AS 'BEGIN UPDATE ${TABLE} SET done = true WHERE id = n; RETURN n; END'`);
      try {
        const source = await start({ selectQuery: `SELECT ${TABLE}_mark(id) AS id FROM ${TABLE} WHERE NOT done`, updateMode: 'NEVER' });
        await expect.poll(() => source.rows.length).toBe(1500);
        expect(await doneIds()).toHaveLength(1500);
      } finally {
        await sql(`DROP FUNCTION ${TABLE}_mark(int)`);
      }
    });

    it('sends the rows of a query that marks them itself also when it is stopped among them', async () => {
      const first = gate();
      const source = await start({ selectQuery: `UPDATE ${TABLE} SET done = true WHERE id <= 20 AND NOT done RETURNING id`, updateMode: 'NEVER' }, () => first.opened);
      await expect.poll(() => source.rows.length).toBe(1);

      const stopped = source.receiver.onStop();
      first.open();
      await stopped;

      expect(source.rows).toHaveLength(20);
    });

    it('does not send an unmarked row again that comes after the rows of the next poll', async () => {
      await sql(`DELETE FROM ${TABLE} WHERE id > 1`);
      await sql(`ALTER TABLE ${TABLE} ADD CONSTRAINT unmarkable CHECK (NOT (done AND id = 1))`);
      const release = gate();
      const source = await start({ selectQuery: `SELECT id FROM ${TABLE} WHERE NOT done ORDER BY id DESC`, updateQuery: `UPDATE ${TABLE} SET done = true WHERE id = \${id}` }, async (row) => { if (row['id'] !== 1) await release.opened; });
      await expect.poll(() => source.log.errors.length).toBeGreaterThan(0);

      await sql(`INSERT INTO ${TABLE} (id) SELECT n FROM generate_series(2, 1100) AS n`);
      await expect.poll(() => source.rows.map((row) => row['id'])).toEqual([1, 1100]);
      const stopped = source.receiver.onStop();
      release.open();
      await stopped;
      await sql(`DELETE FROM ${TABLE} WHERE id BETWEEN 2 AND 1099`);
      await sql(`ALTER TABLE ${TABLE} DROP CONSTRAINT unmarkable`);
      await source.receiver.onStart();
      await expect.poll(doneIds).toEqual([1, 1100]);

      expect(source.rows.map((row) => row['id'])).toEqual([1, 1100]);
    });
  });

  describe('that marks once per poll (#775)', () => {
    const once = { selectQuery: `SELECT id, name FROM ${TABLE} WHERE NOT done ORDER BY id`, updateQuery: `UPDATE ${TABLE} SET done = true WHERE NOT done`, updateMode: 'ONCE' as const };

    beforeEach(async () => {
      await sql(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, name text, done boolean NOT NULL DEFAULT false)`);
      await sql(`INSERT INTO ${TABLE} (id, name) SELECT n, 'row ' || n FROM generate_series(1, 1500) AS n`);
    });

    it('sends all rows before it marks them, and marks none that came or changed meanwhile without sending it', async () => {
      const source = await start(once, async (row) => {
        if (row['id'] !== 1200 || row['name'] !== 'row 1200') return;
        await sql(`INSERT INTO ${TABLE} (id, name) VALUES (2000, 'new')`);
        await sql(`UPDATE ${TABLE} SET name = 'changed' WHERE id = 1`);
      });

      await expect.poll(async () => (await doneIds()).length).toBe(1501);
      expect(source.rows).toHaveLength(1502);
      expect(source.rows.slice(1500)).toEqual([{ id: 1, name: 'changed' }, { id: 2000, name: 'new' }]);
      expect(source.log.errors).toEqual([]);
    });

    it('sends no row twice when the channel writes a column that the query does not return', async () => {
      await sql(`ALTER TABLE ${TABLE} ADD COLUMN ack timestamptz`);
      const source = await start(once, async (row) => { if (Number(row['id']) <= 3) await sql(`UPDATE ${TABLE} SET ack = clock_timestamp() WHERE id = ${String(row['id'])}`); });

      await expect.poll(async () => (await doneIds()).length).toBe(1500);
      expect(source.rows).toHaveLength(1500);
      expect(source.log.errors).toEqual([]);
    });

    it('is not cut off by a server that ends idle transactions', async () => {
      const name = 'itest_db_once';
      await sql(`DROP DATABASE IF EXISTS ${name}`);
      await sql(`CREATE DATABASE ${name}`);
      const other = { ...requireDb(), database: name };
      const direct = new ConnectionPool();
      try {
        await sql(`ALTER DATABASE ${name} SET idle_in_transaction_session_timeout = '100ms'`);
        const created = await direct.create(other);
        if (!created.ok) throw created.error;
        await direct.query('CREATE TABLE t (id int, done boolean NOT NULL DEFAULT false)', []);
        await direct.query('INSERT INTO t (id) VALUES (1)', []);
        const slow = gate();
        const source = await startSource(other, { selectQuery: 'SELECT id FROM t WHERE NOT done', updateQuery: 'UPDATE t SET done = true', updateMode: 'ONCE' }, () => slow.opened);
        sources.push(source);
        await expect.poll(() => source.rows.length).toBe(1);
        // Longer than the server lets a transaction idle.
        await direct.query('SELECT pg_sleep(0.5)', []);
        slow.open();
        await expect.poll(async () => { const r = await direct.query('SELECT done FROM t', []); return r.ok ? r.value.rows : r.error; }).toEqual([{ done: true }]);
        expect(source.log.errors).toEqual([]);
        await stopSource(source);
      } finally {
        await direct.destroy();
        await sql(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      }
    });

    it('refuses two statements in the query, of which a cursor would read only the first', async () => {
      const source = await start({ ...once, selectQuery: `SELECT 1 AS id; SELECT id FROM ${TABLE}` });
      await expect.poll(() => source.log.errors.length).toBeGreaterThan(0);
      expect(source.rows).toEqual([]);
      expect(await doneIds()).toEqual([]);
    });
  });

  describe('when the server ends a connection', () => {
    let lossy: ConnectionPool;

    beforeEach(async () => {
      lossy = new ConnectionPool();
      expect((await lossy.create(requireDb())).ok).toBe(true);
    });

    afterEach(async () => {
      await lossy.destroy();
    });

    const PID = 'SELECT pg_backend_pid() AS pid';

    async function end(pid: unknown): Promise<void> {
      await sql(`SELECT pg_terminate_backend(${String(pid)})`);
      await expect.poll(() => sql(`SELECT 1 FROM pg_stat_activity WHERE pid = ${String(pid)}`)).toEqual([]);
    }

    it('opens another in place of an idle one', async () => {
      const before = await lossy.query(PID, []);
      if (!before.ok) throw before.error;
      const pid = before.value.rows[0]?.['pid'];

      await end(pid);

      // The pool may hear of it after the server has ended it: a query until then fails.
      const next = async (): Promise<unknown> => {
        const after = await lossy.query(PID, []);
        return after.ok ? after.value.rows[0]?.['pid'] : pid;
      };
      await expect.poll(next).not.toBe(pid);
    });

    it.each([
      ['only reads', `SELECT id, note FROM ${TABLE} WHERE NOT done ORDER BY id`],
      ['may write', `SELECT id, note FROM ${TABLE} WHERE NOT done AND itest_db_due(id) ORDER BY id`],
    ])('sends a correction that waited for the lock of the poll, and the other row once, for a query that %s (#849)', async (_what, selectQuery) => {
      await sql(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, note text, done boolean NOT NULL DEFAULT false)`);
      await sql('CREATE OR REPLACE FUNCTION itest_db_due(id int) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$');
      await sql(`INSERT INTO ${TABLE} (id) VALUES (1), (2)`);
      const second = gate();
      const source = await start({ selectQuery, updateQuery: `UPDATE ${TABLE} SET done = true WHERE id = \${id}` }, async (row) => { if (row['id'] === 2) await second.opened; });
      await expect.poll(() => source.rows.length).toBe(2);
      const corrected = sql(`UPDATE ${TABLE} SET note = 'right' WHERE id = 1`);
      await expect.poll(() => sql("SELECT 1 AS waits FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).toHaveLength(1);
      const [holder] = await sql("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'");
      await end(holder?.['pid']);
      second.open();
      await corrected;

      await expect.poll(doneIds).toEqual([1, 2]);
      expect(source.rows).toEqual([{ id: 1, note: null }, { id: 2, note: null }, { id: 1, note: 'right' }]);
    });

    it('sends the rows of a query that writes what it returns twice rather than not at all, and then forgets them (#849)', async () => {
      await sql(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, taken timestamptz, done boolean NOT NULL DEFAULT false)`);
      await sql(`INSERT INTO ${TABLE} (id) VALUES (1), (2)`);
      const second = gate();
      const selectQuery = `UPDATE ${TABLE} SET taken = clock_timestamp() WHERE id IN (SELECT id FROM ${TABLE} WHERE NOT done ORDER BY id FOR UPDATE SKIP LOCKED) RETURNING id, taken`;
      const source = await start({ selectQuery, updateQuery: `UPDATE ${TABLE} SET done = true WHERE id = \${id}` }, async (row) => { if (row['id'] === 2) await second.opened; });
      await expect.poll(() => source.rows.length).toBe(2);
      const [holder] = await sql("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'");
      await end(holder?.['pid']);
      second.open();
      await expect.poll(doneIds).toEqual([1, 2]);
      await sql(`INSERT INTO ${TABLE} (id) VALUES (3)`);
      await expect.poll(doneIds).toEqual([1, 2, 3]);

      expect(source.rows.map((row) => row['id'])).toEqual([1, 2, 1, 2, 3]);
      expect(source.log.errors.map(({ msg }) => msg)).toEqual(['Database poll transaction failed']);
    });

    it('sends a row again that was corrected and then put back before the next interval (#849)', async () => {
      await sql(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, note text, done boolean NOT NULL DEFAULT false)`);
      await sql(`INSERT INTO ${TABLE} (id) VALUES (1), (2)`);
      const second = gate();
      const source = await start({ selectQuery: `SELECT id, note FROM ${TABLE} WHERE NOT done ORDER BY id`, updateQuery: `UPDATE ${TABLE} SET done = true WHERE id = \${id}`, pollingIntervalMs: 1_500 }, async (row) => { if (row['id'] === 2) await second.opened; });
      await expect.poll(() => source.rows.length).toBe(2);
      const corrected = sql(`UPDATE ${TABLE} SET note = 'B' WHERE id = 1`);
      await expect.poll(() => sql("SELECT 1 AS waits FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).toHaveLength(1);
      const [holder] = await sql("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'");
      await end(holder?.['pid']);
      second.open();
      await corrected;
      await expect.poll(doneIds).toEqual([1, 2]);
      await sql(`UPDATE ${TABLE} SET note = NULL, done = false WHERE id = 1`);

      await expect.poll(doneIds).toEqual([1, 2]);
      expect(source.rows.filter((row) => row['id'] === 1).map((row) => row['note'])).toEqual([null, 'B', null]);
    });

    it.each([
      ['a query that only reads', `SELECT id FROM ${TABLE} WHERE NOT done ORDER BY id`],
      ['a WITH query that writes', `WITH due AS (UPDATE ${TABLE} SET taken = true WHERE id IN (SELECT id FROM ${TABLE} WHERE NOT done ORDER BY id FOR UPDATE SKIP LOCKED) RETURNING id) SELECT * FROM due`],
    ])('sends a row again that was put back after a commit whose answer was lost, for %s (#849)', async (_what, selectQuery) => {
      await sql(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, taken boolean, done boolean NOT NULL DEFAULT false)`);
      await sql(`INSERT INTO ${TABLE} (id) VALUES (1), (2)`);
      const source = await start({ selectQuery, updateQuery: `UPDATE ${TABLE} SET done = true WHERE id = \${id}` }, undefined, losingOneAnswer(new ConnectionPool()));
      await expect.poll(doneIds).toEqual([1, 2]);
      // Read by the poll after the one at once, which forgets what the first sent.
      await sql(`INSERT INTO ${TABLE} (id) VALUES (3)`);
      await expect.poll(doneIds).toEqual([1, 2, 3]);
      await sql(`UPDATE ${TABLE} SET done = false WHERE id = 1`);
      await expect.poll(doneIds).toEqual([1, 2, 3]);

      expect(source.rows.map((row) => row['id'])).toEqual([1, 2, 3, 1]);
      expect(source.log.errors.map(({ msg }) => msg)).toEqual(['Database poll transaction failed']);
    });

    it('marks no row that it did not send when it is stopped as the connection breaks, though the query is a view that marks its rows itself (#849)', async () => {
      await sql(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, done boolean NOT NULL DEFAULT false)`);
      await sql(`CREATE OR REPLACE FUNCTION itest_db_claim() RETURNS TABLE (id int) LANGUAGE sql AS $$ UPDATE ${TABLE} SET done = true WHERE NOT done RETURNING id $$`);
      await sql('CREATE OR REPLACE VIEW itest_db_claimed AS SELECT * FROM itest_db_claim()');
      await sql(`INSERT INTO ${TABLE} (id) VALUES (1), (2)`);
      const second = gate();
      const source = await start({ selectQuery: 'SELECT id FROM itest_db_claimed', updateQuery: `UPDATE ${TABLE} SET done = true WHERE id = \${id}` }, async (row) => { if (row['id'] === 2) await second.opened; });
      await expect.poll(() => source.rows.length).toBe(2);
      await sql(`INSERT INTO ${TABLE} (id) VALUES (3)`);
      const stopped = source.receiver.onStop();
      const [holder] = await sql("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'");
      await end(holder?.['pid']);
      second.open();
      await stopped;

      expect(await doneIds()).toEqual([1, 2]);
    });

    it('says how many rows it sent and left unmarked when it is stopped as the connection breaks (#849)', async () => {
      await sql(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, done boolean NOT NULL DEFAULT false)`);
      await sql(`INSERT INTO ${TABLE} (id) VALUES (1), (2)`);
      const second = gate();
      const source = await start({ selectQuery: `SELECT id, now() AS at FROM ${TABLE} WHERE NOT done ORDER BY id`, updateQuery: `UPDATE ${TABLE} SET done = true WHERE id = \${id}` }, async (row) => { if (row['id'] === 2) await second.opened; });
      await expect.poll(() => source.rows.length).toBe(2);
      const stopped = source.receiver.onStop();
      const [holder] = await sql("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'");
      await end(holder?.['pid']);
      second.open();
      await stopped;

      expect(await doneIds()).toEqual([]);
      expect(source.log.warnings.filter(({ msg }) => msg.startsWith('Rows were sent and are not marked')).map(({ obj }) => obj)).toEqual([expect.objectContaining({ rows: 2 })]);
    });

    it('sends a row that came meanwhile, though the query is a view that marks its rows itself (#849)', async () => {
      await sql(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, done boolean NOT NULL DEFAULT false)`);
      await sql(`CREATE OR REPLACE FUNCTION itest_db_claim() RETURNS TABLE (id int) LANGUAGE sql AS $$ UPDATE ${TABLE} SET done = true WHERE NOT done RETURNING id $$`);
      await sql('CREATE OR REPLACE VIEW itest_db_claimed AS SELECT * FROM itest_db_claim()');
      await sql(`INSERT INTO ${TABLE} (id) VALUES (1), (2)`);
      const second = gate();
      const source = await start({ selectQuery: 'SELECT id FROM itest_db_claimed', updateQuery: `UPDATE ${TABLE} SET done = true WHERE id = \${id}` }, async (row) => { if (row['id'] === 2) await second.opened; });
      await expect.poll(() => source.rows.length).toBe(2);
      const [holder] = await sql("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'");
      await end(holder?.['pid']);
      await sql(`INSERT INTO ${TABLE} (id) VALUES (3)`);
      second.open();

      await expect.poll(doneIds).toEqual([1, 2, 3]);
      expect(source.rows).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    });

    it('sends the rows of a query that writes what it returns once, when compareColumns leave that out (#881)', async () => {
      await sql(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, version int NOT NULL DEFAULT 1, taken timestamptz, done boolean NOT NULL DEFAULT false)`);
      await sql(`INSERT INTO ${TABLE} (id) VALUES (1), (2)`);
      const second = gate();
      const selectQuery = `UPDATE ${TABLE} SET taken = clock_timestamp() WHERE id IN (SELECT id FROM ${TABLE} WHERE NOT done ORDER BY id FOR UPDATE SKIP LOCKED) RETURNING id, version, taken`;
      const updateQuery = `UPDATE ${TABLE} SET done = true WHERE id = \${id} AND version = \${version}`;
      const source = await start({ selectQuery, updateQuery, compareColumns: 'id, version' }, async (row) => { if (row['id'] === 2) await second.opened; });
      await expect.poll(() => source.rows.length).toBe(2);
      const [holder] = await sql("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'");
      await end(holder?.['pid']);
      second.open();

      await expect.poll(doneIds).toEqual([1, 2]);
      expect(source.rows.map((row) => row['id'])).toEqual([1, 2]);
      expect(source.log.warnings).toEqual([]);
    });

    it('leaves a corrected row for the next start when it is stopped as the connection breaks, for a query that may write (#881)', async () => {
      await sql(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, note text, done boolean NOT NULL DEFAULT false)`);
      await sql('CREATE OR REPLACE FUNCTION itest_db_due(id int) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$');
      await sql(`INSERT INTO ${TABLE} (id) VALUES (1), (2)`);
      const second = gate();
      const settings = {
        selectQuery: `SELECT id, note, xmin::text AS version FROM ${TABLE} WHERE NOT done AND itest_db_due(id) ORDER BY id`,
        updateQuery: `UPDATE ${TABLE} SET done = true WHERE id = \${id} AND xmin::text = \${version}`,
        compareColumns: 'id, version',
      };
      const source = await start(settings, async (row) => { if (row['id'] === 2) await second.opened; });
      await expect.poll(() => source.rows.length).toBe(2);
      const corrected = sql(`UPDATE ${TABLE} SET note = 'right' WHERE id = 1`);
      await expect.poll(() => sql("SELECT 1 AS waits FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).toHaveLength(1);
      const stopped = source.receiver.onStop();
      const [holder] = await sql("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'");
      await end(holder?.['pid']);
      second.open();
      await corrected;
      await stopped;

      expect(await doneIds()).toEqual([2]);
      expect(source.log.warnings.filter(({ msg }) => msg.startsWith('Rows were sent and are not marked')).map(({ obj }) => obj)).toEqual([expect.objectContaining({ rows: 1 })]);

      const next = await start(settings);
      await expect.poll(doneIds).toEqual([1, 2]);
      expect(next.rows).toEqual([expect.objectContaining({ id: 1, note: 'right' })]);
      expect(next.log.warnings).toEqual([]);
    });

    it('fails the transaction that held it, and runs the next one', async () => {
      const lost = await lossy.transaction(async (tx) => {
        await end((await tx.query(PID, [])).rows[0]?.['pid']);
      });

      expect(lost.ok).toBe(false);
      expect((await lossy.transaction((tx) => tx.query(PID, []))).ok).toBe(true);
    });
  });
});

describeDb('what a statement leaves behind on a real PostgreSQL (#900)', () => {
  const admin = new ConnectionPool();
  let pool: ConnectionPool;

  async function sql(text: string, on = pool): Promise<readonly Record<string, unknown>[]> {
    const result = await on.query(text, []);
    if (!result.ok) throw result.error;
    return result.value.rows;
  }

  const doneIds = async (): Promise<readonly unknown[]> => (await sql(`SELECT id FROM ${TABLE} WHERE done ORDER BY id`, admin)).map((row) => row['id']);

  beforeAll(async () => {
    const created = await admin.create(requireDb());
    if (!created.ok) throw created.error;
  });

  beforeEach(async () => {
    await sql(`DROP TABLE IF EXISTS ${TABLE}`, admin);
    await sql(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, done boolean NOT NULL DEFAULT false)`, admin);
    await sql(`INSERT INTO ${TABLE} (id) VALUES (1), (2), (3)`, admin);
    pool = new ConnectionPool();
    // One connection, so a statement gets the one that the statement before it used.
    const created = await pool.create({ ...requireDb(), maxConnections: 1 });
    if (!created.ok) throw created.error;
  });

  afterEach(async () => {
    await pool.destroy();
  });

  afterAll(async () => {
    await sql(`DROP TABLE IF EXISTS ${TABLE}`, admin);
    await sql('DROP FUNCTION IF EXISTS itest_db_lock()', admin);
    await admin.destroy();
  });

  it.each(['BEGIN', `BEGIN; UPDATE ${TABLE} SET done = true`, `UPDATE ${TABLE} SET done = true; START TRANSACTION`])('fails %j and says that it is undone, and keeps what the next statement writes', async (statement) => {
    const result = await pool.query(statement, []);
    await sql(`UPDATE ${TABLE} SET done = true WHERE id = 2`);
    await pool.destroy();

    expect(!result.ok && result.error.message).toContain('is undone');
    expect(await doneIds()).toEqual([2]);
  });

  it('takes a text that ends the transaction it began', async () => {
    await sql(`BEGIN; UPDATE ${TABLE} SET done = true WHERE id = 3; COMMIT`);
    expect(await doneIds()).toEqual([3]);
  });

  it('ends the lock that a function takes', async () => {
    await sql("CREATE OR REPLACE FUNCTION itest_db_lock() RETURNS void LANGUAGE sql AS 'SELECT pg_advisory_lock(900)'", admin);
    await sql('SELECT itest_db_lock()');
    expect(await sql('SELECT pg_try_advisory_lock(900) AS free', admin)).toEqual([{ free: true }]);
  });

  it('keeps the role that the user has for each login', async () => {
    await sql("CREATE ROLE itest_db_login LOGIN PASSWORD 'itest-900' IN ROLE pg_monitor", admin);
    await sql("ALTER ROLE itest_db_login SET role = 'pg_monitor'", admin);
    const own = new ConnectionPool();
    try {
      const created = await own.create({ ...requireDb(), user: 'itest_db_login', password: 'itest-900', maxConnections: 1 });
      if (!created.ok) throw created.error;
      expect(await sql('SELECT current_user AS who', own)).toEqual([{ who: 'pg_monitor' }]);
      await sql('SET ROLE NONE', own);
      expect(await sql('SELECT current_user AS who', own)).toEqual([{ who: 'pg_monitor' }]);
    } finally {
      await own.destroy();
      await sql('DROP ROLE itest_db_login', admin);
    }
  });

  it('gives the connection to the next statement as a new one', async () => {
    const HOW = `SELECT pg_backend_pid() AS pid, current_user AS who, current_setting('search_path') AS path, current_setting('statement_timeout') AS stop,
      current_setting('client_encoding') AS charset, to_regclass('pg_temp.itest_db_temp') AS temp`;
    const fresh = await sql(HOW);
    await sql('SET search_path = pg_catalog');
    await sql('SET statement_timeout = 0');
    await sql("SET client_encoding = 'LATIN1'");
    await sql('CREATE TEMPORARY TABLE itest_db_temp (id int)');
    await sql('SELECT id INTO TEMP itest_db_temp2 FROM ' + TABLE);
    await sql('SET ROLE pg_monitor');

    expect(await sql(HOW)).toEqual(fresh);
    await pool.transaction((tx) => tx.query("SELECT set_config('search_path', 'pg_catalog', false)", []));
    expect(await sql(HOW)).toEqual(fresh);
  });
});
