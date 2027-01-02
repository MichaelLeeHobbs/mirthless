// One connection to SQL Server.

import { isIP, type LookupFunction, type Socket } from 'node:net';
import { Connection, Request, TYPES, type ConnectionConfiguration, type ConnectionOptions } from 'tedious';
import { addressesOf, connectTo, type SocketTarget } from '../checked-socket.js';
import type { PoolConfig, QueryResult } from './connection-pool.js';
import { SNAPSHOT_CONFLICT } from './connection-pool.js';
import { codeOnly } from './lock-clause.js';

/** How long the server has to confirm a stop, after which the connection is closed. */
const STOP_MS = 5_000;
/** An update of a row that changed after the transaction's snapshot. */
const SNAPSHOT_UPDATE_CONFLICT = 3_960;
/** The code of the error for a statement after SQL Server ended the transaction, as it does for some errors. */
export const TRANSACTION_ENDED = 'ETRANSACTIONENDED';
/** Why there is no connection to an address, where the next one of the host may do. */
const NO_CONNECTION: readonly unknown[] = ['EINSTLOOKUP', 'ESOCKET', 'ETIMEOUT'];
/** What stops the wait for an answer without one. */
const NO_ANSWER: readonly unknown[] = ['ESOCKET', 'ECLOSE', 'ETIMEOUT'];

/** The options of `sp_cursoropen`: how the cursor reads, and that opening it gives the first rows too. */
const CURSOR_OPTION = { STATIC: 0x8, FAST_FORWARD: 0x10, PARAMETERS: 0x1000, AUTO_FETCH: 0x2000 } as const;
const READ_ONLY = 1;
const NEXT = 2;
/**
 * `STATIC` copies the result when it is opened, so that it does not change while it is read. `FAST_FORWARD` reads on in the
 * tables.
 */
export type CursorKind = 'STATIC' | 'FAST_FORWARD';

export interface CursorReading {
  readonly kind: CursorKind;
  /** How many rows a part has at most. */
  readonly size: number;
  /** How long all parts together may take. Without it each may take as long as a statement. */
  readonly inAllMs?: number;
}

type Row = Record<string, unknown>;

interface Bound {
  readonly type: (typeof TYPES)[keyof typeof TYPES];
  readonly declared: string;
  readonly value: unknown;
}

const text = (value: string | null): Bound => ({ type: TYPES.NVarChar, declared: 'nvarchar(max)', value });

/**
 * Text wherever text says it all, as pg does: the server converts it to the type of the column. A number would turn a text
 * column it is compared with into numbers, which fails for the first row that holds none.
 */
function bind(value: unknown): Bound {
  if (value === null || value === undefined) return text(null);
  if (typeof value === 'boolean') return { type: TYPES.Bit, declared: 'bit', value };
  if (value instanceof Uint8Array) return { type: TYPES.VarBinary, declared: 'varbinary(max)', value: Buffer.from(value) };
  if (value instanceof Date) return text(Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString());
  if (typeof value === 'object') return text(JSON.stringify(value));
  return text(String(value));
}

