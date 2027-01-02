// Serves MySQL and MariaDB.

import { createPublicKey } from 'node:crypto';
import * as net from 'node:net';
import { checkServerIdentity, type PeerCertificate } from 'node:tls';
import mysql from 'mysql2/promise';
import { plural, settleWithin, stderr, tryCatch, type Result } from '@galvanigraph/core-util';
import { withReason } from '../nested-errors.js';
import { TimeoutError, withTimeout } from '../timeout.js';
import { STOPPED_STATEMENT_TIMEOUT_MS, leftOpen, type DatabasePool, type PoolConfig, type QueryResult, type ReadingTx, type TakingTx, type TxQuery } from './connection-pool.js';
import { DATABASE_VENDOR } from './database-vendor.js';
import { ED25519_PLUGIN, ed25519Login } from './ed25519-login.js';
import { isMysqlQuery, mayLeaveSomething } from './reads-only.js';

/** How much sooner the server gives up than the client, so the server's error is the one that arrives. */
const SERVER_MARGIN_MS = 5_000;
/** The server's name for itself, so a stop meant for one server behind a proxy never reaches another. */
const SERVER_NAME_SQL = "SELECT CONCAT_WS(':', @@hostname, @@port, @@server_id) AS name, CONNECTION_ID() AS id";
const UNKNOWN_VARIABLE = 1193;
/** The bit of the status that the server sends with each answer. */
const IN_TRANSACTION = 1;
/** In a comment too, which the server may run. A query or a write can name a column so. */
const SETS_ROLE = /^(?!\s*(?:select|with|insert|update|delete|replace)\b)[^]*\brole\b/i;
/** What mysql2 asks for when it connects, which a reset does not bring back. */
const CHARSET = 'utf8mb4 COLLATE utf8mb4_unicode_ci';
const ONE_QUERY = 'A read-only data source on MySQL takes one query: a SELECT, which may start with WITH, or TABLE, VALUES, SHOW, DESCRIBE or EXPLAIN, '
  + 'with no INTO OUTFILE or DUMPFILE and no comment that the server runs (/*! */). Mark the data source read-write for anything else';

type Queryable = Pick<mysql.PoolConnection, 'execute' | 'query'>;

/** What stops a connection's statement on the server. */
interface Session {
  /** Null when the server calls the connection otherwise than it did when it was opened: a proxy is in between, and a KILL is not for it. */
  readonly id: number | null;
  readonly server: string;
}

interface Connection {
  readonly connection: mysql.PoolConnection;
  readonly session: Session;
  /** A statement got no answer, or a stop that was sent did not: nothing more may be run on it. */
  lost: boolean;
  /** A stop was sent. */
  stopped: boolean;
  /** Settings, locks or temporary tables of the session may be left. */
  marked: boolean;
  /** It may have another role, which a reset does not take back. */
  otherRole: boolean;
}

/**
 * A write returns its affected row count and, as its one row, the generated id. A statement
 * without parameters is sent as written: the prepared protocol does not take SAVEPOINT everywhere.
 */
async function run(target: Queryable, sql: string, params: readonly unknown[], timeoutMs: number): Promise<QueryResult> {
  // mysql2 refuses undefined; pg sends it as NULL, and so do we.
  const values = params.map((p) => (p === undefined ? null : p)) as mysql.ExecuteValues & unknown[];
  // mysql2's own timeout does not cover preparing the statement.
  const [result] = await withTimeout(values.length > 0 ? target.execute(sql, values) : target.query(sql), timeoutMs, 'MySQL statement');
  if (Array.isArray(result)) {
    // A CALL gives a list: every result of the procedure, and its status at the end. Mirth reads the first result too.
    const rows = (Array.isArray(result[0]) ? result[0] : result) as Record<string, unknown>[];
    return { rows, rowCount: rows.length };
  }
  const header = result as mysql.ResultSetHeader;
  return { rows: header.insertId ? [{ insertId: header.insertId }] : [], rowCount: header.affectedRows };
}

