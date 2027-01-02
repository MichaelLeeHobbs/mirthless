import { Socket, type LookupFunction } from 'node:net';
import pg from 'pg';
import { surviveConnectionLoss, tryCatch, type Result } from '@galvanigraph/core-util';
import { createConnectorLogger, type ConnectorLogger } from '../logger.js';
import { withReason } from '../nested-errors.js';
import { DATABASE_VENDOR } from './database-vendor.js';
import { POSTGRES_TYPES } from './postgres-values.js';
import { mayLeaveSomething } from './reads-only.js';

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
  /** Gives the addresses of the host, or refuses it. Without it the system's lookup does. */
  readonly lookup?: LookupFunction;
}

const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
/** For a pool whose client stops the statement: a destination has 30 s for a message, in which the server must also confirm the stop. */
export const STOPPED_STATEMENT_TIMEOUT_MS = 25_000;
/** How much later the client gives up than the server, so the server's answer is the one that arrives. */
const CLIENT_MARGIN_MS = 5_000;
const BATCH_ROWS = 1_000;
const CURSOR = 'galvanigraph_rows';
/** By name, because `SET` fails for one that an older server does not have. */
const NO_IDLE_LIMIT = "SELECT set_config(name, '0', true) FROM pg_settings WHERE name IN ('idle_in_transaction_session_timeout', 'transaction_timeout')";
const IN_TRANSACTION: ReadonlySet<string | null> = new Set(['T', 'E']);
/** PostgreSQL's code for a write to a row that changed after the transaction's snapshot. */
export const SNAPSHOT_CONFLICT = '40001';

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

/** pg makes its own socket, or calls `connect(port, host)` of one it is given. */
function socketWith(lookup: LookupFunction): Socket {
  const socket = new Socket();
  const connect = socket.connect.bind(socket);
  return Object.assign(socket, { connect: (port: number, host: string) => connect({ port, host, lookup }) });
}

/** Throws on error, so a failure rolls back the enclosing transaction. */
export interface TxQuery {
  query(sql: string, params: readonly unknown[]): Promise<QueryResult>;
}

/** A transaction that first takes rows, some of what may be very many. */
export interface TakingTx extends TxQuery {
  /**
   * The first rows of a query, at most `limit`; no others reach this process, but on MySQL those that a higher LIMIT of
   * the query's own asks for. Only for a query that `readsOnly`.
   */
  first(sql: string, limit: number): Promise<QueryResult['rows']>;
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
  /** {@link TakingTx.first} in a transaction that cannot write: the database refuses a query that writes, or locks rows. */
  firstReadOnly(sql: string, limit: number): Promise<Result<QueryResult['rows']>>;
  /** Reads the query in a transaction that cannot write; `fn` gets its rows as {@link ReadingTx.batches} gives them. */
  scanReadOnly<T>(sql: string, fn: (batches: AsyncIterable<QueryResult['rows']>) => Promise<T>): Promise<Result<T>>;
  /** Run `fn` in one transaction: committed when it resolves, rolled back when it throws. */
  transaction<T>(fn: (tx: TakingTx) => Promise<T>): Promise<Result<T>>;
  /**
   * As `transaction`, for work that is long between two statements. On PostgreSQL each statement sees the rows as they
   * were at the first, and one that would change a row changed since fails with {@link SNAPSHOT_CONFLICT}.
   */
  readingTransaction<T>(fn: (tx: ReadingTx) => Promise<T>): Promise<Result<T>>;
  destroy(): Promise<Result<void>>;
}

/** Of a statement that did so. What it wrote in an earlier transaction, which it ended, stays. */
export function leftOpen(end: string): Error {
  return new Error(`The statement began a transaction and did not end it, so what it wrote in it is undone. Add a ${end}`);
}

/**
 * Of several statements in one text, the first that returns rows, or else the count of the last that has one: a COMMIT
 * has none. pg's types leave the list out.
 */
function rowsOf(result: pg.QueryResult | readonly pg.QueryResult[]): QueryResult {
  const all = Array.isArray(result) ? result as readonly pg.QueryResult[] : [result as pg.QueryResult];
  const { rows, rowCount } = all.find(({ fields }) => fields?.length > 0) ?? all.filter((one) => one.rowCount !== null).at(-1) ?? all.at(-1)!;
  return { rows: rows as Record<string, unknown>[], rowCount: rowCount ?? 0 };
}

interface CursorTx extends TxQuery {
  /** Opens the cursor for a query. */
  declare(sql: string): Promise<void>;
}

/** False when the connection cannot be used again. DISCARD ALL can lose a role that ALTER ROLE gave the user for each login. */
async function renewed(client: pg.PoolClient): Promise<boolean> {
  try {
    for (const text of ['DISCARD ALL', 'RESET ROLE']) {
      const limited = { text, query_timeout: CLIENT_MARGIN_MS }; // pg reads it, but its types do not name it here
      await client.query(limited);
    }
    return true;
  } catch {
    return false;
  }
}

