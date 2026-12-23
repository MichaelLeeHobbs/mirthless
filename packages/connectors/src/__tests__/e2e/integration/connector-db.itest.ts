import { it, expect, beforeAll, afterAll } from 'vitest';
import { ConnectionPool, DatabaseDispatcher, clearChannelRegistry } from '../../../index.js';
import { deployChannel, teardownAll } from '../support/e2e-harness.js';
import { mllpSource, sendMllp } from '../support/tcp-helpers.js';
import { describeDb, requireDb } from './gates.js';
import { freePort } from '../../../__fixtures__/free-port.js';

const TABLE = 'e2e_db_dest';
const PORT = await freePort();

describeDb('Database destination connector (real Postgres)', () => {
  const pool = new ConnectionPool();

  beforeAll(async () => {
    const cfg = requireDb();
    const created = await pool.create({ ...cfg, maxConnections: 2 });
    if (!created.ok) throw created.error;
    await pool.query(`DROP TABLE IF EXISTS ${TABLE}`, []);
    await pool.query(`CREATE TABLE ${TABLE} (id serial PRIMARY KEY, message_id integer, payload text)`, []);
  });

  afterAll(async () => {
    await pool.query(`DROP TABLE IF EXISTS ${TABLE}`, []);
    await pool.destroy();
    clearChannelRegistry();
  });

  const destination = (query: string, useTransaction = false): DatabaseDispatcher => {
    const cfg = requireDb();
    return new DatabaseDispatcher({
      host: cfg.host, port: cfg.port, database: cfg.database, username: cfg.user, password: cfg.password,
      query, useTransaction, returnGeneratedKeys: false,
    });
  };

  it.each([
    ['a duplicate key', `INSERT INTO ${TABLE} (id, payload) VALUES (0, $\{content})`, 'duplicate key'],
    ['a missing table', `INSERT INTO ${TABLE}_missing (payload) VALUES ($\{content})`, 'does not exist'],
  ])('CPI-DST-22: gives %s as the answer of the database (#768)', async (_what, query, reason) => {
    await pool.query(`DELETE FROM ${TABLE}`, []);
    await pool.query(`INSERT INTO ${TABLE} (id, payload) VALUES (0, 'first')`, []);
    for (const useTransaction of [false, true]) {
      const dispatcher = destination(query, useTransaction);
      expect((await dispatcher.onStart()).ok).toBe(true);
      try {
        const result = await dispatcher.send({ channelId: 'c', messageId: 1, metaDataId: 1, content: 'x', dataType: 'RAW' }, AbortSignal.timeout(30_000));
        expect(result.value).toEqual({ status: 'ERROR', content: '', answered: true, errorMessage: expect.stringContaining(reason) as string });
      } finally {
        await dispatcher.onStop();
      }
    }
    await pool.query(`DELETE FROM ${TABLE}`, []);
  });

  it('inserts the transformed message into a real table via the Database dispatcher', async () => {
    const dispatcher = destination(`INSERT INTO ${TABLE} (message_id, payload) VALUES ($\{messageId}, $\{content})`);

    const channel = await deployChannel({
      channelId: '00000000-0000-0000-0000-conndb000001',
      dataType: 'RAW',
      source: mllpSource(PORT, { maxConnections: 10 }),
      transformer: "return String(msg) + '::db';",
      destinations: [{ metaDataId: 1, name: 'DB Out', connector: dispatcher }],
    });

    try {
      await sendMllp(PORT, 'MSH|^~\\&|DBTEST');

      let rows: readonly Record<string, unknown>[] = [];
      for (let i = 0; i < 200; i++) {
        const r = await pool.query(`SELECT message_id, payload FROM ${TABLE}`, []);
        if (r.ok && r.value.rows.length > 0) { rows = r.value.rows; break; }
        await new Promise((res) => setTimeout(res, 10));
      }

      expect(rows).toHaveLength(1);
      expect(String(rows[0]?.payload)).toBe('MSH|^~\\&|DBTEST::db');
    } finally {
      await teardownAll([channel]);
    }
  });
});
