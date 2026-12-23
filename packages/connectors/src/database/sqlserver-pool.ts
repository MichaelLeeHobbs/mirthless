import { plural, stderr, tryCatch, type Result } from '@galvanigraph/core-util';
import type { DatabasePool, PoolConfig, QueryResult, ReadingTx, TakingTx, TxQuery } from './connection-pool.js';
import { isReadingSelect, readsOnly } from './reads-only.js';
import { SqlServerLink } from './sqlserver-link.js';
import { readValuesExactly } from './sqlserver-values.js';

/** A destination has 30 s for a message, in which the server must also confirm that it stopped a statement. */
const DEFAULT_STATEMENT_TIMEOUT_MS = 25_000;
const BATCH_ROWS = 1_000;
/** 1 when the database keeps the versions of rows that a snapshot needs (ALLOW_SNAPSHOT_ISOLATION). */
const SNAPSHOT_STATE = 'SELECT snapshot_isolation_state AS state FROM sys.databases WHERE database_id = DB_ID()';
/** The query reads another database too, and that one keeps no versions. */
const NO_SNAPSHOT_THERE = '3952';
/** What the server answers when it opens no cursor, because the text is not one SELECT, or ends in FOR XML or FOR JSON. */
const NO_CURSOR: ReadonlySet<unknown> = new Set(['16937', '16938', '6819', '13602']);
const ONE_SELECT = 'A read-only data source on SQL Server takes one SELECT: no procedure, no other statement, no NEXT VALUE FOR, no OPENQUERY, OPENROWSET or OPENDATASOURCE, and FOR JSON or FOR XML only in a subquery. Mark the data source read-write for anything else';

/** The server ends the transaction of a read with its rollback, whatever the query was. */
type End = 'COMMIT' | 'ROLLBACK';

interface Idle {
  readonly link: SqlServerLink;
  readonly expires: ReturnType<typeof setTimeout>;
}

const vendor = 'sqlserver';

/**
 * At most `limit` rows of one SELECT, and locks on no others. Not with SET ROWCOUNT, which also cuts what the functions of
 * the query read.
 */
async function first(link: SqlServerLink, sql: string, limit: number): Promise<QueryResult['rows']> {
  const rows: Record<string, unknown>[] = [];
  for await (const part of link.cursor(sql, [], { kind: 'FAST_FORWARD', size: limit })) {
    rows.push(...part.slice(0, limit - rows.length));
    if (rows.length === limit) break;
  }
  return rows;
}

/** What is no plain SELECT has no cursor, and is read whole. */
async function* batches(link: SqlServerLink, tx: TxQuery, sql: string): AsyncGenerator<QueryResult['rows']> {
  if (readsOnly(sql, vendor)) yield* link.cursor(sql, [], { kind: 'STATIC', size: BATCH_ROWS });
  else yield (await tx.query(sql, [])).rows;
}

export class SqlServerPool implements DatabasePool {
  private config: PoolConfig | null = null;
  private idle: Idle[] = [];
  /** Connections there are, or are being opened. */
  private size = 0;
  /** Each waits for a connection to come back. */
  private waiting: (() => void)[] = [];
  private inUse = new Set<Promise<unknown>>();
  /** Until a query shows that another database it reads has none. */
  private snapshots = true;

  async create(config: PoolConfig): Promise<Result<void>> {
    return tryCatch(async () => {
      readValuesExactly();
      this.config = config;
      this.snapshots = true;
      await this.use(async () => undefined);
    });
  }

  private async use<T>(work: (link: SqlServerLink) => Promise<T>): Promise<T> {
    const { inUse } = this;
    const running = this.take().then(async (link) => {
      try {
        return await work(link);
      } finally {
        this.give(link);
      }
    });
    inUse.add(running);
    try {
      return await running;
    } finally {
      inUse.delete(running);
    }
  }

  private async take(): Promise<SqlServerLink> {
    const since = performance.now();
    for (;;) {
      const { config } = this;
      if (config === null) throw new Error('Pool not initialized — call create() first');
      const known = this.idle.pop();
      if (known !== undefined) {
        clearTimeout(known.expires);
        if (await this.renewed(known.link)) return known.link;
      } else if (this.size < config.maxConnections) {
        return this.open(config);
      } else {
        await this.freed(config.connectionTimeoutMs, since);
      }
    }
  }

