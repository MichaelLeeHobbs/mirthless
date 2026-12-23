import { stderr, tryCatch, type Result } from '@galvanigraph/core-util';
import type { SourceConnectorRuntime, SourceHealthHandler, MessageDispatcher, RawMessage } from '../base.js';
import { dispatchFailure, variableNames } from '../base.js';
import { SNAPSHOT_CONFLICT, toPoolConfig, type DatabasePool, type QueryResult, type ReadingTx, type TakingTx, type TxQuery } from './connection-pool.js';
import { appendLockClause, skipsLockedRows, unheldRowsReason, withoutLocks } from './lock-clause.js';
import { prepare, type PreparedQuery } from './query-builder.js';
import { createPool } from './create-pool.js';
import { DATABASE_VENDOR, SAVEPOINT, placeholderStyle, type DatabaseVendor } from './database-vendor.js';
import { hasSecondStatement, readsOnly, unpollable } from './reads-only.js';
import { TRANSACTION_ENDED, refuseUnused } from './sqlserver-link.js';
import { isRefusedStatement } from './refused-statement.js';
import { SentRows, count, takeOne } from './sent-rows.js';
import { UnmarkedRows, rowKey, type Row, type TakenRow } from './unmarked-rows.js';
import { namesNotInRow, updateValues, type RowVariables } from './update-values.js';
import { createConnectorLogger, errorInfo, type ConnectorLogger } from '../logger.js';
import { PollBackoff } from '../retry-wait.js';

const UPDATE_MODE = {
  NEVER: 'NEVER',
  ALWAYS: 'ALWAYS',
  ON_SUCCESS: 'ON_SUCCESS',
  /** One statement for all rows, after a poll that sent every row there is: Mirth's "Once" (D-518). */
  ONCE: 'ONCE',
} as const;
type UpdateMode = typeof UPDATE_MODE[keyof typeof UPDATE_MODE];

const ROW_FORMAT = {
  JSON: 'JSON',
} as const;
type RowFormat = typeof ROW_FORMAT[keyof typeof ROW_FORMAT];

/**
 * Bounds the memory a poll takes and how long it holds row locks. Not for ONCE, which reads on: its statement marks the
 * rows that are left too. Nor for a query that may mark rows itself: a row left out would never be read again (D-563).
 */
export const MAX_ROWS_PER_POLL = 1_000;

export interface DatabaseReceiverConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly username: string;
  readonly password: string;
  readonly selectQuery: string;
  readonly updateQuery: string;
  readonly updateMode: UpdateMode;
  readonly pollingIntervalMs: number;
  readonly rowFormat: RowFormat;
  readonly tls?: boolean;
  readonly serverPublicKey?: string;
  /** Default PostgreSQL. */
  readonly vendor?: DatabaseVendor;
}

export { UPDATE_MODE, ROW_FORMAT };
export type { UpdateMode, RowFormat };

/** How many rows a poll may find that end their transaction. Each costs two more, and they are logged one by one. */
const MAX_ENDED_PER_POLL = 10;

const STATEMENT_TIMEOUT_MS = 30_000;

/** PostgreSQL's and MySQL's code for a write in a read-only transaction. */
function isWriteRefused(error: Error): boolean {
  const { code } = error as { readonly code?: unknown };
  return code === '25006' || code === 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION';
}

const CHANGED_AGAIN = 'Rows changed twice while they were sent, so updateQuery marked none, and the next poll sends the changed ones again. If the channel itself writes to these rows, leave the columns it writes out of selectQuery';
const HALTED_AMONG_ROWS = 'The channel was halted while it sent rows that selectQuery may have marked itself';
const ALL_AT_ONCE = 'selectQuery may mark rows itself, so a poll sends every row it returns and holds them all in memory. Put a limit inside the statement or function that marks them, such as UPDATE ... WHERE id IN (SELECT id ... LIMIT 1000) RETURNING *';
const MORE_MAY_WAIT = 'A poll read as many rows as one poll sends, and more may wait. The next poll reads them only if selectQuery leaves out the rows that were sent';
const COMMIT_UNANSWERED = 'The database did not answer the commit after updateQuery, so the rows may be marked or not. The next poll sends those that are not';

