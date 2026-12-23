// A database source that marks all rows with one statement per poll must never have it mark a row that was not sent (#775, D-518).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseReceiver, ROW_FORMAT, UPDATE_MODE, type DatabaseReceiverConfig } from '../database-receiver.js';
import { SNAPSHOT_CONFLICT, isRefusedByServer, type DatabasePool, type ReadingTx } from '../connection-pool.js';
import { makeMockLogger } from '../../__fixtures__/mock-logger.js';

interface Row { readonly id: number; readonly name?: string; readonly ack?: number }

const POLL_MS = 1_000;
const MARK = 'UPDATE t SET done = true WHERE NOT done';
const CONFIG: DatabaseReceiverConfig = {
  host: 'db.test', port: 5432, database: 'd', username: 'u', password: 'p', selectQuery: 'SELECT id FROM t WHERE NOT done', updateQuery: MARK,
  updateMode: UPDATE_MODE.ONCE, pollingIntervalMs: POLL_MS, rowFormat: ROW_FORMAT.JSON,
};

/** A table that a poll reads in batches of `batch`, and whose rows go once the statement marks them. */
function table(rows: Row[], batch = 1_000) {
  const state = {
    rows,
    /** What the statement (`marked: false`), or the commit after it, does the next times. */
    failures: [] as { readonly error: Error; readonly marked: boolean }[],
    statements: [] as { readonly sql: string; readonly marks: number }[],
    selects: 0,
    onStatement: () => {},
    /** How many batches come before the read fails, when it does. */
    readFailsAfter: null as number | null,
  };
  const readingTransaction = async <T>(fn: (tx: ReadingTx) => Promise<T>): Promise<unknown> => {
    let unanswered: Error | null = null;
    try {
      const value = await fn({
        async *batches() {
          state.selects += 1;
          const read = [...state.rows];
          for (let at = 0; at < read.length; at += batch) {
            if (state.readFailsAfter === at / batch) throw new Error('Query read timeout');
            yield read.slice(at, at + batch) as unknown as Record<string, unknown>[];
          }
        },
        query: async (sql) => {
          state.onStatement();
          state.statements.push({ sql, marks: state.rows.length });
          const failure = state.failures.shift();
          if (failure === undefined || failure.marked) state.rows = [];
          if (failure?.marked === true) unanswered = failure.error;
          else if (failure !== undefined) throw failure.error;
          return { rows: [], rowCount: 0 };
        },
      });
      if (unanswered !== null) throw unanswered;
      return { ok: true, value, error: null };
    } catch (error) {
      return { ok: false, value: null, error };
    }
  };
  const done = async (): Promise<unknown> => ({ ok: true, value: undefined, error: null });
  return { state, pool: { create: done, destroy: done, readingTransaction } as unknown as DatabasePool };
}

const numbered = (from: number, to: number): Row[] => Array.from({ length: to - from + 1 }, (_, i) => ({ id: from + i }));

describe('isRefusedByServer', () => {
  it.each([
    ['23503', true], [SNAPSHOT_CONFLICT, true], ['ER_LOCK_DEADLOCK', true],
    ['08006', false], ['40003', false], ['57P01', false], ['ER_SERVER_SHUTDOWN', false], ['ECONNRESET', false], ['EPIPE', false], ['PROTOCOL_CONNECTION_LOST', false], [undefined, false],
  ])('takes %s as %s', (code, refused) => {
    expect(isRefusedByServer(Object.assign(new Error('x'), { code }))).toBe(refused);
  });
});