/** The connection of the driver, which the pool gives out again and again in a new wrapper. */
const underlyingOf = (connection: mysql.PoolConnection): { readonly serverStatus: number } =>
  (connection as unknown as { readonly connection: { readonly serverStatus: number } }).connection;

/** A timeout or a lost connection, after which the connection's state is unknown. A plain SQL error (a duplicate key) is not. */
function isBroken(err: unknown): boolean {
  const e = err as { fatal?: unknown; code?: unknown } | null;
  return e?.fatal === true || err instanceof TimeoutError;
}

async function serverSession(connection: Queryable & Pick<mysql.Connection, 'threadId'>, timeoutMs: number): Promise<Session> {
  const { rows } = await run(connection, SERVER_NAME_SQL, [], timeoutMs);
  const id = Number(rows[0]?.['id']);
  return { id: id === connection.threadId ? id : null, server: String(rows[0]?.['name']) };
}

const KEY_NEEDED = 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED';
const KEY_NEEDED_TEXT = 'MySQL wants the password encrypted for this login, and the connection has neither TLS nor the public key of the server. '
  + 'It does so for the first login after it restarts, and also when the username or password is wrong. If they are right, '
  + "turn on tls, or set serverPublicKey to the value of SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key' on that server";

/**
 * The key someone set. mysql2 can also ask the server for it (`allowPublicKeyRetrieval`), but over a plain
 * connection anyone in between can answer with a key of their own and read the password.
 */
function serverKey({ tls, serverPublicKey = '' }: PoolConfig): { readonly serverPublicKey?: string } {
  const pem = serverPublicKey.trim();
  if (tls === true || pem === '') return {};
  try {
    // Node takes a private key too, and nothing masks this setting.
    if (!pem.includes('PRIVATE KEY') && createPublicKey(pem).asymmetricKeyType === 'rsa') return { serverPublicKey: pem };
  } catch {
    // Reported below: OpenSSL's text does not say which setting it is about.
  }
  throw new Error('serverPublicKey is not an RSA public key in PEM form (-----BEGIN PUBLIC KEY-----)');
}

/**
 * A certificate must be for the host as well as from a trusted CA. mysql2 does not tell Node which
 * address it connects to, and Node then checks for "localhost", unless the socket under the TLS
 * one has the `_host` that Node gives it for a name.
 */
function socketOptions({ host, port, tls, lookup }: PoolConfig): mysql.ConnectionOptions {
  const ssl = tls === true ? { ssl: { rejectUnauthorized: true, verifyIdentity: true } } : {};
  const named = tls === true && net.isIP(host) !== 0 ? { _host: host } : undefined;
  if (named === undefined && lookup === undefined) return ssl;
  const target = { host, port, noDelay: true, keepAlive: true, ...(lookup === undefined ? {} : { lookup }) };
  return { ...ssl, stream: () => Object.assign(net.connect(target), named) };
}

/** Undefined when it failed for another reason. */
function wrongNameText(err: unknown, host: string): string | undefined {
  const cert = (err as { cert?: PeerCertificate } | null)?.cert;
  if (!cert || checkServerIdentity(host, cert) === undefined) return undefined;
  return `The certificate of the MySQL server is not for ${host}, but for ${cert.subjectaltname ?? cert.subject.CN ?? 'no name'}. `
    + 'Set host to a name the certificate has, or give the server a certificate for this one';
}

/**
 * Not mysql2's stream: while messages are processed it stands still, the server then cuts the connection or stops the
 * query, and mysql2 ends the stream with no error, so the poll would never end (D-518).
 */
async function* readWhole(tx: TxQuery, sql: string): AsyncGenerator<QueryResult['rows']> {
  yield (await tx.query(sql, [])).rows;
}

