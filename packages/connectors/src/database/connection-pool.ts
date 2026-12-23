import pg from 'pg';
import { surviveConnectionLoss, tryCatch, type Result } from '@galvanigraph/core-util';
import { createConnectorLogger, type ConnectorLogger } from '../logger.js';
import { POSTGRES_TYPES } from './postgres-values.js';

export interface PoolConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly maxConnections: number;
  readonly idleTimeoutMs: number;
  readonly connectionTimeoutMs: number;
  /** Enforced by the server, so a stuck poll cannot wedge the connector. */
  readonly statementTimeoutMs?: number;
  /** Verifies against the system trust store. Without it, rows and credentials travel in plain text. */
  readonly tls?: boolean;
  /** MySQL only: see `serverKey` in mysql-pool.ts. */
  readonly serverPublicKey?: string;
}

const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
/** How much later the client gives up than the server, so the server's answer is the one that arrives. */
const CLIENT_MARGIN_MS = 5_000;
const BATCH_ROWS = 1_000;
const CURSOR = 'galvanigraph_rows';
/** By name, because `SET` fails for one that an older server does not have. */
const NO_IDLE_LIMIT = "SELECT set_config(name, '0', true) FROM pg_settings WHERE name IN ('idle_in_transaction_session_timeout', 'transaction_timeout')";
/** PostgreSQL's code for a write to a row that changed after the transaction's snapshot. */
export const SNAPSHOT_CONFLICT = '40001';

/**
 * Whether the server itself refused what failed, a COMMIT too, so that nothing of the transaction is kept. False
 * when no answer came, or one that leaves it open: PostgreSQL's 08, 40003 and 57P are a lost or ended connection.
 */
export function isRefusedByServer(error: Error): boolean {
  const { code } = error as { readonly code?: unknown };
  if (typeof code !== 'string') return false;
  if (code.startsWith('ER_')) return code !== 'ER_SERVER_SHUTDOWN';
  return /^(?=.*\d)[0-9A-Z]{5}$/.test(code) && !/^(?:08|40003|57P)/.test(code);
}

export interface ConnectorConnection {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly username: string;
  readonly password: string;
  readonly tls?: boolean;
  readonly serverPublicKey?: string;
}

export function toPoolConfig(connection: ConnectorConnection, statementTimeoutMs?: number): PoolConfig {
  return {
    host: connection.host,
    port: connection.port,
    database: connection.database,
    user: connection.username,
    password: connection.password,
    maxConnections: 5,
    idleTimeoutMs: 30_000,
    connectionTimeoutMs: 10_000,
    tls: connection.tls === true,
    ...(connection.serverPublicKey === undefined ? {} : { serverPublicKey: connection.serverPublicKey }),
    ...(statementTimeoutMs === undefined ? {} : { statementTimeoutMs }),
  };
}

export interface QueryResult {
  readonly rows: readonly Record<string, unknown>[];
  readonly rowCount: number;
}

/** Throws on error, so a failure rolls back the enclosing transaction. */
export interface TxQuery {
  query(sql: string, params: readonly unknown[]): Promise<QueryResult>;
}

/** A transaction that first reads a result of any size. */
export interface ReadingTx extends TxQuery {
  /** Every row the query returns. PostgreSQL gives them in batches; MySQL's driver has no cursor, so all at once (D-518). */
  batches(sql: string): AsyncIterable<QueryResult['rows']>;
}

export interface DatabasePool {
  create(config: PoolConfig): Promise<Result<void>>;
  query(sql: string, params: readonly unknown[]): Promise<Result<QueryResult>>;
  /** One statement in a transaction that cannot write. */
  queryReadOnly(sql: string, params: readonly unknown[]): Promise<Result<QueryResult>>;
  /** Run `fn` in one transaction: committed when it resolves, rolled back when it throws. */
  transaction<T>(fn: (tx: TxQuery) => Promise<T>): Promise<Result<T>>;
  /**
   * As `transaction`, for work that is long between two statements. On PostgreSQL each statement sees the rows as they
   * were at the first, and one that would change a row changed since fails with {@link SNAPSHOT_CONFLICT}.
   */
  readingTransaction<T>(fn: (tx: ReadingTx) => Promise<T>): Promise<Result<T>>;
  destroy(): Promise<Result<void>>;
}