const PARAMETER = /@p(\d+)(?![\w$#@])/gi;

/** SQL Server takes a parameter that the text does not use, and `'@p1'` in quotes would be stored as it stands. */
export function refuseUnused(sql: string, count: number): void {
  const code = codeOnly(sql, 'sqlserver');
  const used = new Set<number>();
  const quoted = new Set<number>();
  for (const { 1: number, index } of sql.matchAll(PARAMETER)) {
    if (code[index] === '@') used.add(Number(number));
    else if (code[index] !== ' ') quoted.add(Number(number));
  }
  for (let number = 1; number <= count; number += 1) {
    if (quoted.has(number) || !used.has(number)) throw new Error(`The statement does not use its parameter @p${String(number)} everywhere it names it. Between quotes, or in a comment, it is text to SQL Server and not the value: leave the quotes out`);
  }
}

/** FOR XML and FOR JSON give one text, in pieces of about 2,000 characters, in a column of this name. */
const IN_PIECES = /^(?:XML|JSON)_F52E2B61-18A1-11d1-B105-00805F49916B$/;

/** The first result a request gives, as Mirth reads it, and how many rows it wrote. */
class Answer {
  readonly output = new Map<string, unknown>();
  private names: readonly string[] | null = null;
  private results = 0;
  /** What the server counts next is this result, and not a write. */
  private counting = false;
  private written: number | undefined;
  private readonly values: (readonly unknown[])[] = [];

  constructor(request: Request, private readonly hidden: number) {
    request.on('columnMetadata', (columns) => {
      this.results += 1;
      this.counting = true;
      // A name that is missing or in pieces would be no key.
      if (Array.isArray(columns)) this.names ??= columns.map(({ colName }) => colName);
    });
    request.on('row', (columns: readonly { readonly value: unknown }[]) => {
      if (this.results === 1) this.values.push(columns.map(({ value }) => value));
    });
    const counted = (rows: number | undefined): void => {
      // A trigger's writes are counted before those of its statement.
      if (!this.counting && rows !== undefined) this.written = rows;
      this.counting = false;
    };
    request.on('done', counted);
    request.on('doneInProc', counted);
    request.on('returnValue', (name, value) => { this.output.set(name, value); });
  }

  get result(): QueryResult {
    const names = this.names ?? [];
    const shown = names.slice(0, names.length - this.hidden).map((name, at) => (name === '' || IN_PIECES.test(name) ? `column${String(at + 1)}` : name));
    const inPieces = names.length === 1 && IN_PIECES.test(names[0] ?? '') && this.values.length > 0;
    const values = inPieces ? [[this.values.map(([piece]) => String(piece)).join('')]] : this.values;
    const rows = values.map((row): Row => Object.fromEntries(shown.map((name, at) => [name, row[at]])));
    return { rows, rowCount: this.written ?? rows.length };
  }
}

/** tedious calls it for the server and for one that the server sends it on to, with arguments that its types leave out. */
function connector(lookup: LookupFunction, timeoutMs: number): NonNullable<ConnectionOptions['connector']> {
  const connect = (target: SocketTarget, _lookup: unknown, signal: AbortSignal): Promise<Socket> => connectTo(target, lookup, { signal, timeoutMs });
  return connect as unknown as NonNullable<ConnectionOptions['connector']>;
}

function connectionConfig({ host, port, database, user, password, tls, connectionTimeoutMs, lookup }: PoolConfig): ConnectionConfiguration {
  const [server = '', instanceName] = host.split('\\');
  if (user.includes('\\')) throw new Error('The username is a Windows login (DOMAIN\\user), which this connector cannot use. Give it a SQL Server login');
  return {
    server,
    authentication: { type: 'default', options: { userName: user, password } },
    options: {
      ...(instanceName === undefined ? { port } : { instanceName }),
      database,
      encrypt: tls === true,
      trustServerCertificate: false,
      connectTimeout: connectionTimeoutMs,
      ...(lookup === undefined ? {} : { connector: connector(lookup, connectionTimeoutMs) }),
      // It would end with the first rows; `send` has a limit of its own.
      requestTimeout: 0,
      cancelTimeout: STOP_MS,
      appName: 'GalvaniGraph',
      // Those of the login, as in Mirth: tedious sets us_english, and a date in a query then reads otherwise.
      language: null as unknown as string,
      dateFormat: null as unknown as string,
      datefirst: null as unknown as number,
    },
  };
}

/** `said` is the server's first error: for a missing database it says so, and then that the login failed, which tedious gives. */
function connectFailure(err: Error, said: string | undefined): Error {
  if (err.message.startsWith('Server requires encryption')) return new Error('The server takes encrypted connections only. Turn on tls', { cause: err });
  return said === undefined || said === err.message ? err : new Error(said, { cause: err });
}

/**
 * tedious asks the server by UDP for the port of an instance, and looks the host up by itself for that. So it gets an address,
 * of several each in turn, and the name for the certificate. Undefined when it needs none.
 */
async function instanceConfigs(config: PoolConfig): Promise<readonly ConnectionConfiguration[] | undefined> {
  const [server = '', instance] = config.host.split('\\');
  if (config.lookup === undefined || instance === undefined || isIP(server) !== 0) return undefined;
  const addresses = await addressesOf(server, config.lookup);
  const connectionTimeoutMs = Math.ceil(config.connectionTimeoutMs / addresses.length);
  return addresses.map(({ address }) => {
    const byAddress = connectionConfig({ ...config, host: `${address}\\${instance}`, connectionTimeoutMs });
    return { ...byAddress, options: { ...byAddress.options, serverName: server } };
  });
}

/** Of several, the first says what went wrong, and the others what came of it. */
function failure(err: Error, stopMs: number): Error {
  const first: unknown = err instanceof AggregateError ? err.errors[0] : err;
  if (!(first instanceof Error)) return err;
  const { code, number } = first as { readonly code?: unknown; readonly number?: unknown };
  if (typeof number === 'number') return Object.assign(first, { code: number === SNAPSHOT_UPDATE_CONFLICT ? SNAPSHOT_CONFLICT : String(number) });
  if (code === 'ECANCEL') {
    const text = `The statement was stopped after ${String(stopMs / 1_000)} seconds, perhaps while it waited for a lock. What it had finished by then stays, unless it ran in a transaction`;
    return Object.assign(new Error(text, { cause: first }), { code });
  }
  return NO_ANSWER.includes(code)
    ? Object.assign(new Error(`${first.message}; the server gave no answer, so the statement may still take effect`, { cause: first }), { code })
    : first;
}

export class SqlServerLink {
  private constructor(private readonly connection: Connection, private readonly stopMs: number) {}

  /** `stopMs` is how long a statement may take. */
  static async open(config: PoolConfig, stopMs: number): Promise<SqlServerLink> {
    const configs = await instanceConfigs(config) ?? [connectionConfig(config)];
    const failures: Error[] = [];
    for (const each of configs) {
      try {
        return await SqlServerLink.connect(each, stopMs);
      } catch (err) {
        if (configs.length === 1 || !(err instanceof Error) || !NO_CONNECTION.includes((err as { readonly code?: unknown }).code)) throw err;
        failures.push(err);
      }
    }
    throw new Error(failures.map(({ message }) => message).join('; '), { cause: failures.at(-1) });
  }

  private static async connect(config: ConnectionConfiguration, stopMs: number): Promise<SqlServerLink> {
    const connection = new Connection(config);
    // A loss between two statements: the next one finds the connection closed. Without a listener it ends the process.
    connection.on('error', () => undefined);
    let said: string | undefined;
    connection.on('errorMessage', ({ message }) => { said ??= message; });
    await new Promise<void>((resolve, reject) => {
      connection.connect((err) => { if (err) reject(connectFailure(err, said)); else resolve(); });
    });
    return new SqlServerLink(connection, stopMs);
  }

  get closed(): boolean {
    return this.connection.closed;
  }

  get inTransaction(): boolean {
    return this.connection.inTransaction;
  }

  close(): void {
    this.connection.close();
  }

  /** As a new connection: without what the last user set, left open or made for the time of the session. */
  async reset(): Promise<void> {
    await this.answered((done) => { this.connection.reset(done); }, () => { this.close(); }, STOP_MS);
  }

  /** A text without parameters is sent as a batch, so that what it sets holds for the statements after it. */
  async run(sql: string, params: readonly unknown[]): Promise<QueryResult> {
    refuseUnused(sql, params.length);
    const { result } = await this.send(sql, (request) => {
      for (const [at, { type, value }] of params.map(bind).entries()) request.addParameter(`p${String(at + 1)}`, type, value);
      if (params.length > 0) this.connection.execSql(request);
      else this.connection.execSqlBatch(request);
    });
    return result;
  }

  /** Not stopped: a commit that is may have been made. */
  async commit(): Promise<void> {
    this.checkTransaction();
    await this.answered((done) => { this.connection.execSqlBatch(new Request('COMMIT TRANSACTION', done)); }, () => { this.close(); }, this.stopMs + STOP_MS);
  }

  /** SQL Server runs a statement after the end of the transaction by itself, where no rollback reaches it. */
  checkTransaction(): void {
    if (this.closed) throw new Error('The SQL Server connection was lost');
    if (!this.inTransaction) throw Object.assign(new Error('SQL Server ended the transaction, because of an error in it or because a statement or a trigger did, so nothing in it took effect'), { code: TRANSACTION_ENDED });
  }

  /**
   * The rows of one SELECT, or of a procedure that is one. The server opens a cursor for nothing else, but a SELECT can
   * count a sequence on. The parts end with an empty one, because the server may give fewer than were asked for before that.
   */
  async *cursor(sql: string, params: readonly unknown[], { kind, size, inAllMs }: CursorReading): AsyncGenerator<QueryResult['rows']> {
    refuseUnused(sql, params.length);
    const since = performance.now();
    const limitMs = (): number => (inAllMs === undefined ? this.stopMs : inAllMs - (performance.now() - since));
    const opened = await this.send('sp_cursoropen', (request) => {
      const bound = params.map(bind);
      request.addOutputParameter('cursor', TYPES.Int);
      request.addParameter('stmt', TYPES.NVarChar, sql);
      request.addOutputParameter('scrollopt', TYPES.Int, CURSOR_OPTION[kind] | CURSOR_OPTION.AUTO_FETCH | (bound.length > 0 ? CURSOR_OPTION.PARAMETERS : 0));
      request.addOutputParameter('ccopt', TYPES.Int, READ_ONLY);
      request.addOutputParameter('rowcount', TYPES.Int, size);
      if (bound.length > 0) request.addParameter('paramdef', TYPES.NVarChar, bound.map(({ declared }, at) => `@p${String(at + 1)} ${declared}`).join(', '));
      for (const [at, { type, value }] of bound.entries()) request.addParameter(`p${String(at + 1)}`, type, value);
      this.connection.callProcedure(request);
    }, { hidden: 1, limitMs: limitMs() });
    const cursor = opened.output.get('cursor');
    try {
      for (let { rows } = opened.result; rows.length > 0; { rows } = (await this.fetch(cursor, size, limitMs())).result) yield rows;
    } finally {
      // Whoever stops early may go on in the transaction, where an open cursor holds the table.
      if (!this.closed) {
        await this.send('sp_cursorclose', (request) => {
          request.addParameter('cursor', TYPES.Int, cursor);
          this.connection.callProcedure(request);
        }).catch(() => undefined);
      }
    }
  }

  private async fetch(cursor: unknown, size: number, limitMs: number): Promise<Answer> {
    return this.send('sp_cursorfetch', (request) => {
      request.addParameter('cursor', TYPES.Int, cursor);
      request.addParameter('fetchtype', TYPES.Int, NEXT);
      request.addParameter('rownum', TYPES.Int, 0);
      request.addParameter('nrows', TYPES.Int, size);
      this.connection.callProcedure(request);
    }, { hidden: 1, limitMs });
  }

  /** `hidden` is how many columns at the end are the server's own. */
  private async send(what: string, start: (request: Request) => void, { hidden = 0, limitMs = this.stopMs } = {}): Promise<Answer> {
    let answer: Answer | undefined;
    await this.answered((done) => {
      const request = new Request(what, done);
      answer = new Answer(request, hidden);
      start(request);
    }, () => { this.connection.cancel(); }, limitMs);
    if (answer === undefined) throw new Error('The request was not made');
    return answer;
  }

  /** `late` runs when there is no answer in time, and ends the wait. */
  private async answered(start: (done: (err?: Error | null) => void) => void, late: () => void, limitMs: number): Promise<void> {
    if (this.closed) throw new Error('The SQL Server connection was lost');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(late, limitMs);
        start((err) => { if (err) reject(failure(err, this.stopMs)); else resolve(); });
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