export class MysqlPool implements DatabasePool {
  private pool: mysql.Pool | null = null;
  private options: mysql.ConnectionOptions = {};
  /** When the server stops a statement. */
  private serverMs = STOPPED_STATEMENT_TIMEOUT_MS;
  private connectMs = 0;
  /** Connections whose session limits are set, by their underlying connection. */
  private readonly sessions = new WeakMap<object, Session>();
  /**
   * What closes a connection that nobody used for a while, by its underlying connection. mysql2 does it itself only for
   * a pool that keeps fewer idle connections than it may open, and then also closes some that were used a moment ago.
   */
  private readonly idle = new WeakMap<object, NodeJS.Timeout>();
  private idleMs = 0;
  /** What runs on the pool. */
  private inUse = new Set<Promise<unknown>>();

  async create(config: PoolConfig): Promise<Result<void>> {
    return tryCatch(async () => {
      this.serverMs = config.statementTimeoutMs ?? STOPPED_STATEMENT_TIMEOUT_MS;
      this.connectMs = config.connectionTimeoutMs;
      this.idleMs = config.idleTimeoutMs;
      this.options = {
        host: config.host,
        port: config.port,
        database: config.database,
        user: config.user,
        password: config.password,
        connectTimeout: config.connectionTimeoutMs,
        ...socketOptions(config),
        ...serverKey(config),
        authPlugins: { [ED25519_PLUGIN]: ed25519Login(config.password) },
        // A mode that mysql2 asks for when it connects. A reset takes it back, and then COUNT (*) is a syntax error.
        flags: ['-IGNORE_SPACE'],
        // Values stay exact: big integers, decimals and dates come back as text.
        supportBigNumbers: true,
        bigNumberStrings: true,
        decimalNumbers: false,
        dateStrings: true,
      };
      this.inUse = new Set();
      this.pool = mysql.createPool({ ...this.options, connectionLimit: config.maxConnections, gracefulEnd: true });
      await this.finish(await this.connection());
    });
  }

  /** When nobody waits for the server's answer any more. */
  private get timeoutMs(): number {
    return this.serverMs + SERVER_MARGIN_MS;
  }

  /** Not longer than it may take to connect, as pg's pool: whoever asked may have given up, and tried again elsewhere. */
  private async acquire(pool: mysql.Pool): Promise<mysql.PoolConnection> {
    const asked = pool.getConnection();
    try {
      return await withTimeout(asked, this.connectMs, 'MySQL connection');
    } catch (err) {
      if (!(err instanceof TimeoutError)) throw err;
      asked.then((late) => { this.release(late); }, () => undefined);
      throw new Error(`No connection to the MySQL server within ${plural(this.connectMs / 1_000, 'second')}, so the statement was not run`, { cause: err });
    }
  }

  private async connection(): Promise<Connection> {
    if (!this.pool) throw new Error('Pool not initialized — call create() first');
    const connection = await this.acquire(this.pool).catch((err: unknown) => {
      const text = (err as { code?: unknown } | null)?.code === KEY_NEEDED ? KEY_NEEDED_TEXT : wrongNameText(err, String(this.options.host));
      throw text === undefined ? withReason(err) : new Error(text, { cause: err });
    });
    const underlying = underlyingOf(connection);
    clearTimeout(this.idle.get(underlying));
    const known = this.sessions.get(underlying);
    if (known) return { connection, session: known, lost: false, stopped: false, marked: false, otherRole: false };
    try {
      await this.prepare(connection);
      const session = await serverSession(connection, this.connectMs);
      this.sessions.set(underlying, session);
      return { connection, session, lost: false, stopped: false, marked: false, otherRole: false };
    } catch (err) {
      connection.destroy();
      throw err;
    }
  }

