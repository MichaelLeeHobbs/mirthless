import mysql from 'mysql2/promise';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createDestinationConnector, DatabaseDispatcher, DATABASE_VENDOR, MysqlPool } from '../../../index.js';
import { gate, openGates, startSource, stopSource, type RunningSource } from './database-source.js';
import { describeMysql, mysqlRootPassword, requireMysql } from './gates.js';

const TABLE = 'itest_db_source';
const PROCEDURE = 'itest_db_slow_insert';

/**
 * The server's own limit is 5 s below this: 1.5 s. A statement here sleeps 8 s for each of three rows; one SLEEP
 * alone would end early when it is stopped, and the statement would go on.
 */
const STATEMENT_TIMEOUT_MS = 6_500;

describeMysql('DATABASE on a real MySQL', () => {
  const admin = new MysqlPool();
  let limited: MysqlPool;
  let sources: RunningSource[] = [];

  async function sql(text: string): Promise<readonly Record<string, unknown>[]> {
    const result = await admin.query(text, []);
    if (!result.ok) throw result.error;
    return result.value.rows;
  }

  async function start(...args: Parameters<typeof startSource> extends [unknown, infer S, ...infer Rest] ? [S, ...Rest] : never): Promise<RunningSource> {
    const [settings, ...rest] = args;
    const source = await startSource(requireMysql(), { vendor: DATABASE_VENDOR.MYSQL, ...settings }, ...rest);
    sources.push(source);
    return source;
  }

  async function doneIds(): Promise<readonly unknown[]> {
    return (await sql(`SELECT id FROM ${TABLE} WHERE done = 1 ORDER BY id`)).map((row) => row['id']);
  }

  /** How many statements that name the table or the procedure still run on the server. */
  async function running(): Promise<number> {
    const rows = await sql(`SELECT ID FROM information_schema.PROCESSLIST
      WHERE ID <> CONNECTION_ID() AND COMMAND <> 'Sleep' AND (INFO LIKE '%${TABLE}%' OR INFO LIKE '%${PROCEDURE}%' OR INFO LIKE '%SLEEP%')`);
    return rows.length;
  }

  beforeAll(async () => {
    const created = await admin.create(requireMysql());
    if (!created.ok) throw created.error;
  });

  beforeEach(async () => {
    await sql(`DROP TABLE IF EXISTS ${TABLE}`);
    await sql(`CREATE TABLE ${TABLE} (id INT PRIMARY KEY, done TINYINT NOT NULL DEFAULT 0)`);
    await sql(`INSERT INTO ${TABLE} (id) VALUES (1), (2), (3)`);
    limited = new MysqlPool();
    const created = await limited.create({ ...requireMysql(), statementTimeoutMs: STATEMENT_TIMEOUT_MS });
    if (!created.ok) throw created.error;
  });

  afterEach(async () => {
    openGates();
    for (const source of sources) await stopSource(source);
    sources = [];
    await limited.destroy();
  });

  afterAll(async () => {
    await sql(`DROP TABLE IF EXISTS ${TABLE}, ${TABLE}_strict`);
    await sql(`DROP PROCEDURE IF EXISTS ${PROCEDURE}`);
    await admin.destroy();
  });

  it.each([
    ['INSERT', `INSERT INTO ${TABLE} (id) SELECT id + 10 FROM ${TABLE} WHERE SLEEP(8) = 0`],
    ['UPDATE', `UPDATE ${TABLE} SET done = 1 WHERE SLEEP(8) = 0`],
    ['DELETE', `DELETE FROM ${TABLE} WHERE SLEEP(8) = 0`],
    ['CALL', `CALL ${PROCEDURE}()`],
  ])('%s over its limit is stopped on the server and does not take effect', async (_what, statement) => {
    await sql(`DROP PROCEDURE IF EXISTS ${PROCEDURE}`);
    await sql(`CREATE PROCEDURE ${PROCEDURE}() BEGIN UPDATE ${TABLE} SET done = 1 WHERE SLEEP(8) = 0; INSERT INTO ${TABLE} (id) VALUES (9); END`);

    const result = await limited.query(statement, []);

    expect(!result.ok && result.error.message).toContain('interrupted');
    await expect.poll(running).toBe(0);
    expect(await sql(`SELECT id, done FROM ${TABLE} ORDER BY id`)).toEqual([{ id: 1, done: 0 }, { id: 2, done: 0 }, { id: 3, done: 0 }]);
  });

  it.each([
    ['a duplicate key', `INSERT INTO ${TABLE} (id) VALUES (1)`, 'Duplicate entry'],
    ['a missing table', `INSERT INTO ${TABLE}_missing (id) VALUES (1)`, "doesn't exist"],
    ['a column without a value', `INSERT INTO ${TABLE} (done) VALUES (1)`, "doesn't have a default value"],
    ['a broken check', `INSERT INTO ${TABLE}_strict (id) VALUES (-1)`, 'Check constraint'],
    ['a value that is not in the list', `INSERT INTO ${TABLE}_strict (id, sex) VALUES (1, 'X')`, 'Data truncated'],
    ['a syntax error', `INSERT INTI ${TABLE} (id) VALUES (1)`, 'syntax'],
  ])('CPI-DST-22: a destination gives %s as the answer of the database (#768)', async (_what, query, reason) => {
    await sql(`DROP TABLE IF EXISTS ${TABLE}_strict`);
    await sql(`CREATE TABLE ${TABLE}_strict (id INT PRIMARY KEY CHECK (id > 0), sex ENUM('F', 'M'))`);
    const { host, port, database, user, password } = requireMysql();
    for (const useTransaction of [false, true]) {
      const dispatcher = new DatabaseDispatcher({ vendor: DATABASE_VENDOR.MYSQL, host, port, database, username: user, password, query, useTransaction, returnGeneratedKeys: false });
      expect((await dispatcher.onStart()).ok).toBe(true);
      try {
        const result = await dispatcher.send({ channelId: 'c', messageId: 1, metaDataId: 1, content: 'x', dataType: 'RAW' }, AbortSignal.timeout(30_000));
        expect(result.value).toEqual({ status: 'ERROR', content: '', answered: true, errorMessage: expect.stringContaining(reason) as string });
      } finally {
        await dispatcher.onStop();
      }
    }
  });

  it('a statement over its limit in a transaction rolls it back', async () => {
    const result = await limited.transaction(async (tx) => {
      await tx.query(`UPDATE ${TABLE} SET done = 1 WHERE id = ?`, [2]);
      await tx.query(`UPDATE ${TABLE} SET done = 1 WHERE SLEEP(8) = ?`, [0]);
    });

    expect(!result.ok && result.error.message).toContain('interrupted');
    await expect.poll(running).toBe(0);
    expect(await doneIds()).toEqual([]);
  });

  it('a statement that waits for a metadata lock fails at the limit and does not take effect once the lock is free', async () => {
    const altered = await limited.transaction(async (tx) => {
      await tx.query(`SELECT id FROM ${TABLE}`, []);
      return limited.query(`ALTER TABLE ${TABLE} ADD COLUMN extra INT`, []);
    });

    expect(altered.ok && !altered.value.ok && altered.value.error.message).toMatch(/lock wait timeout|interrupted/i);
    await expect.poll(running).toBe(0);
    expect(await sql(`SHOW COLUMNS FROM ${TABLE} LIKE 'extra'`)).toEqual([]);
  });

  it('uses a fresh connection after a statement was stopped', async () => {
    expect((await limited.query(`UPDATE ${TABLE} SET done = 1 WHERE SLEEP(8) = 0`, [])).ok).toBe(false);

    const next = await limited.query(`UPDATE ${TABLE} SET done = 1 WHERE id = ?`, [2]);

    expect(next.ok && next.value.rowCount).toBe(1);
    expect(await doneIds()).toEqual([2]);
  });

  it('marks the row it dispatched when it is stopped mid-poll, and takes no more', async () => {
    const release = gate();
    const source = await start({
      selectQuery: `SELECT id FROM ${TABLE} WHERE done = 0 ORDER BY id`,
      updateQuery: `UPDATE ${TABLE} SET done = 1 WHERE id = \${id}`,
    }, () => release.opened);
    await expect.poll(() => source.rows.length).toBe(1);

    const stopped = source.receiver.onStop();
    release.open();
    await stopped;

    expect(source.rows.map((row) => row['id'])).toEqual([1]);
    expect(await doneIds()).toEqual([1]);
  });

  it('marks the row it dispatched when it is halted mid-poll, without the halt waiting for it', async () => {
    const release = gate();
    const source = await start({
      selectQuery: `SELECT id FROM ${TABLE} WHERE done = 0 ORDER BY id`,
      updateQuery: `UPDATE ${TABLE} SET done = 1 WHERE id = \${id}`,
    }, () => release.opened);
    await expect.poll(() => source.rows.length).toBe(1);

    await source.receiver.onHalt();
    await source.receiver.onUndeploy();
    release.open();

    await expect.poll(doneIds).toEqual([1]);
    expect(source.rows.map((row) => row['id'])).toEqual([1]);
  });

  it('dispatches a row once when the statement that marks it fails, and marks it once it can', async () => {
    await sql(`ALTER TABLE ${TABLE} ADD CONSTRAINT two_waits CHECK (id <> 2 OR done = 0)`);
    const source = await start({
      selectQuery: `SELECT id FROM ${TABLE} WHERE done = 0 ORDER BY id`,
      updateQuery: `UPDATE ${TABLE} SET done = 1 WHERE id = \${id}`,
    });
    await expect.poll(doneIds).toEqual([1, 3]);
    const failures = (): number => source.log.errors.filter((e) => e.msg.includes('UPDATE failed')).length;
    await expect.poll(failures).toBeGreaterThan(3);
    expect(source.rows.map((row) => row['id'])).toEqual([1, 2, 3]);

    await sql(`ALTER TABLE ${TABLE} DROP CONSTRAINT two_waits`);
    await expect.poll(doneIds).toEqual([1, 2, 3]);
    expect(source.rows.map((row) => row['id'])).toEqual([1, 2, 3]);
  });

  it('marks a row by a column that the table writes in another case (#725)', async () => {
    const source = await start({
      selectQuery: `SELECT id AS ID FROM ${TABLE} WHERE done = 0 ORDER BY id`,
      updateQuery: `UPDATE ${TABLE} SET done = 1 WHERE id = \${id}`,
    });

    await expect.poll(doneIds).toEqual([1, 2, 3]);
    expect(source.rows).toEqual([{ ID: 1 }, { ID: 2 }, { ID: 3 }]);
  });

  it('does not dispatch an unmarked row again after another transaction held it', async () => {
    await sql(`ALTER TABLE ${TABLE} ADD CONSTRAINT two_waits CHECK (id <> 2 OR done = 0)`);
    const source = await start({
      selectQuery: `SELECT id FROM ${TABLE} WHERE done = 0 AND id IN (2, 3) ORDER BY id`,
      updateQuery: `UPDATE ${TABLE} SET done = 1 WHERE id = \${id}`,
    });
    await expect.poll(doneIds).toEqual([3]);
    const failures = (): number => source.log.errors.filter((e) => e.msg.includes('UPDATE failed')).length;

    const held = await limited.transaction(async (tx) => {
      await tx.query(`SELECT id FROM ${TABLE} WHERE id = 2 FOR UPDATE`, []);
      // No poll that began before the lock still runs, and one that began after it has ended: both take row 3.
      for (const round of [1, 2]) {
        await sql(`UPDATE ${TABLE} SET done = 0 WHERE id = 3`);
        await expect.poll(() => source.rows.filter((row) => row['id'] === 3).length).toBe(round + 1);
        await expect.poll(doneIds).toEqual([3]);
      }
    });
    expect(held.ok).toBe(true);

    const before = failures();
    await expect.poll(failures).toBeGreaterThan(before + 1);
    expect(source.rows.filter((row) => row['id'] === 2)).toHaveLength(1);
  });

  it('sends only the rows that a comment at the end of the query, which MySQL runs, leaves in (#816)', async () => {
    const source = await start({
      selectQuery: `SELECT id FROM ${TABLE} WHERE done = 0 /*!80000 AND id > 1 */ -- not the first`,
      updateQuery: `UPDATE ${TABLE} SET done = 1 WHERE id = \${id}`,
    });

    await expect.poll(doneIds).toEqual([2, 3]);
    await stopSource(source);
    expect(source.rows).toEqual([{ id: 2 }, { id: 3 }]);
  });

  it('claims the rows of a query that asks for a share lock', async () => {
    const release = gate();
    const settings = (ids: string): Parameters<typeof start>[0] => ({
      selectQuery: `SELECT id FROM ${TABLE} WHERE done = 0 AND id IN (${ids}) FOR SHARE SKIP LOCKED`,
      updateQuery: `UPDATE ${TABLE} SET done = 1 WHERE id = \${id}`,
    });

    const first = await start(settings('1'), () => release.opened);
    await expect.poll(() => first.rows.length).toBe(1);
    const second = await start(settings('1, 2'));
    // The poll that takes row 2 has seen row 1 as well.
    await expect.poll(() => second.rows.map((row) => row['id'])).toContain(2);
    release.open();
    await expect.poll(doneIds).toEqual([1, 2]);
    await stopSource(second);

    expect(first.rows.map((row) => row['id'])).toEqual([1]);
    expect(second.rows.map((row) => row['id'])).toEqual([2]);
  });

  describe('whose query returns more than one poll sends (#780)', () => {
    const waiting = `SELECT id FROM ${TABLE} WHERE done = 0 ORDER BY id`;

    beforeEach(async () => {
      await sql(`DELETE FROM ${TABLE}`);
      await sql(`INSERT INTO ${TABLE} (id) WITH RECURSIVE n (id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 900) SELECT id FROM n`);
      await sql(`INSERT INTO ${TABLE} (id) SELECT id + 900 FROM ${TABLE} WHERE id <= 600`);
    });

    it('reads and locks only the rows it sends', async () => {
      const first = gate();
      const source = await start({ selectQuery: waiting, updateQuery: `UPDATE ${TABLE} SET done = 1 WHERE id = \${id}` }, () => first.opened);
      await expect.poll(() => source.rows.length).toBe(1);

      const free = await sql(`SELECT id FROM ${TABLE} FORCE INDEX (PRIMARY) WHERE done = 0 ORDER BY id FOR UPDATE SKIP LOCKED`);
      expect(free.map((row) => row['id'])).toEqual(Array.from({ length: 500 }, (_, i) => i + 1001));

      const stopped = source.receiver.onStop();
      first.open();
      await stopped;
      expect(await doneIds()).toEqual([1]);
      expect(source.log.errors).toEqual([]);
    });

    it('is told by the database when a query locks or a view in it writes, before it does', async () => {
      expect(await limited.firstReadOnly(waiting, 10)).toMatchObject({ ok: true, value: Array.from({ length: 10 }, (_, i) => ({ id: i + 1 })) });
      expect(await limited.firstReadOnly(`${waiting} FOR UPDATE`, 10)).toMatchObject({ ok: false, error: { code: 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION' } });

      // With a binary log only root may create a function that writes.
      const { host, port, database } = requireMysql();
      const root = await mysql.createConnection({ host, port, database, user: 'root', password: mysqlRootPassword, allowPublicKeyRetrieval: true });
      try {
        await root.query(`DROP FUNCTION IF EXISTS ${TABLE}_mark`);
        await root.query(`CREATE FUNCTION ${TABLE}_mark(n INT) RETURNS INT DETERMINISTIC MODIFIES SQL DATA BEGIN INSERT INTO ${TABLE} (id) VALUES (n + 5000); RETURN n; END`);
        await sql(`CREATE OR REPLACE VIEW ${TABLE}_view AS SELECT ${TABLE}_mark(id) AS id FROM ${TABLE} WHERE id <= 3`);
        expect(await limited.firstReadOnly(`SELECT * FROM ${TABLE}_view`, 10)).toMatchObject({ ok: false, error: { code: 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION' } });
        expect(await sql(`SELECT id FROM ${TABLE} WHERE id > 5000`)).toEqual([]);
      } finally {
        await root.query(`DROP VIEW IF EXISTS ${TABLE}_view`);
        await root.query(`DROP FUNCTION IF EXISTS ${TABLE}_mark`);
        await root.end();
      }
    });

    it('gives the connection back without the limit', async () => {
      const both = await limited.transaction(async (tx) => {
        const first = await tx.first(waiting, 10);
        return [first.length, (await tx.query(waiting, [])).rows.length];
      });
      expect(both).toMatchObject({ ok: true, value: [10, 1500] });
    });
  });

  it.each([
    ['one result', `SELECT id FROM ${TABLE} WHERE done = 0 ORDER BY id;`, '', [{ id: 1 }, { id: 2 }, { id: 3 }]],
    ['two results', `SELECT id FROM ${TABLE} WHERE done = 0 ORDER BY id;`, "SELECT 'x' AS other;", [{ id: 1 }, { id: 2 }, { id: 3 }]],
    ['no result', '', '', []],
  ])('sends a message for each row of a procedure with %s, and none when it returns no row (#789)', async (_what, first, second, rows) => {
    const name = 'itest_db_take';
    await sql(`DROP PROCEDURE IF EXISTS ${name}`);
    await sql(`CREATE PROCEDURE ${name}() BEGIN ${first} UPDATE ${TABLE} SET done = 1; ${second} INSERT INTO ${TABLE} (id) SELECT MAX(id) + 1 FROM ${TABLE}; UPDATE ${TABLE} SET done = 1; END`);
    try {
      const source = await start({ selectQuery: `CALL ${name}()` });
      // Each run of the procedure adds a row: two more polls have ended.
      await expect.poll(async () => (await sql(`SELECT id FROM ${TABLE}`)).length).toBeGreaterThan(6);
      expect(source.rows).toEqual(rows);
      expect(source.log.errors).toEqual([]);
    } finally {
      for (const source of sources) await stopSource(source);
      await sql(`DROP PROCEDURE ${name}`);
    }
  });

  it('marks the rows of a procedure with the statement that runs once per poll (#789)', async () => {
    const name = 'itest_db_waiting';
    await sql(`DROP PROCEDURE IF EXISTS ${name}`);
    await sql(`CREATE PROCEDURE ${name}() BEGIN SELECT id FROM ${TABLE} WHERE done = 0 ORDER BY id; INSERT INTO ${TABLE} (id, done) SELECT MAX(id) + 1, 1 FROM ${TABLE}; END`);
    try {
      const source = await start({ selectQuery: `CALL ${name}()`, updateQuery: `UPDATE ${TABLE} SET done = 1 WHERE done = 0`, updateMode: 'ONCE' });
      // Each run of the procedure adds a row: two more polls have ended.
      await expect.poll(async () => (await sql(`SELECT id FROM ${TABLE}`)).length).toBeGreaterThan(6);
      expect(source.rows).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
      expect(source.log.errors).toEqual([]);
    } finally {
      for (const source of sources) await stopSource(source);
      await sql(`DROP PROCEDURE ${name}`);
    }
  });

  it('sends all rows before the statement that marks them once per poll, and marks none after a stop in mid-poll (#775)', async () => {
    await sql(`DELETE FROM ${TABLE}`);
    await sql(`INSERT INTO ${TABLE} (id) WITH RECURSIVE n (id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 900) SELECT id FROM n`);
    await sql(`INSERT INTO ${TABLE} (id) SELECT id + 900 FROM ${TABLE} WHERE id <= 600`);
    const once = { selectQuery: `SELECT id FROM ${TABLE} WHERE done = 0 ORDER BY id`, updateQuery: `UPDATE ${TABLE} SET done = 1 WHERE done = 0`, updateMode: 'ONCE' as const };
    const reached = gate();
    const stopped = gate();
    const first = await start(once, async (row) => {
      if (row['id'] !== 1200) return;
      reached.open();
      await stopped.opened;
    });
    await reached.opened;
    const stop = first.receiver.onStop();
    stopped.open();
    await stop;
    expect(first.rows).toHaveLength(1200);
    expect(await doneIds()).toEqual([]);

    const second = await start(once);
    await expect.poll(async () => (await doneIds()).length).toBe(1500);
    expect(second.rows).toHaveLength(1500);
  });

  describe('when the server ends a connection', () => {
    const ID = 'SELECT CONNECTION_ID() AS id';

    async function end(id: unknown): Promise<void> {
      await sql(`KILL CONNECTION ${String(id)}`);
      await expect.poll(() => sql(`SELECT ID FROM information_schema.PROCESSLIST WHERE ID = ${String(id)}`)).toEqual([]);
    }

    it('opens another in place of an idle one', async () => {
      const before = await limited.query(ID, []);
      if (!before.ok) throw before.error;
      const id = before.value.rows[0]?.['id'];

      await end(id);

      // The pool may hear of it after the server has ended it: a query until then fails.
      const next = async (): Promise<unknown> => {
        const after = await limited.query(ID, []);
        return after.ok ? after.value.rows[0]?.['id'] : id;
      };
      await expect.poll(next).not.toBe(id);
    });

    it.each([
      ['only reads', `SELECT id, note FROM ${TABLE} WHERE done = 0 ORDER BY id`],
      // The deploy knows no function SOUNDEX, so it could be one that writes.
      ['may write', `SELECT id, note FROM ${TABLE} WHERE done = 0 AND SOUNDEX('a') <> '' ORDER BY id`],
    ])('sends a correction that waited for the lock of the poll, and the other row once, for a query that %s (#849)', async (_what, selectQuery) => {
      await sql(`ALTER TABLE ${TABLE} ADD note VARCHAR(20)`);
      await sql(`DELETE FROM ${TABLE} WHERE id = 3`);
      const { host, port } = requireMysql();
      const root = await mysql.createConnection({ host, port, user: 'root', password: mysqlRootPassword, allowPublicKeyRetrieval: true });
      // Not innodb_trx: it is a copy that stays as it is while it is read more than ten times a second.
      const holders = async (): Promise<readonly unknown[]> => {
        const [rows] = await root.query<mysql.RowDataPacket[]>('SELECT t.PROCESSLIST_ID AS id FROM performance_schema.data_lock_waits w JOIN performance_schema.threads t ON t.THREAD_ID = w.BLOCKING_THREAD_ID');
        return rows.map((row) => row['id'] as unknown);
      };
      try {
        const second = gate();
        const source = await start({ selectQuery, updateQuery: `UPDATE ${TABLE} SET done = 1 WHERE id = \${id}` }, async (row) => { if (row['id'] === 2) await second.opened; });
        await expect.poll(() => source.rows.length).toBe(2);
        const corrected = sql(`UPDATE ${TABLE} SET note = 'right' WHERE id = 1`);
        await expect.poll(holders).toHaveLength(1);
        await end((await holders())[0]);
        second.open();
        await corrected;

        await expect.poll(doneIds).toEqual([1, 2]);
        expect(source.rows).toEqual([{ id: 1, note: null }, { id: 2, note: null }, { id: 1, note: 'right' }]);
      } finally {
        await root.end();
      }
    });

    it('sends each row once when the query returns a new time at each read and compareColumns leave it out (#881)', async () => {
      await sql(`ALTER TABLE ${TABLE} ADD changed DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)`);
      const settings = {
        selectQuery: `SELECT id, changed, NOW(6) AS taken FROM ${TABLE} WHERE done = 0 ORDER BY id`,
        updateQuery: `UPDATE ${TABLE} SET done = 1 WHERE id = \${id} AND changed = \${changed}`,
        compareColumns: 'id, changed',
      };
      const { host, port } = requireMysql();
      const root = await mysql.createConnection({ host, port, user: 'root', password: mysqlRootPassword, allowPublicKeyRetrieval: true });
      try {
        const third = gate();
        const source = await start(settings, async (row) => { if (row['id'] === 3) await third.opened; });
        await expect.poll(() => source.rows.length).toBe(3);
        const [holders] = await root.query<mysql.RowDataPacket[]>('SELECT trx_mysql_thread_id AS id FROM information_schema.innodb_trx WHERE trx_rows_locked > 0');
        expect(holders).toHaveLength(1);
        await end(holders[0]?.['id']);
        third.open();
        await expect.poll(doneIds).toEqual([1, 2, 3]);

        expect(source.rows.map((row) => row['id'])).toEqual([1, 2, 3]);
        expect(source.log.warnings).toEqual([]);
      } finally {
        await root.end();
      }
    });

    it('does not mark a row whose text was corrected in its case, its accent or a space at its end, by the comparison in the reference (#881)', async () => {
      await sql(`ALTER TABLE ${TABLE} ADD note VARCHAR(20)`);
      await sql(`UPDATE ${TABLE} SET note = CASE id WHEN 1 THEN 'Smith' WHEN 2 THEN 'Muller' ELSE 'Jones' END`);
      await sql(`INSERT INTO ${TABLE} (id) VALUES (4)`);
      const exact = (value: string): string => `CAST(CONVERT(${value} USING utf8mb4) AS BINARY)`;
      const settings = {
        // Under this name the query locks nothing, so that the row can be corrected while it is sent.
        selectQuery: `SELECT id, note FROM (SELECT DISTINCT id, note FROM ${TABLE} WHERE done = 0) q ORDER BY id`,
        updateQuery: `UPDATE ${TABLE} SET done = 1 WHERE id = \${id} AND ${exact('note')} <=> ${exact('${note}')}`,
        compareColumns: 'id, note',
      };
      const corrected: Record<string, string> = { Smith: 'SMITH', Jones: 'Jones ', Muller: 'M\u00fcller' };
      const source = await start(settings, async (row) => {
        const next = corrected[String(row['note'])];
        if (next !== undefined) await sql(`UPDATE ${TABLE} SET note = '${next}' WHERE id = ${String(row['id'])}`);
      });
      await expect.poll(doneIds).toEqual([1, 2, 3, 4]);
      expect(source.rows.map(({ note }) => note).sort()).toEqual(['Muller', 'M\u00fcller', 'SMITH', 'Smith', 'Jones', 'Jones ', null].sort());
    });

    it('sends a correction that won a deadlock against the poll, and the other row once (#849)', async () => {
      await sql(`ALTER TABLE ${TABLE} ADD note VARCHAR(20)`);
      await sql(`DELETE FROM ${TABLE} WHERE id = 3`);
      await sql(`DROP TABLE IF EXISTS ${TABLE}_log`);
      await sql(`CREATE TABLE ${TABLE}_log (id INT PRIMARY KEY, n INT NOT NULL DEFAULT 0)`);
      // MySQL gives up the transaction that changed fewer rows.
      await sql(`INSERT INTO ${TABLE}_log (id) VALUES ${Array.from({ length: 100 }, (_, i) => `(${String(i + 2)})`).join()}`);
      const { host, port, database } = requireMysql();
      const person = await mysql.createConnection({ host, port, database, user: 'root', password: mysqlRootPassword, allowPublicKeyRetrieval: true });
      try {
        const second = gate();
        const updateQuery = `UPDATE ${TABLE} q LEFT JOIN ${TABLE}_log l ON l.id = q.id SET q.done = 1, l.n = l.n + 1 WHERE q.id = \${id}`;
        const source = await start({ selectQuery: `SELECT id, note FROM ${TABLE} WHERE done = 0 ORDER BY id`, updateQuery }, async (row) => { if (row['id'] === 2) await second.opened; });
        await expect.poll(() => source.rows.length).toBe(2);
        await person.beginTransaction();
        await person.query(`UPDATE ${TABLE}_log SET n = 10`);
        const corrected = person.query(`UPDATE ${TABLE} SET note = 'right' WHERE id = 1`);
        second.open();
        await corrected;
        await person.commit();

        await expect.poll(doneIds).toEqual([1, 2]);
        expect(source.rows).toEqual([{ id: 1, note: null }, { id: 2, note: null }, { id: 1, note: 'right' }]);
      } finally {
        await person.end();
        await sql(`DROP TABLE ${TABLE}_log`);
      }
    });

    it('fails the transaction that held it, and runs the next one', async () => {
      const lost = await limited.transaction(async (tx) => {
        await end((await tx.query(ID, [])).rows[0]?.['id']);
      });

      expect(lost.ok).toBe(false);
      expect((await limited.transaction((tx) => tx.query(ID, []))).ok).toBe(true);
    });
  });
});

describeMysql('DATABASE on a MySQL that has not seen the user log in since it started', () => {
  const USER = 'itest_cold';
  const PASSWORD = 'cold-pw';
  let root: mysql.Connection;

  async function login(extra: { readonly serverPublicKey?: string } = {}): Promise<{ readonly ok: boolean; readonly message: string }> {
    const { host, port, database } = requireMysql();
    const writer = createDestinationConnector('DATABASE', { vendor: DATABASE_VENDOR.MYSQL, host, port, database, username: USER, password: PASSWORD, query: 'SELECT 1', ...extra });
    const started = await writer.onStart();
    await writer.onStop();
    return { ok: started.ok, message: started.ok ? '' : started.error.message };
  }

  beforeAll(async () => {
    const { host, port } = requireMysql();
    root = await mysql.createConnection({ host, port, user: 'root', password: mysqlRootPassword, allowPublicKeyRetrieval: true });
  });

  beforeEach(async () => {
    // A new user is not in the server's password cache, as nobody is after a restart.
    await root.query(`DROP USER IF EXISTS ${USER}`);
    await root.query(`CREATE USER ${USER} IDENTIFIED BY '${PASSWORD}'`);
    await root.query(`GRANT SELECT ON ${requireMysql().database}.* TO ${USER}`);
  });

  afterAll(async () => {
    await root.query(`DROP USER IF EXISTS ${USER}`);
    await root.end();
  });

  it('CONN-DB-07: logs in without TLS with the key of the server', async () => {
    const [rows] = await root.query<mysql.RowDataPacket[]>("SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'");

    expect(await login({ serverPublicKey: String(rows[0]?.['Value']) })).toEqual({ ok: true, message: '' });
  });

  it('CONN-DB-07: refuses to ask the server for its key, and says what to set', async () => {
    const { ok, message } = await login();

    expect(ok).toBe(false);
    expect(message).toContain('turn on tls');
    expect(message).toContain('serverPublicKey');
  });
});
