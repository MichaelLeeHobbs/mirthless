// The data sources point at the test database itself. Needs CONTENT_ENCRYPTION_KEY.

import { beforeAll, afterAll, afterEach, expect, it } from 'vitest';
import { ConnectionPool } from '@galvanigraph/connectors';
import { describeIntegration, heldTransactions, loadServerModules, unwrap, waitForBlocked, type ServerModules } from './_setup.js';

function dbParts(): { host: string; port: number; database: string; user: string; password: string } {
  const url = new URL(process.env.DATABASE_URL ?? '');
  return {
    host: url.hostname,
    port: Number(url.port || '5432'),
    database: url.pathname.replace(/^\//, ''),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
}

describeIntegration('DataSourceService (real Postgres)', () => {
  let mods: ServerModules;
  const created: string[] = [];
  const { hold, end, endAll } = heldTransactions(() => mods.pool);

  beforeAll(async () => {
    mods = await loadServerModules();
  });

  afterEach(async () => {
    await endAll();
    const { db, schema, eq } = mods;
    for (const id of created.splice(0)) {
      await db.delete(schema.dataSources).where(eq(schema.dataSources.id, id));
    }
  });

  afterAll(async () => {
    await mods?.dataSourcePoolManager.shutdown();
    await mods?.pool.end();
  });

  async function makeSource(readOnly: boolean, overrides: Record<string, unknown> = {}): Promise<string> {
    const name = `itest-ds-${Math.random().toString(36).slice(2)}`;
    const summary = unwrap(await mods.DataSourceService.create({
      name, description: '', driver: 'postgres', ...dbParts(), readOnly, tls: false, serverPublicKey: '',
      maxConnections: 2, statementTimeoutMs: 10_000, maxRows: 10_000, ...overrides,
    }));
    created.push(summary.id);
    expect((summary as unknown as Record<string, unknown>)['password']).toBeUndefined();
    return name;
  }

  // Database connectors use this pool too. No server lets a connection in within 1 ms.
  it('gives a connection more time than the pool asks for (#444)', async () => {
    const pool = new ConnectionPool();
    unwrap(await pool.create({ ...dbParts(), maxConnections: 1, idleTimeoutMs: 1_000, connectionTimeoutMs: 1 }));
    await pool.destroy();
  });

  it('answers the scripts that wait for a pool when their source is changed or deleted meanwhile (#899)', async () => {
    const manager = mods.dataSourcePoolManager;
    const source = {
      ...dbParts(), id: 'itest-899', driver: 'postgres' as const, readOnly: true, tls: false, serverPublicKey: '',
      maxConnections: 1, statementTimeoutMs: 5_000, maxRows: 10,
    };
    const asked = [1, 2, 3].map((n) => manager.runQuery(source, 'SELECT $1::int AS n', [n]));
    await manager.invalidate(source.id);
    expect(await Promise.all(asked)).toEqual([[{ n: 1 }], [{ n: 2 }], [{ n: 3 }]]);
  });

  it('runs a read-only query end-to-end (encrypted creds round-trip)', async () => {
    const name = await makeSource(true);
    const rows = unwrap(await mods.DataSourceService.runQuery(name, 'SELECT 42 AS n', []));
    expect(rows).toEqual([{ n: 42 }]);
  });

  it('passes parameters positionally', async () => {
    const name = await makeSource(true);
    const rows = unwrap(await mods.DataSourceService.runQuery(name, 'SELECT $1::int AS a, $2::text AS b', [7, 'x']));
    expect(rows).toEqual([{ a: 7, b: 'x' }]);
  });

  it('blocks writes on a read-only data source', async () => {
    const name = await makeSource(true);
    const table = `_ro_${Math.random().toString(36).slice(2)}`;
    const result = await mods.DataSourceService.runQuery(name, `CREATE TEMP TABLE ${table}(i int)`, []);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toMatch(/read-only transaction/i);
  });

  it('blocks a multi-statement write that tries to COMMIT out of the read-only transaction', async () => {
    const name = await makeSource(true);
    const table = `_ro_${Math.random().toString(36).slice(2)}`;
    const result = await mods.DataSourceService.runQuery(name, `COMMIT; CREATE TABLE ${table}(i int)`, []);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toMatch(/multiple commands/i);
  });

  it('allows writes on a read-write data source', async () => {
    const name = await makeSource(false);
    const table = `_rw_${Math.random().toString(36).slice(2)}`;
    const result = await mods.DataSourceService.runQuery(name, `CREATE TEMP TABLE ${table}(i int)`, []);
    expect(result.ok).toBe(true);
  });

  it('rejects a result set larger than maxRows', async () => {
    const name = await makeSource(true, { maxRows: 3 });
    const result = await mods.DataSourceService.runQuery(name, 'SELECT * FROM generate_series(1, 10)', []);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toMatch(/exceeding maxRows/);
  });

  it('SEC-CRD-04: changes its connection only with a password, and keeps the stored one otherwise', async () => {
    const name = await makeSource(true);
    const id = created[0]!;

    const refused = await mods.DataSourceService.update(id, { host: 'other.example.test', maxRows: 7 });
    expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(unwrap(await mods.DataSourceService.getById(id))).toMatchObject({ host: dbParts().host, maxRows: 10_000 });

    const { host, port, database, user, password } = dbParts();
    unwrap(await mods.DataSourceService.update(id, { host, port, database, user, tls: false, maxRows: 7 }));
    expect(unwrap(await mods.DataSourceService.runQuery(name, 'SELECT 1 AS n', []))).toEqual([{ n: 1 }]);

    unwrap(await mods.DataSourceService.update(id, { host: 'other.example.test', password: 'typed' }));
    unwrap(await mods.DataSourceService.update(id, { host, password }));
    expect(unwrap(await mods.DataSourceService.runQuery(name, 'SELECT 2 AS n', []))).toEqual([{ n: 2 }]);
  });

  it('stores the key of a MySQL server, and another one asks for the password (#846)', async () => {
    await makeSource(true, { driver: 'mysql', serverPublicKey: 'pem' });
    const id = created[0]!;
    expect(unwrap(await mods.DataSourceService.getById(id))).toMatchObject({ driver: 'mysql', serverPublicKey: 'pem' });

    expect(await mods.DataSourceService.update(id, { serverPublicKey: 'other' })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    unwrap(await mods.DataSourceService.update(id, { serverPublicKey: 'other', password: 'typed' }));
    expect(unwrap(await mods.DataSourceService.getById(id)).serverPublicKey).toBe('other');
  });

  it('SEC-CRD-04: compares an update with the connection saved just before it', async () => {
    await makeSource(true);
    const id = created[0]!;
    const holder = await hold("UPDATE data_sources SET host = 'moved.example.test' WHERE id = $1", [id]);

    const update = mods.DataSourceService.update(id, { host: dbParts().host });
    await waitForBlocked(mods.pool, 'select');
    await end(holder, 'COMMIT');

    expect(await update).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('fails with NOT_FOUND after the data source is deleted (pool invalidated)', async () => {
    const name = await makeSource(true);
    const list = unwrap(await mods.DataSourceService.list());
    const id = list.find((s) => s.name === name)!.id;

    unwrap(await mods.DataSourceService.delete(id));
    created.splice(created.indexOf(id), 1);

    const result = await mods.DataSourceService.runQuery(name, 'SELECT 1', []);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toMatch(/not found/i);
  });
});