/** Closed at its end, because TRUNCATE refuses a table that a cursor is open on. */
async function* fetchAll(client: pg.PoolClient, tx: TxQuery, sql: string): AsyncGenerator<QueryResult['rows']> {
  // The extended protocol takes one statement: of two, the cursor would read only the first.
  const declare = { text: `DECLARE ${CURSOR} NO SCROLL CURSOR FOR ${sql}`, values: [], queryMode: 'extended' as const };
  await client.query(declare);
  let read = BATCH_ROWS;
  while (read === BATCH_ROWS) {
    const { rows } = await tx.query(`FETCH ${String(BATCH_ROWS)} FROM ${CURSOR}`, []);
    read = rows.length;
    if (read > 0) yield rows;
  }
  await tx.query(`CLOSE ${CURSOR}`, []);
}

export class ConnectionPool implements DatabasePool {
  private pool: pg.Pool | null = null;

  constructor(private readonly logger: ConnectorLogger = createConnectorLogger('DATABASE')) {}

  async create(config: PoolConfig): Promise<Result<void>> {
    return tryCatch(async () => {
      const timeoutMs = config.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
      this.pool = new pg.Pool({
        host: config.host,
        port: config.port,
        database: config.database,
        user: config.user,
        password: config.password,
        max: config.maxConnections,
        idleTimeoutMillis: config.idleTimeoutMs,
        connectionTimeoutMillis: config.connectionTimeoutMs,
        ssl: config.tls === true ? { rejectUnauthorized: true } : false,
        types: POSTGRES_TYPES,
        // Server-side cancel of any statement exceeding the budget, plus a
        // client-side guard in case the socket itself hangs.
        statement_timeout: timeoutMs,
        query_timeout: timeoutMs + CLIENT_MARGIN_MS,
      });
      surviveConnectionLoss(this.pool, this.logger, { host: config.host, database: config.database });

      const client = await this.pool.connect();
      client.release();
    });
  }

  /** The receiver holds row locks (FOR UPDATE SKIP LOCKED) across a batch's dispatch and ack, so a concurrent poller cannot claim the same rows. */
  async transaction<T>(fn: (tx: TxQuery) => Promise<T>): Promise<Result<T>> {
    return this.runInTransaction('BEGIN', false, fn);
  }

  async readingTransaction<T>(fn: (tx: ReadingTx) => Promise<T>): Promise<Result<T>> {
    return this.runInTransaction('BEGIN ISOLATION LEVEL REPEATABLE READ', false, async (tx, client) => {
      await tx.query(NO_IDLE_LIMIT, []);
      return fn({ ...tx, batches: (sql) => fetchAll(client, tx, sql) });
    });
  }

  /** The extended query protocol takes one statement, so `COMMIT; DELETE FROM t` cannot end the read-only transaction. */
  async queryReadOnly(sql: string, params: readonly unknown[]): Promise<Result<QueryResult>> {
    return this.runInTransaction('BEGIN READ ONLY', true, (tx) => tx.query(sql, params));
  }

  private async runInTransaction<T>(begin: string, extended: boolean, fn: (tx: TxQuery, client: pg.PoolClient) => Promise<T>): Promise<Result<T>> {
    return tryCatch(async () => {
      if (!this.pool) {
        throw new Error('Pool not initialized — call create() first');
      }
      const client = await this.pool.connect();
      const tx: TxQuery = {
        query: async (sql, params) => {
          const result = await client.query({ text: sql, values: [...params], ...(extended ? { queryMode: 'extended' as const } : {}) });
          return { rows: result.rows as Record<string, unknown>[], rowCount: result.rowCount ?? 0 };
        },
      };
      let broken = false;
      try {
        await client.query(begin);
        const value = await fn(tx, client);
        await client.query('COMMIT');
        return value;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Subordinate to the original error, which is the one to surface. The connection
          // may still be in the transaction, so it is closed instead of used again.
          broken = true;
        }
        throw err;
      } finally {
        client.release(broken);
      }
    });
  }

  async query(sql: string, params: readonly unknown[]): Promise<Result<QueryResult>> {
    return tryCatch(async () => {
      if (!this.pool) {
        throw new Error('Pool not initialized — call create() first');
      }
      const result = await this.pool.query(sql, [...params]);
      return {
        rows: result.rows as Record<string, unknown>[],
        rowCount: result.rowCount ?? 0,
      };
    });
  }

  async acquireClient(): Promise<Result<pg.PoolClient>> {
    return tryCatch(async () => {
      if (!this.pool) {
        throw new Error('Pool not initialized — call create() first');
      }
      return this.pool.connect();
    });
  }

  async destroy(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (this.pool) {
        await this.pool.end();
        this.pool = null;
      }
    });
  }
}