async function fetchFirst(tx: CursorTx, sql: string, limit: number): Promise<QueryResult['rows']> {
  await tx.declare(sql);
  const { rows } = await tx.query(`FETCH ${String(limit)} FROM ${CURSOR}`, []);
  await tx.query(`CLOSE ${CURSOR}`, []);
  return rows;
}

/** Closed at its end, because TRUNCATE refuses a table that a cursor is open on. */
async function* fetchAll(tx: CursorTx, sql: string): AsyncGenerator<QueryResult['rows']> {
  await tx.declare(sql);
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
      const { lookup } = config;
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
        ...(lookup === undefined ? {} : { stream: () => socketWith(lookup) }),
        // Server-side cancel of any statement exceeding the budget, plus a
        // client-side guard in case the socket itself hangs.
        statement_timeout: timeoutMs,
        query_timeout: timeoutMs + CLIENT_MARGIN_MS,
      });
      surviveConnectionLoss(this.pool, this.logger, { host: config.host, database: config.database });

      const client = await this.connection();
      client.release();
    });
  }

  /** The receiver holds row locks (FOR UPDATE SKIP LOCKED) across a batch's dispatch and ack, so a concurrent poller cannot claim the same rows. */
  async transaction<T>(fn: (tx: TakingTx) => Promise<T>): Promise<Result<T>> {
    return this.runInTransaction(['BEGIN'], false, (tx) => fn({ query: tx.query, first: (sql, limit) => fetchFirst(tx, sql, limit) }));
  }

  async firstReadOnly(sql: string, limit: number): Promise<Result<QueryResult['rows']>> {
    return this.runInTransaction(['BEGIN READ ONLY'], true, (tx) => fetchFirst(tx, sql, limit));
  }

  async scanReadOnly<T>(sql: string, fn: (batches: AsyncIterable<QueryResult['rows']>) => Promise<T>): Promise<Result<T>> {
    return this.runInTransaction(['BEGIN READ ONLY'], true, (tx) => fn(fetchAll(tx, sql)));
  }

  async readingTransaction<T>(fn: (tx: ReadingTx) => Promise<T>): Promise<Result<T>> {
    return this.runInTransaction(['BEGIN ISOLATION LEVEL REPEATABLE READ', NO_IDLE_LIMIT], false, (tx) => fn({ query: tx.query, batches: (sql) => fetchAll(tx, sql) }));
  }

  /** The extended query protocol takes one statement, so `COMMIT; DELETE FROM t` cannot end the read-only transaction. */
  async queryReadOnly(sql: string, params: readonly unknown[]): Promise<Result<QueryResult>> {
    return this.runInTransaction(['BEGIN READ ONLY'], true, (tx) => tx.query(sql, params));
  }

  private async connection(): Promise<pg.PoolClient> {
    if (!this.pool) {
      throw new Error('Pool not initialized — call create() first');
    }
    return this.pool.connect().catch((err: unknown) => { throw withReason(err); });
  }

  private async runInTransaction<T>(begin: readonly string[], extended: boolean, fn: (tx: CursorTx) => Promise<T>): Promise<Result<T>> {
    return tryCatch(async () => {
      const client = await this.connection();
      let marked = false;
      const mark = (sql: string): void => { marked ||= mayLeaveSomething(sql, DATABASE_VENDOR.POSTGRESQL); };
      const tx: CursorTx = {
        query: async (sql, params) => {
          mark(sql);
          return rowsOf(await client.query({ text: sql, values: [...params], ...(extended ? { queryMode: 'extended' as const } : {}) }));
        },
        declare: async (sql) => {
          mark(sql);
          // The extended protocol takes one statement: of two, the cursor would read only the first.
          const declare = { text: `DECLARE ${CURSOR} NO SCROLL CURSOR FOR ${sql}`, values: [], queryMode: 'extended' as const };
          await client.query(declare);
        },
      };
      let broken = false;
      try {
        for (const sql of begin) await client.query(sql);
        const value = await fn(tx);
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
        client.release(broken || (marked && !(await renewed(client))));
      }
    });
  }

  async query(sql: string, params: readonly unknown[]): Promise<Result<QueryResult>> {
    return tryCatch(async () => {
      const client = await this.connection();
      // Also after an error: a text can have begun a transaction before it.
      let close = true;
      try {
        const result = rowsOf(await client.query(sql, [...params]));
        if (IN_TRANSACTION.has(client.getTransactionStatus())) throw leftOpen('COMMIT');
        close = mayLeaveSomething(sql, DATABASE_VENDOR.POSTGRESQL) && !(await renewed(client));
        return result;
      } finally {
        client.release(close);
      }
    });
  }

  async acquireClient(): Promise<Result<pg.PoolClient>> {
    return tryCatch(() => this.connection());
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