  /** Not longer than it may take to connect, as pg's pool: whoever asked may have given up, and tried again elsewhere. */
  private async freed(limitMs: number, since: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const wake = (): void => {
        clearTimeout(late);
        resolve();
      };
      const late = setTimeout(() => {
        this.waiting = this.waiting.filter((waiting) => waiting !== wake);
        reject(new Error(`No connection came free within ${plural(limitMs / 1_000, 'second')}, so the statement was not run`));
      }, limitMs - (performance.now() - since));
      this.waiting.push(wake);
    });
  }

  private async open(config: PoolConfig): Promise<SqlServerLink> {
    this.size += 1;
    try {
      return await SqlServerLink.open(config, config.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS);
    } catch (err) {
      this.gone();
      throw err;
    }
  }

  /** Also finds out whether the server ended the connection while nobody used it. */
  private async renewed(link: SqlServerLink): Promise<boolean> {
    try {
      await link.reset();
      return true;
    } catch {
      link.close();
      this.gone();
      return false;
    }
  }

  private gone(): void {
    this.size -= 1;
    this.waiting.shift()?.();
  }

  private give(link: SqlServerLink): void {
    const { config } = this;
    if (config === null || link.closed || link.inTransaction) {
      link.close();
      this.gone();
      return;
    }
    const expires = setTimeout(() => {
      this.idle = this.idle.filter((idle) => idle.link !== link);
      link.close();
      this.gone();
    }, config.idleTimeoutMs);
    expires.unref();
    this.idle.push({ link, expires });
    this.waiting.shift()?.();
  }

  async query(sql: string, params: readonly unknown[]): Promise<Result<QueryResult>> {
    return tryCatch(() => this.use(async (link) => {
      const result = await link.run(sql, params);
      // The connection is closed after this, which undoes it.
      if (link.inTransaction) throw new Error('The statement began a transaction and did not end it, so what it wrote is undone. Add a COMMIT TRANSACTION');
      return result;
    }));
  }

  async transaction<T>(fn: (tx: TakingTx) => Promise<T>): Promise<Result<T>> {
    return this.inTransaction('READ COMMITTED', 'COMMIT', (tx, link) => fn({ ...tx, first: (sql, limit) => first(link, sql, limit) }));
  }

  async firstReadOnly(sql: string, limit: number): Promise<Result<QueryResult['rows']>> {
    return this.inTransaction('READ COMMITTED', 'ROLLBACK', (_tx, link) => first(link, sql, limit));
  }

  async scanReadOnly<T>(sql: string, fn: (rows: AsyncIterable<QueryResult['rows']>) => Promise<T>): Promise<Result<T>> {
    return this.inTransaction('READ COMMITTED', 'ROLLBACK', (_tx, link) => fn(link.cursor(sql, [], { kind: 'STATIC', size: BATCH_ROWS })));
  }

  /** The server opens a cursor for a SELECT only, so `COMMIT; DELETE FROM t` cannot end the transaction and write. */
  async queryReadOnly(sql: string, params: readonly unknown[]): Promise<Result<QueryResult>> {
    // `;WITH` is common, and the server counts what is before the sign as a statement.
    const query = sql.replace(/^[\s;]+/, '');
    if (!isReadingSelect(query)) return { ok: false, value: null, error: stderr(new Error(ONE_SELECT)) };
    const result = await this.inTransaction('READ COMMITTED', 'ROLLBACK', async (_tx, link) => {
      const rows: Record<string, unknown>[] = [];
      for await (const batch of link.cursor(query, params, { kind: 'FAST_FORWARD', size: BATCH_ROWS, inAllMs: this.config?.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS })) for (const row of batch) rows.push(row);
      return { rows, rowCount: rows.length };
    });
    if (result.ok || !NO_CURSOR.has((result.error as { readonly code?: unknown }).code)) return result;
    return { ok: false, value: null, error: stderr(new Error(ONE_SELECT, { cause: result.error })) };
  }

  async readingTransaction<T>(fn: (tx: ReadingTx) => Promise<T>): Promise<Result<T>> {
    const result = await this.inTransaction('SNAPSHOT', 'COMMIT', (tx, link) => fn({ ...tx, batches: (sql) => batches(link, tx, sql) }));
    if (!result.ok && (result.error as { readonly code?: unknown }).code === NO_SNAPSHOT_THERE) this.snapshots = false;
    return result;
  }

  private async inTransaction<T>(isolation: 'READ COMMITTED' | 'SNAPSHOT', end: End, fn: (tx: TxQuery, link: SqlServerLink) => Promise<T>): Promise<Result<T>> {
    return tryCatch(() => this.use(async (link) => {
      const level = isolation === 'SNAPSHOT' && this.snapshots && (await link.run(SNAPSHOT_STATE, [])).rows[0]?.['state'] === 1 ? isolation : 'READ COMMITTED';
      await link.run(`SET TRANSACTION ISOLATION LEVEL ${level}; BEGIN TRANSACTION`, []);
      const query = async (sql: string, params: readonly unknown[]): Promise<QueryResult> => {
        link.checkTransaction();
        return link.run(sql, params);
      };
      try {
        const value = await fn({ query }, link);
        if (end === 'COMMIT') await link.commit();
        return value;
      } finally {
        // One that fails leaves the transaction open, and `give` closes such a connection.
        if (!link.closed && link.inTransaction) await link.run('ROLLBACK TRANSACTION', []).catch(() => undefined);
      }
    }));
  }

  /** Waits for what is in use, as pg's pool does. */
  async destroy(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.config = null;
      for (const wake of this.waiting.splice(0)) wake();
      while (this.inUse.size > 0) await Promise.allSettled(this.inUse);
      for (const { link, expires } of this.idle.splice(0)) {
        clearTimeout(expires);
        link.close();
        this.size -= 1;
      }
    });
  }
}