const hasCode = (error: Error, code: string): boolean => (error as { readonly code?: unknown }).code === code;
const isConflict = (result: Result<void>): boolean => !result.ok && hasCode(result.error, SNAPSHOT_CONFLICT);

/** The lock that a query needs when the added one holds none of its rows. */
const OWN_LOCK: Readonly<Record<DatabaseVendor, string>> = {
  [DATABASE_VENDOR.POSTGRESQL]: 'FOR UPDATE SKIP LOCKED',
  [DATABASE_VENDOR.MYSQL]: 'FOR UPDATE SKIP LOCKED',
  [DATABASE_VENDOR.SQLSERVER]: 'WITH (UPDLOCK, READPAST, ROWLOCK)',
};

/** For an alert: a database's text can quote a value of a row. */
function withoutText(error: Error): Error {
  const { code } = error as { readonly code?: unknown };
  return typeof code === 'string' ? new Error(`The database failed with ${code}; the server log has its text`) : error;
}

/** One start of the source. A cycle that outlives a halt keeps its own pool, not a later start's. */
interface Session {
  readonly pool: DatabasePool;
  /** Of the connect at its start, which no earlier cycle holds up: a partner that is away is told of at once. */
  opening: boolean;
  connected: boolean;
  readonly dispatcher: MessageDispatcher;
  /** False once stop or halt is asked for: the cycle in flight takes no more rows. */
  live: boolean;
  halted: boolean;
  /** That there were many rows is said once per start, not at each poll. */
  toldOfMany: boolean;
}

interface PolledRow {
  readonly row: Row;
  readonly content: string;
}

interface DispatchedRow {
  /** The pipeline has the message. */
  readonly recorded: boolean;
  readonly variables: RowVariables;
}

export class DatabaseReceiver implements SourceConnectorRuntime {
  private readonly config: DatabaseReceiverConfig;
  private readonly openPool: () => DatabasePool;
  private readonly logger: ConnectorLogger;
  private dispatcher: MessageDispatcher | null = null;
  private health: SourceHealthHandler = () => undefined;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly backoff: PollBackoff;
  private session: Session | null = null;
  /** The poll cycle in flight, of this session or of one that was halted; there is never a second. */
  private cycle: { readonly session: Session; readonly ended: Promise<void> } | null = null;
  private readonly unmarked = new UnmarkedRows();
  private readonly sent = new SentRows();
  /** The keys of rows whose mark ended a transaction. */
  private enders: ReadonlySet<string> = new Set();
  private readonly claimQuery: string;
  /** Rows it returns that no poll takes are there again at the next. By its text, until the database says otherwise. */
  private readsOnly: boolean;
  /** What marking a row needs, from the row or its message. */
  private readonly updateNames: readonly string[];

  constructor(config: DatabaseReceiverConfig, pool?: DatabasePool, logger?: ConnectorLogger) {
    this.config = config;
    this.backoff = new PollBackoff(config.pollingIntervalMs);
    this.openPool = (): DatabasePool => pool ?? createPool(this.vendor);
    this.claimQuery = appendLockClause(config.selectQuery, this.vendor);
    this.readsOnly = readsOnly(config.selectQuery, this.vendor);
    this.updateNames = config.updateMode === UPDATE_MODE.NEVER ? [] : variableNames([config.updateQuery]);
    this.logger = logger ?? createConnectorLogger('DATABASE');
  }

  private get vendor(): DatabaseVendor {
    return this.config.vendor ?? DATABASE_VENDOR.POSTGRESQL;
  }

  setDispatcher(dispatcher: MessageDispatcher): void {
    this.dispatcher = dispatcher;
  }

  setHealthHandler(handler: SourceHealthHandler): void {
    this.health = handler;
  }