  /**
   * What the server stops by itself: waiting for a row, waiting for a table, and a long SELECT (on MariaDB any long
   * statement). A server can be set to begin with autocommit off, and then a write is undone when the connection closes.
   * A reset leaves the database of the last USE, and takes the charset of the server, which can be latin1.
   */
  private async prepare(connection: mysql.PoolConnection): Promise<void> {
    const seconds = Math.ceil(this.serverMs / 1_000);
    const set = (sql: string): Promise<QueryResult> => run(connection, sql, [], this.connectMs);
    await set(`USE \`${String(this.options.database).replaceAll('`', '``')}\``);
    await set(`SET NAMES ${CHARSET}, SESSION autocommit = 1, SESSION innodb_lock_wait_timeout = ${String(seconds)}, SESSION lock_wait_timeout = ${String(seconds)}`);
    try {
      await set(`SET SESSION max_execution_time = ${String(this.serverMs)}`);
    } catch (err) {
      if ((err as { errno?: unknown }).errno !== UNKNOWN_VARIABLE) throw err;
      // MariaDB's, in seconds.
      await set(`SET SESSION max_statement_time = ${String(this.serverMs / 1_000)}`);
    }
  }

  /** Hand a connection back, or close it when it may be in mid-statement, or a stop may still reach it. */
  private async finish(on: Connection): Promise<void> {
    const close = on.lost || on.stopped || on.otherRole;
    if (on.marked && !close) await this.reset(on);
    if (close || on.lost) on.connection.destroy();
    else this.release(on.connection);
  }

  private release(connection: mysql.PoolConnection): void {
    const underlying = underlyingOf(connection);
    clearTimeout(this.idle.get(underlying));
    this.idle.set(underlying, setTimeout(() => { void connection.end(); }, this.idleMs).unref());
    connection.release();
  }

  /**
   * As a new connection, once `prepare` has run again. Not `changeUser`, which would do it at once: when the server then
   * wants the password encrypted and no key is set, mysql2 throws where nothing can catch it, and the process ends.
   */
  private async reset(on: Connection): Promise<void> {
    this.sessions.delete(underlyingOf(on.connection));
    await withTimeout(on.connection.reset(), SERVER_MARGIN_MS, 'MySQL reset').catch(() => { on.lost = true; });
  }

  private async answered(on: Connection, sql: string, params: readonly unknown[]): Promise<QueryResult> {
    if (on.lost) throw new Error('The MySQL connection was lost');
    try {
      return await run(on.connection, sql, params, this.timeoutMs);
    } catch (err) {
      if (!isBroken(err)) throw err;
      on.lost = true;
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`${reason}; the server gave no answer, so the statement may still take effect`, { cause: err });
    }
  }

  /**
   * The client timeout alone does not stop a statement: it would commit after the client gave up,
   * and the queue's retry would write the row twice. So the server is told to stop it, and its
   * answer, stopped or done, is the result. Without an answer the error says so.
   */
  private async statement(on: Connection, sql: string, params: readonly unknown[]): Promise<QueryResult> {
    if (mayLeaveSomething(sql, DATABASE_VENDOR.MYSQL)) {
      on.marked = true;
      if (SETS_ROLE.test(sql)) on.otherRole = true;
    }
    let ended = false;
    let stopping: Promise<void> = Promise.resolve();
    const timer = setTimeout(() => {
      stopping = this.stop(on, () => ended);
    }, this.serverMs);
    try {
      return await this.answered(on, sql, params);
    } finally {
      ended = true;
      clearTimeout(timer);
      // A stop still on its way could reach the next statement, or the COMMIT.
      if (!(await settleWithin(stopping, SERVER_MARGIN_MS))) on.lost = true;
    }
  }

  /**
   * On a connection of its own: all of the pool's may be waiting. Never rejects: the statement's own
   * answer, or none, is reported.
   */
  private async stop(on: Connection, ended: () => boolean): Promise<void> {
    const { id, server } = on.session;
    if (id === null) return;
    try {
      const connection = await mysql.createConnection({ ...this.options, connectTimeout: SERVER_MARGIN_MS });
      try {
        const here = await serverSession(connection, SERVER_MARGIN_MS);
        if (here.server !== server || ended()) return;
        on.stopped = true;
        await run(connection, `KILL QUERY ${String(id)}`, [], SERVER_MARGIN_MS);
      } finally {
        connection.destroy();
      }
    } catch {
      // Not stopped, which the client timeout reports, or not yet.
      if (on.stopped) on.lost = true;
    }
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const { inUse } = this;
    inUse.add(work);
    const ended = (): void => { inUse.delete(work); };
    work.then(ended, ended);
    return work;
  }

