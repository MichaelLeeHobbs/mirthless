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
  readonly pool: DatabasePool;
  readonly signature: string;
}

const IDLE_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 10_000;

export class DataSourcePoolManager {
  private readonly pools = new Map<string, CachedPool>();

  /** Connection-affecting fields; a change rebuilds the pool. */
  private signatureOf(s: PooledDataSource): string {
    return [s.driver, s.host, s.port, s.database, s.user, s.password, s.tls, s.serverPublicKey, s.maxConnections, s.statementTimeoutMs].join('\0');
  }

  private async getPool(s: PooledDataSource): Promise<DatabasePool> {
    const signature = this.signatureOf(s);
    const cached = this.pools.get(s.id);
    if (cached && cached.signature === signature) return cached.pool;
    if (cached) {
      this.pools.delete(s.id);
      await cached.pool.destroy();
    }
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
    this.pools.set(s.id, { pool, signature });
    return pool;
  }

  async runQuery(s: PooledDataSource, sql: string, params: readonly unknown[]): Promise<readonly Record<string, unknown>[]> {
    const pool = await this.getPool(s);
    const rows = s.readOnly ? await this.runReadOnly(pool, sql, params) : await this.runReadWrite(pool, sql, params);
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
    await cached.pool.destroy();
  }

  /** Call on server shutdown. */
  async shutdown(): Promise<void> {
    const all = [...this.pools.values()];
    this.pools.clear();
    await Promise.all(all.map((c) => c.pool.destroy()));
  }
}

export const dataSourcePoolManager = new DataSourcePoolManager();