describe('A database source that marks once per poll', () => {
  let receiver: DatabaseReceiver;
  let sent: number[];
  let health: (string | null)[];
  /** Runs while a row is in the pipeline; says whether the pipeline recorded it. */
  let onRow: (id: number) => boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    health = [];
    onRow = () => true;
  });

  afterEach(async () => {
    await receiver.onStop();
    vi.useRealTimers();
  });

  async function start(pool: DatabasePool): Promise<void> {
    receiver = new DatabaseReceiver(CONFIG, pool, makeMockLogger().logger);
    receiver.setHealthHandler((failure) => { health.push(failure === null ? null : failure.message); });
    receiver.setDispatcher(async (raw) => {
      const { id } = JSON.parse(raw.content) as Row;
      sent.push(id);
      if (!onRow(id)) return { ok: false, value: null, error: new Error('store down') } as never;
      return { ok: true, value: { messageId: id, status: id === 2 ? 'ERROR' : 'PROCESSED' }, error: null };
    });
    await receiver.onStart();
  }

  const poll = (): Promise<unknown> => vi.advanceTimersByTimeAsync(POLL_MS);

  it('sends every row the query returns, past 1,000 too, before the one statement', async () => {
    const { pool, state } = table(numbered(1, 2_500));
    await start(pool);
    const sentAtStatement: number[] = [];
    state.onStatement = () => { sentAtStatement.push(sent.length); };

    await poll();

    expect(sent).toEqual(numbered(1, 2_500).map((row) => row.id));
    expect(state.statements).toEqual([{ sql: MARK, marks: 2_500 }]);
    expect(sentAtStatement).toEqual([2_500]);
    expect(health).toEqual([null]);
  });

  it('runs no statement when the query returns no row', async () => {
    const { pool, state } = table([]);
    await start(pool);
    await poll();
    expect(state).toMatchObject({ selects: 1, statements: [] });
  });

  it('marks nothing while one row cannot be recorded, says so, and then sends only that one again', async () => {
    const { pool, state } = table(numbered(1, 3));
    onRow = (id) => id !== 1;
    await start(pool);

    await poll();
    expect(sent).toEqual([1, 2, 3]);
    expect(state.statements).toEqual([]);
    expect(health).toEqual(['1 of 3 rows could not be recorded, so updateQuery did not run']);

    onRow = () => true;
    await vi.advanceTimersByTimeAsync(10 * POLL_MS);
    expect(sent).toEqual([1, 2, 3, 1]);
    expect(state.statements).toEqual([{ sql: MARK, marks: 3 }]);
  });

  it.each(['onStop', 'onHalt'] as const)('marks nothing after %s in mid-poll, and sends only the rest once it is started again', async (end) => {
    const { pool, state } = table(numbered(1, 5), 2);
    let ending: Promise<unknown> = Promise.resolve();
    onRow = (id) => {
      if (id === 3 && sent.length === 3) ending = receiver[end]();
      return true;
    };
    await start(pool);
    await poll();
    await ending;
    expect(sent).toEqual([1, 2, 3]);
    expect(state.statements).toEqual([]);

    await receiver.onStart();
    await poll();
    expect(sent).toEqual([1, 2, 3, 4, 5]);
    expect(state.statements).toEqual([{ sql: MARK, marks: 5 }]);
  });

  it('marks nothing when the read fails or takes too long, says so, and then sends the rows that are left', async () => {
    const { state, pool } = table(numbered(1, 3), 2);
    state.readFailsAfter = 1;
    await start(pool);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect({ sent, statements: state.statements, health: health.at(-1) }).toEqual({ sent: [1, 2], statements: [], health: 'Query read timeout' });

    state.readFailsAfter = null;
    await vi.advanceTimersByTimeAsync(3 * POLL_MS);
    expect({ sent, statements: state.statements, health: health.at(-1) }).toEqual({ sent: [1, 2, 3], statements: [{ sql: MARK, marks: 3 }], health: null });
  });

  it('marks the rows when it is stopped during the last one, since all of them are sent', async () => {
    const { pool, state } = table(numbered(1, 3));
    let ending: Promise<unknown> = Promise.resolve();
    onRow = (id) => {
      if (id === 3) ending = receiver.onStop();
      return true;
    };
    await start(pool);
    await poll();
    await ending;
    expect(state.statements).toEqual([{ sql: MARK, marks: 3 }]);
  });

  it('sends no row twice while its statement fails, reports that, and tries the statement again', async () => {
    const { pool, state } = table(numbered(1, 2));
    state.failures = [{ error: new Error('no such column'), marked: false }];
    await start(pool);

    await poll();
    expect(health).toEqual(['no such column']);
    state.rows = [...state.rows, { id: 3 }];
    await vi.advanceTimersByTimeAsync(10 * POLL_MS);

    expect(sent).toEqual([1, 2, 3]);
    expect(state.statements.map((s) => s.marks)).toEqual([2, 3]);
    expect(health.at(-1)).toBeNull();
  });

  it('tries again at once, and reports nothing, when a row changed during the poll', async () => {
    const { pool, state } = table([{ id: 1 }, { id: 2 }]);
    state.failures = [{ error: Object.assign(new Error('could not serialize access'), { code: SNAPSHOT_CONFLICT }), marked: false }];
    await start(pool);
    await poll();
    expect(sent).toEqual([1, 2]);
    expect(state).toMatchObject({ selects: 2, rows: [] });
    expect(health).toEqual([null]);
  });

  it('sends a row that comes back after the rows were marked', async () => {
    const { pool, state } = table([{ id: 1 }]);
    await start(pool);
    await poll();
    state.rows = [{ id: 1 }];
    await poll();
    expect(sent).toEqual([1, 1]);
    expect(health.at(-1)).toBeNull();
  });

  it('sends a row that is back at the very next poll after a commit without an answer, and says the rows may be marked', async () => {
    const { pool, state } = table([{ id: 1 }]);
    state.failures = [{ error: new Error('Connection terminated unexpectedly'), marked: true }];
    await start(pool);
    await poll();
    expect(health).toEqual([expect.stringMatching(/did not answer the commit.*may be marked or not/)]);

    state.rows = [{ id: 1 }];
    await vi.advanceTimersByTimeAsync(3 * POLL_MS);
    expect(sent).toEqual([1, 1]);
    expect(health.at(-1)).toBeNull();
  });

  it('sends no row again when the database refused the commit', async () => {
    const { pool, state } = table([{ id: 1 }]);
    state.failures = [{ error: Object.assign(new Error('violates a deferred constraint'), { code: '23503' }), marked: true }];
    await start(pool);
    await poll();
    state.rows = [{ id: 1 }];
    await vi.advanceTimersByTimeAsync(3 * POLL_MS);
    expect(sent).toEqual([1]);
    expect(state.rows).toEqual([]);
  });

  it('says what to do when the channel changes the rows it reads at each poll', async () => {
    const { pool, state } = table([{ id: 1, ack: 0 }]);
    const conflict = { error: Object.assign(new Error('could not serialize access'), { code: SNAPSHOT_CONFLICT }), marked: false };
    state.failures = [conflict, conflict];
    onRow = () => {
      state.rows = [{ id: 1, ack: sent.length }];
      return true;
    };
    await start(pool);
    await poll();
    expect(sent).toEqual([1, 1]);
    expect(health).toEqual([expect.stringMatching(/changed twice.*leave the columns it writes out of selectQuery/)]);
  });

  it('sends one more row that reads the same as those it sent and could not mark', async () => {
    const { pool, state } = table([{ id: 7 }, { id: 7 }]);
    state.failures = [{ error: new Error('locked'), marked: false }];
    await start(pool);
    await poll();
    state.rows = [{ id: 7 }, { id: 7 }, { id: 7 }];
    await vi.advanceTimersByTimeAsync(10 * POLL_MS);
    expect(sent).toEqual([7, 7, 7]);
    expect(state.rows).toEqual([]);
  });

  describe('at deploy', () => {
    const deploy = async (settings: Partial<DatabaseReceiverConfig>): Promise<string | null> => {
      receiver = new DatabaseReceiver({ ...CONFIG, ...settings }, table([]).pool, makeMockLogger().logger);
      const result = await receiver.onDeploy();
      return result.ok ? null : result.error.message;
    };

    it('refuses a statement that names a value, for it has no row', async () => {
      expect(await deploy({ updateQuery: 'UPDATE t SET note = ${note} WHERE id = ${id}' })).toContain('updateQuery names ${note}, ${id}, and with updateMode ONCE');
    });

    it('refuses a query that skips locked rows, which the statement would mark', async () => {
      expect(await deploy({ selectQuery: 'SELECT id FROM t FOR UPDATE skip  locked' })).toContain('selectQuery has SKIP LOCKED');
      expect(await deploy({ selectQuery: "SELECT id FROM t WHERE note <> 'skip locked' FOR UPDATE" })).toBeNull();
    });

    it('needs a statement', async () => {
      expect(await deploy({ updateQuery: '' })).toContain('Update query is required');
    });
  });
});
