// A write through a read-only source fails at the database even when the DB role could
// write. See docs/design/11-datasources.md.

import { DRIVER_VENDOR, type DbDriver } from '@galvanigraph/core-models';
import { createPool, type DatabasePool, type PoolConfig } from '@galvanigraph/connectors';

/** `password` is decrypted. */
export interface PooledDataSource {
  readonly id: string;
  readonly driver: DbDriver;
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly readOnly: boolean;
  readonly tls: boolean;
  readonly serverPublicKey: string;
  readonly maxConnections: number;
  readonly statementTimeoutMs: number;
  readonly maxRows: number;
}

interface CachedPool {
  /** Kept from its start, so that everyone who needs the pool meanwhile waits for this one. */
  readonly opened: Promise<DatabasePool>;
  readonly signature: string;
  /** The queries that need this pool, also those that wait for it to open. */
  readonly running: Set<Promise<unknown>>;
}

const IDLE_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 10_000;

/** Once nobody needs it: a pool that is closed serves none that still waits. One that did not open has nothing to close. */
async function close({ opened, running }: CachedPool): Promise<void> {
  await Promise.allSettled(running);
  const pool = await opened.catch(() => null);
  await pool?.destroy();
}

export class DataSourcePoolManager {
  private readonly pools = new Map<string, CachedPool>();

  /** Connection-affecting fields; a change rebuilds the pool. */
  private signatureOf(s: PooledDataSource): string {
    return [s.driver, s.host, s.port, s.database, s.user, s.password, s.tls, s.serverPublicKey, s.maxConnections, s.statementTimeoutMs].join('\0');
  }

  private poolOf(s: PooledDataSource): CachedPool {
    const signature = this.signatureOf(s);
    const cached = this.pools.get(s.id);
    if (cached?.signature === signature) return cached;
    const opened = cached ? close(cached).then(() => this.open(s)) : this.open(s);
    const entry: CachedPool = { opened, signature, running: new Set() };
    this.pools.set(s.id, entry);
    // The next query tries again.
    opened.catch(() => { if (this.pools.get(s.id) === entry) this.pools.delete(s.id); });
    return entry;
  }

  private async open(s: PooledDataSource): Promise<DatabasePool> {
    const pool = createPool(DRIVER_VENDOR[s.driver]);
    const config: PoolConfig = {
      host: s.host,
      port: s.port,
      database: s.database,
      user: s.user,
      password: s.password,
      maxConnections: s.maxConnections,
      idleTimeoutMs: IDLE_TIMEOUT_MS,
      connectionTimeoutMs: CONNECT_TIMEOUT_MS,
      statementTimeoutMs: s.statementTimeoutMs,
      tls: s.tls,
      serverPublicKey: s.serverPublicKey,
    };
    const created = await pool.create(config);
    if (!created.ok) throw new Error(created.error.message);
    return pool;
  }

  async runQuery(s: PooledDataSource, sql: string, params: readonly unknown[]): Promise<readonly Record<string, unknown>[]> {
    const { opened, running } = this.poolOf(s);
    const query = opened.then((pool) => (s.readOnly ? this.runReadOnly(pool, sql, params) : this.runReadWrite(pool, sql, params)));
    running.add(query);
    const rows = await query.finally(() => running.delete(query));
    if (rows.length > s.maxRows) {
      throw new Error(`Query returned ${String(rows.length)} rows, exceeding maxRows=${String(s.maxRows)} for this data source`);
    }
    return rows;
  }

  private async runReadOnly(pool: DatabasePool, sql: string, params: readonly unknown[]): Promise<readonly Record<string, unknown>[]> {
    const result = await pool.queryReadOnly(sql, params);
    if (!result.ok) throw new Error(result.error.message);
    return result.value.rows;
  }

  private async runReadWrite(pool: DatabasePool, sql: string, params: readonly unknown[]): Promise<readonly Record<string, unknown>[]> {
    const result = await pool.query(sql, params);
    if (!result.ok) throw new Error(result.error.message);
    return result.value.rows;
  }

  /** Call on update/delete. */
  async invalidate(id: string): Promise<void> {
    const cached = this.pools.get(id);
    if (!cached) return;
    this.pools.delete(id);
    await close(cached);
  }

  /** Call on server shutdown. */
  async shutdown(): Promise<void> {
    const all = [...this.pools.values()];
    this.pools.clear();
    await Promise.all(all.map(close));
  }
}

export const dataSourcePoolManager = new DataSourcePoolManager();