  async onDeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.config.host) {
        throw new Error('Host is required');
      }
      if (!this.config.database) {
        throw new Error('Database name is required');
      }
      if (!this.config.selectQuery) {
        throw new Error('SELECT query is required');
      }
      if (this.config.pollingIntervalMs < 100) {
        throw new Error('Polling interval must be at least 100ms');
      }
      if (this.config.updateMode !== UPDATE_MODE.NEVER && !this.config.updateQuery) {
        throw new Error('Update query is required when updateMode is not NEVER');
      }
      if (hasSecondStatement(this.config.selectQuery, this.vendor)) {
        throw new Error('selectQuery has more than one statement, and a poll can read the rows of only one. Leave one, or call a function that does the rest');
      }
      this.refuseNoQuery();
      this.refuseLostRows();
      this.refuseQuotedNames();
      this.warnIfRowsUnheld();
    });
  }

  private refuseNoQuery(): void {
    const { updateMode, selectQuery } = this.config;
    if (updateMode === UPDATE_MODE.NEVER) return;
    const once = updateMode === UPDATE_MODE.ONCE;
    const found = unpollable(selectQuery, this.vendor, once ? 'ONCE' : 'EACH_ROW');
    if (found === null) return;
    const does = once ? 'reads the rows through a cursor' : 'adds a lock to it';
    throw new Error(`selectQuery is a statement (${found.word}) and not a query. updateMode ${updateMode} ${does}, which the database refuses for a statement, so every poll would fail. ${found.whatWorks}`);
  }

  private refuseQuotedNames(): void {
    if (this.vendor !== DATABASE_VENDOR.SQLSERVER || this.updateNames.length === 0) return;
    const names = Object.fromEntries(this.updateNames.map((name) => [name, null]));
    const { sql, params } = this.preparedUpdate(names);
    refuseUnused(sql, params.length);
  }

  private preparedUpdate(values: Readonly<Record<string, unknown>>): PreparedQuery {
    const missing = (name: string): Error => new Error(`updateQuery names "${name}", which can be no column`);
    return prepare(this.config.updateQuery, values, missing, placeholderStyle(this.vendor));
  }

  private refuseLostRows(): void {
    if (this.config.updateMode !== UPDATE_MODE.ONCE) return;
    if (this.updateNames.length > 0) {
      const names = this.updateNames.map((name) => `\${${name}}`).join(', ');
      throw new Error(`updateQuery names ${names}, and with updateMode ONCE it runs once for all rows, so there is no row or message to take a value from. Write the value or a function of the database, or use ON_SUCCESS`);
    }
    if (skipsLockedRows(this.config.selectQuery, this.vendor)) {
      const skips = this.vendor === DATABASE_VENDOR.SQLSERVER ? 'READPAST' : 'SKIP LOCKED';
      throw new Error(`selectQuery has ${skips}, and with updateMode ONCE updateQuery would mark the rows it skips, which are never sent. Take ${skips} out, or use ON_SUCCESS`);
    }
  }

  /**
   * A warning, not a refusal (#445): one source alone takes no row twice, and channels run today on
   * such queries. The query is not logged: it can hold values of rows.
   */
  private warnIfRowsUnheld(): void {
    if (this.config.updateMode === UPDATE_MODE.NEVER || this.config.updateMode === UPDATE_MODE.ONCE) return;
    let why: string | null;
    try {
      why = unheldRowsReason(this.config.selectQuery, this.vendor);
    } catch (err: unknown) {
      this.logger.error({ ...errorInfo(err), database: this.config.database }, 'Could not check whether the SELECT query\'s lock holds its rows; deploying without that check');
      return;
    }
    if (why === null) return;
    this.logger.warn(
      { database: this.config.database, why },
      `The SELECT query's lock may hold none of the rows it returns, so two sources on the same table can take the same row. Give the query that reads the rows a ${OWN_LOCK[this.vendor]} of its own`,
    );
  }

  async onStart(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.dispatcher) {
        throw new Error('Dispatcher not set — call setDispatcher before start');
      }
      const session: Session = { pool: this.openPool(), opening: true, connected: false, dispatcher: this.dispatcher, live: true, halted: false, toldOfMany: false };
      this.session = session;
      this.backoff.worked();
      // Not a poll: with updateMode NEVER each start would send the rows again.
      void this.attempt(session, () => this.connect(session)).finally(() => { session.opening = false; });
      this.pollTimer = setInterval(() => {
        if (this.cycle === null && !session.opening && this.backoff.due()) this.poll(session);
      }, this.config.pollingIntervalMs);
    });
  }

  /** Waits for the row being processed, so it is marked before its connection goes, or for all rows of a query that marks them itself. */
  async onStop(): Promise<Result<void>> {
    return tryCatch(async () => {
      const session = this.endSession();
      const { cycle } = this;
      // Not only this session's: after a halt the session is gone, and its row may be in flight.
      if (cycle?.session.connected === true) await cycle.ended;
      if (session !== null && !session.opening && session !== cycle?.session) await this.drainPool(session);
    });
  }

  /** Does not wait: the cycle in flight marks the row it dispatched, and closes its pool. */
  async onHalt(): Promise<Result<void>> {
    return tryCatch(async () => {
      const session = this.endSession();
      if (this.cycle !== null) this.cycle.session.halted = true;
      if (session !== null && !session.opening && session !== this.cycle?.session) await this.drainPool(session);
    });
  }

  private endSession(): Session | null {
    const { session } = this;
    this.clearPollTimer();
    if (session !== null) session.live = false;
    this.session = null;
    return session;
  }

  async onUndeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.dispatcher = null;
    });
  }

  private poll(session: Session): void {
    const ended = this.attempt(session, () => this.takeAll(session)).finally(() => { this.cycle = null; });
    this.cycle = { session, ended };
  }

  private async connect(session: Session): Promise<void> {
    if (session.connected) return;
    const created = await session.pool.create(toPoolConfig(this.config, STATEMENT_TIMEOUT_MS));
    if (!created.ok) {
      // The next try opens another in its place.
      await this.drainPool(session);
      throw created.error;
    }
    session.connected = true;
  }

  private async takeAll(session: Session): Promise<void> {
    await this.connect(session);
    if (!session.live) return;
    if (this.config.updateMode === UPDATE_MODE.NEVER) await this.pollNoAck(session);
    else if (this.config.updateMode === UPDATE_MODE.ONCE) await this.pollOnce(session);
    else await this.pollWithClaim(session);
  }

  private async attempt(session: Session, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (err) {
      this.logger.error(
        { ...errorInfo(err), database: this.config.database },
        'Database poll cycle failed',
      );
      this.reportHealth(session, stderr(err));
    } finally {
      if (!session.live) await this.drainPool(session);
    }
  }

  private reportHealth(session: Session, failure: Error | null): void {
    if (!session.live) return;
    if (failure === null) this.backoff.worked();
    else this.backoff.failed();
    this.health(failure === null ? null : withoutText(failure));
  }

  /** Not in a transaction when it may write: a procedure that commits is refused in one. */
  private async readUnclaimed(session: Session): Promise<Result<QueryResult['rows']>> {
    const { selectQuery } = this.config;
    if (this.readsOnly) {
      const first = await session.pool.firstReadOnly(selectQuery, MAX_ROWS_PER_POLL);
      if (first.ok || !isWriteRefused(first.error)) return first;
      // A view that writes, say. Nothing is marked yet, so the query can run again.
      this.readsOnly = false;
      if (!session.live) return { ok: true, value: [], error: null };
    }
    const all = await session.pool.query(selectQuery, []);
    return all.ok ? { ...all, value: all.value.rows } : all;
  }

  /** Nothing to lock or ack: the query's own WHERE must exclude processed rows. */
  private async pollNoAck(session: Session): Promise<void> {
    const queryResult = await this.readUnclaimed(session);
    if (!queryResult.ok) {
      // Expired credentials / dropped connection otherwise leave the channel
      // STARTED yet silently idle — surface it loudly.
      this.logger.error(
        { ...errorInfo(queryResult.error), database: this.config.database },
        'Database poll SELECT failed',
      );
      this.reportHealth(session, queryResult.error);
      return;
    }
    this.reportHealth(session, null);
    const rows = queryResult.value;
    this.tellOfMany(session, rows.length);
    for (const [at, row] of rows.entries()) {
      if (!this.goesOn(session)) {
        if (!this.readsOnly) this.logger.error({ database: this.config.database, rows: rows.length - at }, `${HALTED_AMONG_ROWS}; the rest was not sent, and no poll reads a row that is marked`);
        return;
      }
      await this.dispatchRow(session, { row, content: JSON.stringify(row) });
    }
  }

  /** A stop does not cut off the rows of a query that marks them itself; a halt does. */
  private goesOn(session: Session): boolean {
    return session.live || (!this.readsOnly && !session.halted);
  }

  /** A row that was changed during the poll stops the statement on PostgreSQL. The second try sends only what is new. */
  private async pollOnce(session: Session): Promise<void> {
    let result = await this.sendAllThenMark(session);
    if (isConflict(result)) result = await this.sendAllThenMark(session);
    if (result.ok) {
      this.reportHealth(session, null);
      return;
    }
    const failure = isConflict(result) ? new Error(CHANGED_AGAIN, { cause: result.error }) : result.error;
    this.logger.error({ ...errorInfo(failure), database: this.config.database }, 'Database poll failed before its rows were marked');
    this.reportHealth(session, failure);
  }

  private async sendAllThenMark(session: Session): Promise<Result<void>> {
    this.sent.beginPoll();
    let committing = false;
    const result = await session.pool.readingTransaction(async (tx) => {
      if (!await this.sendAll(session, tx)) return;
      await tx.query(this.config.updateQuery, []);
      committing = true;
    });
    if (!committing || (!result.ok && isRefusedStatement(result.error, this.vendor))) return result;
    // Also without an answer to the commit: a marked row that comes back must not count as sent.
    this.sent.clear();
    return result.ok ? result : { ok: false, value: null, error: stderr(new Error(COMMIT_UNANSWERED, { cause: result.error })) };
  }

  /** Whether there are rows to mark: only when the pipeline has every one the query returned. */
  private async sendAll(session: Session, tx: ReadingTx): Promise<boolean> {
    let rows = 0;
    let missed = 0;
    for await (const batch of tx.batches(this.config.selectQuery)) {
      for (const row of batch) {
        if (!session.live) return false;
        rows += 1;
        const content = JSON.stringify(row);
        const key = rowKey(content);
        if (this.sent.take(key)) continue;
        if ((await this.dispatchRow(session, { row, content })).recorded) this.sent.add(key);
        else missed += 1;
      }
    }
    this.sent.readToEnd();
    if (missed > 0) throw new Error(`${String(missed)} of ${String(rows)} rows could not be recorded, so updateQuery did not run`);
    return rows > 0;
  }

  /**
   * Dispatch and ack happen while holding the row locks, so a second poller or engine cannot
   * double-process. At-least-once: a crash after dispatch but before COMMIT delivers the row again.
   */
  private async pollWithClaim(session: Session): Promise<void> {
    const taken: TakenRow[] = [];
    const alone: TakenRow[] = [];
    const txResult = await session.pool.transaction(async (tx) => {
      const rows = await this.claim(tx);
      this.tellOfMany(session, rows.length);
      await this.forgetGone(session, rows);
      await this.takeRows(session, tx, rows, taken, alone);
    });
    if (!txResult.ok) {
      // SELECT/lock failure, a broken connection, or (MySQL) a deadlock, which
      // rolls back the whole transaction and with it every ack of this poll.
      this.logger.error(
        { ...errorInfo(txResult.error), database: this.config.database, dispatched: taken.length },
        'Database poll transaction failed',
      );
      // One row's update ended it: the database is not away, and the rows after it must not wait longer.
      this.reportHealth(session, hasCode(txResult.error, TRANSACTION_ENDED) ? null : txResult.error);
      await this.markLater(session, taken, txResult.error);
    } else {
      this.reportHealth(session, null);
    }
    await this.markAlone(session, alone);
    this.unmarked.settle([...taken, ...alone]);
  }

  private async claim(tx: TakingTx): Promise<readonly Row[]> {
    return this.readsOnly ? tx.first(this.claimQuery, MAX_ROWS_PER_POLL) : (await tx.query(this.claimQuery, [])).rows;
  }

  /**
   * A row that another transaction holds, or that comes after the last one a poll reads, is missing too, and is not gone.
   * Read-only, because the query may be one that writes: the database refuses that one, and what it misses counts as gone.
   */
  private async forgetGone(session: Session, rows: readonly Row[]): Promise<void> {
    const claimed = this.unmarked.countIn(rows);
    if (!this.unmarked.hasMoreThan(claimed)) return;
    const cut = this.readsOnly && rows.length >= MAX_ROWS_PER_POLL;
    if (!cut && !skipsLockedRows(this.claimQuery, this.vendor)) {
      this.unmarked.keepOnly(claimed);
      return;
    }
    const all = await session.pool.scanReadOnly(withoutLocks(this.claimQuery, this.vendor), (batches) => this.countUnmarked(session, batches));
    if (all.ok) {
      if (all.value !== null) this.unmarked.keepOnly(all.value);
    } else if (!cut && isWriteRefused(all.error)) {
      this.unmarked.keepOnly(claimed);
    } else {
      this.logger.error(
        { ...errorInfo(all.error), database: this.config.database },
        'Could not look for rows that were dispatched and not marked; they stay remembered, and are not dispatched again',
      );
    }
  }

  /** Null when the source is stopped meanwhile: the result can be long, and a stop waits for this. */
  private async countUnmarked(session: Session, batches: AsyncIterable<readonly Row[]>): Promise<ReadonlyMap<string, number> | null> {
    let found: ReadonlyMap<string, number> = new Map();
    for await (const rows of batches) {
      if (!session.live) return null;
      found = this.unmarked.countIn(rows, found);
      if (!this.unmarked.hasMoreThan(found)) break;
    }
    return found;
  }

  /** Of a query that may write, the others are marked under the lock of the poll, because they cannot be compared after it (D-613). */
  private mayEnd(key: string): boolean {
    return this.vendor === DATABASE_VENDOR.SQLSERVER && (this.readsOnly || this.enders.has(key));
  }

  /** `alone` gets the rows to mark after this, each in a transaction of its own. */
  private async takeRows(session: Session, tx: TxQuery, rows: readonly Row[], taken: TakenRow[], alone: TakenRow[]): Promise<void> {
    const unmarked = this.unmarked.remaining();
    for (const row of rows) {
      if (!this.goesOn(session)) {
        if (this.readsOnly) return;
        throw new Error(`${HALTED_AMONG_ROWS}, so what it wrote is undone and the rest is read again`);
      }
      const content = JSON.stringify(row);
      const key = rowKey(content);
      const earlier = unmarked.get(key) ?? [];
      const known = earlier.length > 0;
      const dispatched = known ? { recorded: true, variables: earlier.shift() } : await this.dispatchRow(session, { row, content });
      const entry: TakenRow = { row, key, ...dispatched, known, marked: false };
      if (known && this.mayEnd(key)) {
        alone.push(entry);
        continue;
      }
      taken.push(entry);
      entry.marked = await this.ackRow(tx, entry);
    }
  }

  /**
   * An error in the update of one row can make SQL Server end the whole transaction (a value that does not convert, a
   * trigger that raises an error), and no savepoint stops that. So a row that failed once does not go with the others. When
   * one ends the transaction, those before it are marked without it, and then those after it.
   */
  private async markAlone(session: Session, rows: readonly TakenRow[]): Promise<void> {
    const groups = [this.endersLast(rows)];
    let ended = 0;
    for (let group = groups.shift(); group !== undefined; group = groups.shift()) {
      if (group.length === 0) continue;
      const { error, at } = await this.markIfUnchanged(session, group);
      if (error === null) continue;
      if (at === null || !hasCode(error, TRANSACTION_ENDED)) {
        this.logger.error(
          { ...errorInfo(error), database: this.config.database, rows: rows.length },
          'Rows were dispatched but could not be marked processed; each poll tries again, without dispatching a recorded row',
        );
        return;
      }
      // The update's own error is in the log.
      this.enders = new Set([...this.enders, ...group.slice(at, at + 1).map(({ key }) => key)]);
      ended += 1;
      if (ended === MAX_ENDED_PER_POLL) groups.length = 0;
      else groups.unshift(group.slice(at + 1));
      groups.unshift(group.slice(0, at));
    }
  }

  /** Those not known to end a transaction first, so that a poll that gives up has marked them. Once all are, from the start. */
  private endersLast(rows: readonly TakenRow[]): readonly TakenRow[] {
    const known = rows.filter(({ key }) => this.enders.has(key));
    this.enders = new Set(known.length === rows.length ? [] : known.map(({ key }) => key));
    return [...rows.filter((row) => !known.includes(row)), ...known];
  }

  /**
   * The lock of the poll is gone, and whoever waited for it to correct a row has done so: that row is not marked, and the
   * next poll sends the correction. A query that may write cannot be asked again. `at` is the row it ended with.
   */
  private async markIfUnchanged(session: Session, group: readonly TakenRow[]): Promise<{ readonly error: Error | null; readonly at: number | null }> {
    let at: number | null = null;
    const result = await session.pool.transaction(async (tx) => {
      const there = new Map<string, number>();
      for (const row of this.readsOnly ? await this.claim(tx) : []) count(there, rowKey(JSON.stringify(row)));
      for (const [index, entry] of group.entries()) {
        if (this.readsOnly && !takeOne(there, entry.key)) continue;
        at = index;
        entry.marked = await this.ackRow(tx, entry);
      }
    });
    if (result.ok) return { error: null, at: null };
    for (const entry of group) entry.marked = false;
    return { error: result.error, at };
  }

  /**
   * The rows of a poll whose transaction failed, without dispatching them again. What a query that may write returns cannot
   * be compared first, so its rows wait for the next poll, which marks them under its lock. Not when no poll follows, or
   * they would be sent twice for sure, nor for an error of one row, which each poll would meet again (D-613).
   */
  private async markLater(session: Session, taken: readonly TakenRow[], error: Error): Promise<void> {
    for (const entry of taken) entry.marked = false;
    if (!this.readsOnly && session.live && !hasCode(error, TRANSACTION_ENDED)) return;
    await this.markAlone(session, taken);
  }

  /**
   * `recorded` decides the ack. A message recorded with an ERROR status can be reprocessed from the
   * store; leaving its row unacked would deliver it again to every healthy destination on every poll.
   */
  private async dispatchRow(session: Session, { row, content }: PolledRow): Promise<DispatchedRow> {
    const wanted = namesNotInRow(row, this.updateNames);
    const raw: RawMessage = {
      content,
      ...(wanted.length === 0 ? {} : { variablesWanted: wanted }),
      sourceMap: {
        database: this.config.database,
        host: this.config.host,
        port: this.config.port,
        rowData: row,
      },
    };

    const result = await session.dispatcher(raw);
    const failure = dispatchFailure(result);
    if (failure !== null) {
      this.logger.error(errorInfo(failure), 'Database row dispatch failed');
    }
    return { recorded: result.ok, variables: result.ok ? result.value.variables : {} };
  }

  /** Whether the row is marked processed. */
  private async ackRow(tx: TxQuery, { row, recorded, variables }: TakenRow): Promise<boolean> {
    if (this.config.updateMode === UPDATE_MODE.ON_SUCCESS && !recorded) return false;

    // A failed statement aborts a PostgreSQL transaction, and COMMIT then rolls back the acks
    // of rows already dispatched. The savepoint confines the failure to this row.
    const savepoint = SAVEPOINT[this.vendor];
    await tx.query(savepoint.set, []);
    try {
      const { sql, params } = this.preparedUpdate(updateValues(this.updateNames, row, variables));
      await tx.query(sql, params);
      if (savepoint.release !== null) await tx.query(savepoint.release, []);
      return true;
    } catch (err) {
      this.logger.error(errorInfo(err), 'Database mark-as-processed UPDATE failed; each poll tries again, without dispatching a recorded row');
      await tx.query(savepoint.undo, []);
      return false;
    }
  }

  /** Not for a full poll whose rows are marked one by one: the next takes the rest. */
  private tellOfMany(session: Session, rows: number): void {
    const many = this.readsOnly ? rows >= MAX_ROWS_PER_POLL && this.config.updateMode === UPDATE_MODE.NEVER : rows > MAX_ROWS_PER_POLL;
    if (!many || session.toldOfMany) return;
    session.toldOfMany = true;
    this.logger.warn({ database: this.config.database, rows, limit: MAX_ROWS_PER_POLL }, this.readsOnly ? MORE_MAY_WAIT : ALL_AT_ONCE);
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async drainPool(session: Session): Promise<void> {
    const destroyResult = await session.pool.destroy();
    if (!destroyResult.ok) {
      // Pool destruction failure is non-fatal during stop
    }
  }
}
