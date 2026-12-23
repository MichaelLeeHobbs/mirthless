import { expect, vi } from 'vitest';
import { stderr } from '@galvanigraph/core-util';
import { DatabaseReceiver, type DatabasePool, type DatabaseReceiverConfig, type PoolConfig, type RawMessage } from '../../../index.js';
import { makeMockLogger, type MockLogger } from '../../../__fixtures__/mock-logger.js';

type Row = Readonly<Record<string, unknown>>;

export interface RunningSource {
  readonly receiver: DatabaseReceiver;
  readonly log: MockLogger;
  /** The rows dispatched so far, as the message text holds them. */
  readonly rows: readonly Row[];
}

type SourceSettings = Pick<DatabaseReceiverConfig, 'selectQuery'> & Partial<DatabaseReceiverConfig>;

/** A started DATABASE source that polls every 100 ms. `onRow` runs while the row is in the pipeline. */
export async function startSource(
  pool: PoolConfig,
  settings: SourceSettings,
  onRow: (row: Row) => Promise<void> = async () => {},
  connections?: DatabasePool,
): Promise<RunningSource> {
  const rows: Row[] = [];
  const log = makeMockLogger();
  const receiver = new DatabaseReceiver({
    host: pool.host,
    port: pool.port,
    database: pool.database,
    username: pool.user,
    password: pool.password,
    updateQuery: '',
    updateMode: settings.updateQuery ? 'ON_SUCCESS' : 'NEVER',
    pollingIntervalMs: 100,
    rowFormat: 'JSON',
    ...settings,
  }, connections, log.logger);
  receiver.setDispatcher(async (raw: RawMessage) => {
    const row = JSON.parse(raw.content) as Row;
    rows.push(row);
    await onRow(row);
    return { ok: true, value: { messageId: rows.length }, error: null };
  });
  const started = await receiver.onStart();
  if (!started.ok) throw started.error;
  return { receiver, log, rows };
}

export async function stopSource(source: RunningSource | null): Promise<void> {
  await source?.receiver.onStop();
  await source?.receiver.onUndeploy();
}

/** The pool makes its next commit, and the answer to it is lost. */
export function losingOneAnswer<T extends DatabasePool>(pool: T): T {
  const transaction = pool.transaction.bind(pool);
  let lost = false;
  pool.transaction = async (fn) => {
    const result = await transaction(fn);
    if (lost || !result.ok) return result;
    lost = true;
    return { ok: false, value: null, error: stderr(new Error('Connection terminated unexpectedly')) };
  };
  return pool;
}

/**
 * Resolves once the poll after the one at once has ended. For a query that skips locked rows and writes, only that one
 * forgets the rows that are gone: the transaction that was lost can still hold them during the poll at once.
 */
export function pollAfterLoss(pool: DatabasePool): () => Promise<void> {
  const polls = vi.spyOn(pool, 'transaction');
  // The lost one, the one at once, the one to wait for, and one that starts only after it.
  return async () => { await expect.poll(() => polls.mock.calls.length).toBeGreaterThan(3); };
}

const gates = new Set<() => void>();

/** A promise and what resolves it. */
export function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  gates.add(open);
  return { opened, open };
}

/** So that a test which failed before it opened its gate does not hang the stop. */
export function openGates(): void {
  for (const open of gates) open();
  gates.clear();
}