  async query(sql: string, params: readonly unknown[]): Promise<Result<QueryResult>> {
    return tryCatch(() => this.track(this.runQuery(sql, params)));
  }

  private async runQuery(sql: string, params: readonly unknown[]): Promise<QueryResult> {
    const on = await this.connection();
    try {
      const result = await this.statement(on, sql, params);
      if ((underlyingOf(on.connection).serverStatus & IN_TRANSACTION) === 0) return result;
      on.lost = true;
      throw leftOpen('COMMIT');
    } finally {
      await this.finish(on);
    }
  }

  async transaction<T>(fn: (tx: TakingTx) => Promise<T>): Promise<Result<T>> {
    return tryCatch(() => this.track(this.runTransaction('START TRANSACTION', (tx, on) => fn({ ...tx, first: (sql, limit) => this.first(on, sql, limit) }))));
  }

  /** The server stops at the limit (D-563), but for a query with a LIMIT of its own, which goes before it. */
  private async first(on: Connection, sql: string, limit: number): Promise<QueryResult['rows']> {
    await this.answered(on, `SET SESSION sql_select_limit = ${String(limit)}`, []);
    try {
      return (await this.statement(on, sql, [])).rows.slice(0, limit);
    } finally {
      // A connection that kept the limit would cut the results of other queries.
      if (!on.lost) await this.answered(on, 'SET SESSION sql_select_limit = DEFAULT', []).catch(() => { on.lost = true; });
    }
  }

  async firstReadOnly(sql: string, limit: number): Promise<Result<QueryResult['rows']>> {
    return tryCatch(() => this.track(this.runTransaction('START TRANSACTION READ ONLY', (_tx, on) => this.first(on, sql, limit))));
  }

  async scanReadOnly<T>(sql: string, fn: (batches: AsyncIterable<QueryResult['rows']>) => Promise<T>): Promise<Result<T>> {
    return tryCatch(() => this.track(this.runTransaction('START TRANSACTION READ ONLY', (tx) => fn(readWhole(tx, sql)))));
  }

  async readingTransaction<T>(fn: (tx: ReadingTx) => Promise<T>): Promise<Result<T>> {
    return this.transaction((tx) => fn({ ...tx, batches: (sql) => readWhole(tx, sql) }));
  }

  /**
   * The transaction refuses a write to a table, but not to a temporary one, nor SET GLOBAL, and a procedure can end it. So
   * the text must be a query (D-660).
   */
  async queryReadOnly(sql: string, params: readonly unknown[]): Promise<Result<QueryResult>> {
    if (!isMysqlQuery(sql)) return { ok: false, value: null, error: stderr(new Error(ONE_QUERY)) };
    return tryCatch(() => this.track(this.runTransaction('START TRANSACTION READ ONLY', (tx) => tx.query(sql, params))));
  }

  /**
   * COMMIT included, every statement has the client timeout: a connection that drops during COMMIT must fail
   * the poll, not hang it. COMMIT is not stopped: one that is may have been replicated already.
   */
  private async runTransaction<T>(begin: string, fn: (tx: TxQuery, on: Connection) => Promise<T>): Promise<T> {
    const on = await this.connection();
    try {
      await this.answered(on, begin, []);
      const value = await fn({ query: (sql, params) => this.statement(on, sql, params) }, on);
      await this.answered(on, 'COMMIT', []);
      return value;
    } catch (err) {
      // A connection the rollback could not reach is closed, never reused mid-transaction.
      if (!on.lost) await this.answered(on, 'ROLLBACK', []).catch(() => { on.lost = true; });
      throw err;
    } finally {
      await this.finish(on);
    }
  }

  /** As pg's pool does, waits for what is in use: mysql2's would close a connection in mid-transaction. */
  async destroy(): Promise<Result<void>> {
    return tryCatch(async () => {
      const { pool, inUse } = this;
      if (!pool) return;
      this.pool = null;
      while (inUse.size > 0) await Promise.allSettled(inUse);
      await pool.end();
    });
  }
}
