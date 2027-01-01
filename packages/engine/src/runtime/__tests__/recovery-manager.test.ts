import { describe, it, expect, vi, type Mock } from 'vitest';
import { RecoveryManager, type RecoveryStore, type UnprocessedMessage, type ConnectorMessageRecord } from '../recovery-manager.js';
import type { Result } from '@galvanigraph/core-util';

const CHANNEL_ID = '00000000-0000-0000-0000-000000000001';

function ok<T>(value: T): Result<T> {
  return { ok: true, value, error: null } as Result<T>;
}

function fail(message: string): Result<never> {
  return { ok: false, value: null, error: new Error(message) } as unknown as Result<never>;
}

function row(messageId: number, metaDataId: number, status: string): ConnectorMessageRecord {
  return { messageId, metaDataId, status };
}

function makeStore(
  messages: readonly UnprocessedMessage[],
  connectorMap: ReadonlyMap<number, readonly ConnectorMessageRecord[]>,
  /** Runs begun, this one included, as the store counts them. */
  begun = 1,
): RecoveryStore & { readonly runs: { readonly count: Mock; readonly end: Mock } } {
  const runs = { count: vi.fn().mockResolvedValue(ok(begun)), end: vi.fn().mockResolvedValue(undefined) };
  return {
    runs,
    runsOf: () => runs,
    getUnprocessedMessages: vi.fn().mockImplementation(
      (_channelId: string, afterMessageId: number, limit: number) =>
        Promise.resolve(ok(messages.filter((m) => m.messageId > afterMessageId).slice(0, limit))),
    ),
    getConnectorMessages: vi.fn().mockImplementation(
      (_channelId: string, messageId: number) => {
        const conns = connectorMap.get(messageId) ?? [];
        return Promise.resolve(ok(conns));
      },
    ),
    markProcessed: vi.fn().mockResolvedValue(ok(undefined)),
    hasSourceError: vi.fn().mockResolvedValue(ok(false)),
    finalizeMessage: vi.fn().mockResolvedValue(ok(undefined)),
    endFailed: vi.fn().mockResolvedValue(ok(undefined)),
  };
}

const RUNNING = new AbortController().signal;

describe('RecoveryManager, for one message', () => {
  const finish = (connectors: readonly ConnectorMessageRecord[], reprocess: Mock, redispatch: Mock = vi.fn(), begun = 1): { readonly store: ReturnType<typeof makeStore>; readonly done: Promise<boolean> } => {
    const store = makeStore([], new Map([[1, connectors]]), begun);
    return { store, done: new RecoveryManager(store, reprocess, redispatch).finishMessage(CHANNEL_ID, 1, RUNNING) };
  };
  const received = [row(1, 0, 'RECEIVED')];
  const routed = [row(1, 0, 'TRANSFORMED'), row(1, 1, 'RECEIVED')];

  it.each(['RAN', 'FAILED'])('has nothing left to do after its run (%s)', async (how) => {
    expect(await finish(received, vi.fn().mockResolvedValue(ok(how))).done).toBe(true);
  });

  it('has it left when it was left as it was', async () => {
    expect(await finish(received, vi.fn().mockResolvedValue(fail('no database'))).done).toBe(false);
  });

  it('sends what a crash left of it, and closes it', async () => {
    const redispatch = vi.fn().mockResolvedValue(ok('SENT'));
    const { store, done } = finish(routed, vi.fn(), redispatch);
    expect(await done).toBe(true);
    expect(redispatch).toHaveBeenCalledOnce();
    expect(store.finalizeMessage).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID, 1, 'SENT');
  });

  it('has it left when a destination was left, or it could not be closed', async () => {
    expect(await finish(routed, vi.fn(), vi.fn().mockResolvedValue(fail('no database'))).done).toBe(false);
    const { store, done } = finish(routed, vi.fn(), vi.fn().mockResolvedValue(ok('SENT')));
    vi.mocked(store.finalizeMessage).mockResolvedValue(fail('no database'));
    expect(await done).toBe(false);
  });

  it('has it left when it could not be read or counted', async () => {
    const unread = makeStore([], new Map());
    vi.mocked(unread.getConnectorMessages).mockResolvedValue(fail('no database'));
    expect(await new RecoveryManager(unread, vi.fn(), vi.fn()).finishMessage(CHANNEL_ID, 1, RUNNING)).toBe(false);
    const uncounted = makeStore([], new Map([[1, received]]));
    uncounted.runs.count.mockResolvedValue(fail('no database'));
    const reprocess = vi.fn();
    expect(await new RecoveryManager(uncounted, reprocess, vi.fn()).finishMessage(CHANNEL_ID, 1, RUNNING)).toBe(false);
    expect(reprocess).not.toHaveBeenCalled();
  });

  it('has nothing left to do for a message that is gone, and does not count it', async () => {
    const { store, done } = finish([], vi.fn());
    expect(await done).toBe(true);
    expect(store.runs.count).not.toHaveBeenCalled();
  });

  it('runs nothing once it is stopped', async () => {
    const store = makeStore([], new Map([[1, received]]));
    const reprocess = vi.fn();
    expect(await new RecoveryManager(store, reprocess, vi.fn()).finishMessage(CHANNEL_ID, 1, AbortSignal.abort())).toBe(false);
    expect(reprocess).not.toHaveBeenCalled();
  });
});

describe('RecoveryManager', () => {
  it('returns zeros when no unprocessed messages', async () => {
    const store = makeStore([], new Map());
    const reprocess = vi.fn().mockResolvedValue(ok('RAN'));
    const redispatch = vi.fn().mockResolvedValue(ok('SENT'));
    const mgr = new RecoveryManager(store, reprocess, redispatch);

    const result = await mgr.recover(CHANNEL_ID, RUNNING);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({ recovered: 0, errors: 0, skipped: 0, interrupted: false });
  });

  it('reprocesses source connector with RECEIVED status', async () => {
    const msgs: UnprocessedMessage[] = [{ messageId: 1, channelId: CHANNEL_ID, interruptedRuns: 0 }];
    const conns = new Map<number, ConnectorMessageRecord[]>([
      [1, [row(1, 0, 'RECEIVED')]],
    ]);
    const store = makeStore(msgs, conns);
    const reprocess = vi.fn().mockResolvedValue(ok('RAN'));
    const redispatch = vi.fn().mockResolvedValue(ok('SENT'));
    const mgr = new RecoveryManager(store, reprocess, redispatch);

    const result = await mgr.recover(CHANNEL_ID, RUNNING);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.recovered).toBe(1);
    expect(reprocess).toHaveBeenCalledWith(CHANNEL_ID, 1, undefined);
  });

  it('re-dispatches destination connector with RECEIVED status', async () => {
    const msgs: UnprocessedMessage[] = [{ messageId: 2, channelId: CHANNEL_ID, interruptedRuns: 0 }];
    const conns = new Map<number, ConnectorMessageRecord[]>([
      [2, [
        row(2, 0, 'SENT'),
        row(2, 1, 'RECEIVED'),
      ]],
    ]);
    const store = makeStore(msgs, conns);
    const reprocess = vi.fn().mockResolvedValue(ok('RAN'));
    const redispatch = vi.fn().mockResolvedValue(ok('SENT'));
    const mgr = new RecoveryManager(store, reprocess, redispatch);

    const result = await mgr.recover(CHANNEL_ID, RUNNING);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.recovered).toBe(1);
    expect(redispatch).toHaveBeenCalledWith(CHANNEL_ID, row(2, 1, 'RECEIVED'), undefined);
    expect(reprocess).not.toHaveBeenCalled();
  });

  it.each(['QUEUED', 'PENDING'])('leaves a %s destination to the queue and closes the message, as the pipeline does', async (status) => {
    const msgs: UnprocessedMessage[] = [{ messageId: 3, channelId: CHANNEL_ID, interruptedRuns: 0 }];
    const conns = new Map<number, ConnectorMessageRecord[]>([
      [3, [row(3, 0, 'TRANSFORMED'), row(3, 1, status)]],
    ]);
    const store = makeStore(msgs, conns);
    const reprocess = vi.fn().mockResolvedValue(ok('RAN'));
    const redispatch = vi.fn().mockResolvedValue(ok('SENT'));
    const mgr = new RecoveryManager(store, reprocess, redispatch);

    const result = await mgr.recover(CHANNEL_ID, RUNNING);

    expect(result.ok && result.value).toMatchObject({ recovered: 0, errors: 0, skipped: 2 });
    expect(redispatch).not.toHaveBeenCalled();
    expect(store.finalizeMessage).toHaveBeenCalledWith(CHANNEL_ID, 3, 'SENT');
    expect(store.markProcessed).not.toHaveBeenCalled();
  });

  it('skips SENT/FILTERED/ERROR status connectors', async () => {
    const msgs: UnprocessedMessage[] = [{ messageId: 4, channelId: CHANNEL_ID, interruptedRuns: 0 }];
    const conns = new Map<number, ConnectorMessageRecord[]>([
      [4, [
        row(4, 0, 'SENT'),
        row(4, 1, 'FILTERED'),
        row(4, 2, 'ERROR'),
      ]],
    ]);
    const store = makeStore(msgs, conns);
    const reprocess = vi.fn().mockResolvedValue(ok('RAN'));
    const redispatch = vi.fn().mockResolvedValue(ok('SENT'));
    const mgr = new RecoveryManager(store, reprocess, redispatch);

    const result = await mgr.recover(CHANNEL_ID, RUNNING);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.skipped).toBe(3);
    expect(result.value.recovered).toBe(0);
  });

  it('counts errors when reprocess fails', async () => {
    const msgs: UnprocessedMessage[] = [{ messageId: 5, channelId: CHANNEL_ID, interruptedRuns: 0 }];
    const conns = new Map<number, ConnectorMessageRecord[]>([
      [5, [row(5, 0, 'RECEIVED')]],
    ]);
    const store = makeStore(msgs, conns);
    const reprocess = vi.fn().mockResolvedValue(fail('reprocess failed'));
    const redispatch = vi.fn().mockResolvedValue(ok('SENT'));
    const mgr = new RecoveryManager(store, reprocess, redispatch);

    const result = await mgr.recover(CHANNEL_ID, RUNNING);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.errors).toBe(1);
    expect(result.value.recovered).toBe(0);
  });

  it('counts errors when connector messages query fails', async () => {
    const msgs: UnprocessedMessage[] = [{ messageId: 6, channelId: CHANNEL_ID, interruptedRuns: 0 }];
    const store: RecoveryStore = {
      getUnprocessedMessages: vi.fn().mockResolvedValue(ok(msgs)),
      getConnectorMessages: vi.fn().mockResolvedValue(fail('db error')),
      markProcessed: vi.fn().mockResolvedValue(ok(undefined)),
      hasSourceError: vi.fn(),
      finalizeMessage: vi.fn().mockResolvedValue(ok(undefined)),
      endFailed: vi.fn().mockResolvedValue(ok(undefined)),
      runsOf: () => ({ count: vi.fn(), end: vi.fn() }),
    };
    const reprocess = vi.fn().mockResolvedValue(ok('RAN'));
    const redispatch = vi.fn().mockResolvedValue(ok('SENT'));
    const mgr = new RecoveryManager(store, reprocess, redispatch);

    const result = await mgr.recover(CHANNEL_ID, RUNNING);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.errors).toBe(1);
    expect(result.value.recovered).toBe(0);
  });

  it('handles mixed statuses across multiple messages', async () => {
    const msgs: UnprocessedMessage[] = [
      { messageId: 10, channelId: CHANNEL_ID, interruptedRuns: 0 },
      { messageId: 11, channelId: CHANNEL_ID, interruptedRuns: 0 },
    ];
    const conns = new Map<number, ConnectorMessageRecord[]>([
      [10, [
        row(10, 0, 'RECEIVED'),
      ]],
      [11, [
        row(11, 0, 'SENT'),
        row(11, 1, 'QUEUED'),
      ]],
    ]);
    const store = makeStore(msgs, conns);
    const reprocess = vi.fn().mockResolvedValue(ok('RAN'));
    const redispatch = vi.fn().mockResolvedValue(ok('SENT'));
    const mgr = new RecoveryManager(store, reprocess, redispatch);

    const result = await mgr.recover(CHANNEL_ID, RUNNING);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.recovered).toBe(1);
    expect(result.value.skipped).toBe(2);
  });

  it('returns error when getUnprocessedMessages fails', async () => {
    const store: RecoveryStore = {
      getUnprocessedMessages: vi.fn().mockResolvedValue(fail('db down')),
      getConnectorMessages: vi.fn(),
      markProcessed: vi.fn(),
      hasSourceError: vi.fn(),
      finalizeMessage: vi.fn(),
      endFailed: vi.fn().mockResolvedValue(ok(undefined)),
      runsOf: () => ({ count: vi.fn(), end: vi.fn() }),
    };
    const reprocess = vi.fn();
    const redispatch = vi.fn();
    const mgr = new RecoveryManager(store, reprocess, redispatch);

    const result = await mgr.recover(CHANNEL_ID, RUNNING);

    expect(result.ok).toBe(false);
  });

  it.each([
    ['SENT', { recovered: 1, errors: 0 }],
    ['QUEUED', { recovered: 1, errors: 0 }],
    ['ERROR', { recovered: 0, errors: 1 }],
  ])('closes a message whose destination was recorded %s', async (outcome, counts) => {
    const conns = new Map<number, ConnectorMessageRecord[]>([
      [8, [row(8, 0, 'TRANSFORMED'), row(8, 1, 'RECEIVED')]],
    ]);
    const store = makeStore([{ messageId: 8, channelId: CHANNEL_ID, interruptedRuns: 0 }], conns);
    const redispatch = vi.fn(async () => {
      conns.set(8, [row(8, 0, 'TRANSFORMED'), row(8, 1, outcome)]);
      return ok(outcome as 'SENT');
    });

    const result = await new RecoveryManager(store, vi.fn(), redispatch).recover(CHANNEL_ID, RUNNING);

    expect(result.ok && result.value).toMatchObject(counts);
    expect(store.finalizeMessage).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID, 8, outcome === 'ERROR' ? 'ERROR' : 'SENT');
    expect(store.markProcessed).not.toHaveBeenCalled();
  });

  it('goes on with the other destinations after one it could not record, and leaves the message unprocessed', async () => {
    const store = makeStore([{ messageId: 9, channelId: CHANNEL_ID, interruptedRuns: 0 }], new Map([[9, [
      row(9, 0, 'TRANSFORMED'), row(9, 1, 'RECEIVED'), row(9, 2, 'RECEIVED'),
    ]]]));
    const redispatch = vi.fn().mockResolvedValueOnce(fail('db down')).mockResolvedValueOnce(ok('SENT'));

    const result = await new RecoveryManager(store, vi.fn(), redispatch).recover(CHANNEL_ID, RUNNING);

    expect(redispatch.mock.calls.map((c: unknown[]) => c[1])).toEqual([row(9, 1, 'RECEIVED'), row(9, 2, 'RECEIVED')]);
    expect(result.ok && result.value).toMatchObject({ recovered: 1, errors: 1 });
    expect(store.finalizeMessage).not.toHaveBeenCalled();
    expect(store.markProcessed).not.toHaveBeenCalled();
  });

  it('handles redispatch failure as error count', async () => {
    const msgs: UnprocessedMessage[] = [{ messageId: 7, channelId: CHANNEL_ID, interruptedRuns: 0 }];
    const conns = new Map<number, ConnectorMessageRecord[]>([
      [7, [
        row(7, 0, 'SENT'),
        row(7, 1, 'RECEIVED'),
      ]],
    ]);
    const store = makeStore(msgs, conns);
    const reprocess = vi.fn().mockResolvedValue(ok('RAN'));
    const redispatch = vi.fn().mockResolvedValue(fail('dispatch failed'));
    const mgr = new RecoveryManager(store, reprocess, redispatch);

    const result = await mgr.recover(CHANNEL_ID, RUNNING);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.errors).toBe(1);
    expect(result.value.recovered).toBe(0);
  });

  it('reprocesses a source left TRANSFORMED when the crash hit before routing', async () => {
    const msgs: UnprocessedMessage[] = [{ messageId: 20, channelId: CHANNEL_ID, interruptedRuns: 0 }];
    const conns = new Map<number, ConnectorMessageRecord[]>([
      [20, [row(20, 0, 'TRANSFORMED')]],
    ]);
    const store = makeStore(msgs, conns);
    const reprocess = vi.fn().mockResolvedValue(ok('RAN'));
    const mgr = new RecoveryManager(store, reprocess, vi.fn());

    const result = await mgr.recover(CHANNEL_ID, RUNNING);

    expect(reprocess).toHaveBeenCalledWith(CHANNEL_ID, 20, undefined);
    expect(result.ok && result.value.recovered).toBe(1);
    // The pipeline that runs it again finishes it.
    expect(store.markProcessed).not.toHaveBeenCalled();
  });

  it.each([['source first', false], ['source last', true]])('runs a message again once, and leaves its destinations to that, when it stopped after they were recorded and before routing: %s', async (_order, reversed) => {
    const rows: ConnectorMessageRecord[] = [
      row(25, 0, 'RECEIVED'), row(25, 1, 'RECEIVED'), row(25, 2, 'RECEIVED'),
    ];
    const store = makeStore([{ messageId: 25, channelId: CHANNEL_ID, interruptedRuns: 0 }], new Map([[25, reversed ? rows.reverse() : rows]]));
    const reprocess = vi.fn().mockResolvedValue(ok('RAN'));
    const redispatch = vi.fn().mockResolvedValue(ok('ERROR'));

    const result = await new RecoveryManager(store, reprocess, redispatch).recover(CHANNEL_ID, RUNNING);

    expect(reprocess).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID, 25, undefined);
    expect(redispatch).not.toHaveBeenCalled();
    expect(result.ok && result.value).toMatchObject({ recovered: 1, errors: 0 });
  });

  it('does not run a message again once the channel has begun to stop', async () => {
    const stop = new AbortController();
    const store = makeStore([{ messageId: 26, channelId: CHANNEL_ID, interruptedRuns: 0 }], new Map([[26, [row(26, 0, 'RECEIVED')]]]));
    const read = vi.mocked(store.getConnectorMessages).getMockImplementation()!;
    vi.mocked(store.getConnectorMessages).mockImplementation(async (...args) => { stop.abort(); return read(...args); });
    const reprocess = vi.fn();

    const result = await new RecoveryManager(store, reprocess, vi.fn()).recover(CHANNEL_ID, stop.signal);

    expect(reprocess).not.toHaveBeenCalled();
    expect(result.ok && result.value).toEqual({ recovered: 0, errors: 0, skipped: 0, interrupted: true });
  });

  it('does not reprocess a TRANSFORMED source once destinations exist (no duplicate sends)', async () => {
    const msgs: UnprocessedMessage[] = [{ messageId: 21, channelId: CHANNEL_ID, interruptedRuns: 0 }];
    const conns = new Map<number, ConnectorMessageRecord[]>([
      [21, [
        row(21, 0, 'TRANSFORMED'),
        row(21, 1, 'SENT'),
        row(21, 2, 'RECEIVED'),
      ]],
    ]);
    const store = makeStore(msgs, conns);
    const reprocess = vi.fn();
    const redispatch = vi.fn().mockResolvedValue(ok('SENT'));
    const mgr = new RecoveryManager(store, reprocess, redispatch);

    await mgr.recover(CHANNEL_ID, RUNNING);

    expect(reprocess).not.toHaveBeenCalled();
    expect(redispatch).toHaveBeenCalledWith(CHANNEL_ID, row(21, 2, 'RECEIVED'), undefined);
    expect(store.finalizeMessage).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID, 21, 'SENT');
  });

  it('marks a message processed when every connector is already final', async () => {
    const msgs: UnprocessedMessage[] = [{ messageId: 22, channelId: CHANNEL_ID, interruptedRuns: 0 }];
    const conns = new Map<number, ConnectorMessageRecord[]>([
      [22, [row(22, 0, 'TRANSFORMED'), row(22, 1, 'SENT')]],
    ]);
    const store = makeStore(msgs, conns);
    const mgr = new RecoveryManager(store, vi.fn(), vi.fn());

    await mgr.recover(CHANNEL_ID, RUNNING);

    expect(store.finalizeMessage).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID, 22, 'SENT');
  });

  it('gives a routed source its final status: SENT when every destination delivered', async () => {
    const msgs: UnprocessedMessage[] = [{ messageId: 30, channelId: CHANNEL_ID, interruptedRuns: 0 }];
    const conns = new Map<number, ConnectorMessageRecord[]>([
      [30, [row(30, 0, 'TRANSFORMED'), row(30, 1, 'RECEIVED')]],
    ]);
    const store = makeStore(msgs, conns);
    const redispatch = vi.fn().mockImplementation(async () => {
      conns.set(30, [row(30, 0, 'TRANSFORMED'), row(30, 1, 'SENT')]);
      return ok('SENT');
    });

    await new RecoveryManager(store, vi.fn(), redispatch).recover(CHANNEL_ID, RUNNING);

    expect(store.finalizeMessage).toHaveBeenCalledWith(CHANNEL_ID, 30, 'SENT');
  });

  it('gives a routed source ERROR when a destination failed in recovery, whose redispatch has raised the alert', async () => {
    const store = makeStore([{ messageId: 31, channelId: CHANNEL_ID, interruptedRuns: 0 }], new Map());
    vi.mocked(store.getConnectorMessages)
      .mockResolvedValueOnce(ok([row(31, 0, 'TRANSFORMED'), row(31, 1, 'SENT'), row(31, 2, 'RECEIVED')]))
      .mockResolvedValueOnce(ok([row(31, 0, 'TRANSFORMED'), row(31, 1, 'SENT'), row(31, 2, 'ERROR')]));

    await new RecoveryManager(store, vi.fn(), vi.fn().mockResolvedValue(ok('ERROR'))).recover(CHANNEL_ID, RUNNING);

    expect(store.finalizeMessage).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID, 31, 'ERROR');
    expect(store.endFailed).not.toHaveBeenCalled();
  });

  const SOURCE = ['SOURCE_CONNECTOR', 'PREPROCESSOR_SCRIPT', 'SOURCE_FILTER', 'SOURCE_TRANSFORMER'];
  const POSTPROCESSOR = ['POSTPROCESSOR_SCRIPT', 'SOURCE_CONNECTOR'];
  const DESTINATION = ['DESTINATION_CONNECTOR', 'DESTINATION_FILTER', 'DESTINATION_TRANSFORMER'];
  it.each([
    ['its postprocessor', true, 'SENT', POSTPROCESSOR],
    ['a destination', false, 'ERROR', DESTINATION],
    ['both', true, 'ERROR', [...POSTPROCESSOR, ...DESTINATION]],
  ])('ends a routed message as one that had failed, with an alert of each type it may have, when before the stop it failed in %s (#947)', async (_where, sourceError, destination, types) => {
    const store = makeStore([{ messageId: 33, channelId: CHANNEL_ID, interruptedRuns: 0 }], new Map([[33, [row(33, 0, 'TRANSFORMED'), row(33, 1, destination)]]]));
    vi.mocked(store.hasSourceError).mockResolvedValue(ok(sourceError));

    await new RecoveryManager(store, vi.fn(), vi.fn()).recover(CHANNEL_ID, RUNNING);

    expect(store.endFailed).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID, 33, types);
    expect(store.finalizeMessage).not.toHaveBeenCalled();
  });

  it('ends a message as one that had failed when one destination failed before the stop and another in recovery (#947)', async () => {
    const store = makeStore([{ messageId: 38, channelId: CHANNEL_ID, interruptedRuns: 0 }], new Map([[38, [row(38, 0, 'TRANSFORMED'), row(38, 1, 'ERROR'), row(38, 2, 'RECEIVED')]]]));

    await new RecoveryManager(store, vi.fn(), vi.fn().mockResolvedValue(ok('ERROR'))).recover(CHANNEL_ID, RUNNING);

    expect(store.endFailed).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID, 38, DESTINATION);
  });

  it('leaves a message unprocessed when whether it had failed cannot be read (#947)', async () => {
    const store = makeStore([{ messageId: 34, channelId: CHANNEL_ID, interruptedRuns: 0 }], new Map([[34, [row(34, 0, 'TRANSFORMED'), row(34, 1, 'SENT')]]]));
    vi.mocked(store.hasSourceError).mockResolvedValue(fail('no database'));

    const result = await new RecoveryManager(store, vi.fn(), vi.fn()).recover(CHANNEL_ID, RUNNING);

    expect(result.ok && result.value.errors).toBe(1);
    expect(store.finalizeMessage).not.toHaveBeenCalled();
    expect(store.markProcessed).not.toHaveBeenCalled();
  });

  it.each([
    ['before its destinations were recorded', [row(35, 0, 'RECEIVED')], SOURCE],
    ['after they were', [row(35, 0, 'RECEIVED'), row(35, 1, 'RECEIVED')], SOURCE],
    ['once its source was done, and it had no destination', [row(35, 0, 'TRANSFORMED')], POSTPROCESSOR],
  ])('closes a message that had failed %s as ERROR, and does not run it again (#947)', async (_when, connectors, types) => {
    const store = makeStore([{ messageId: 35, channelId: CHANNEL_ID, interruptedRuns: 0 }], new Map([[35, connectors]]));
    vi.mocked(store.hasSourceError).mockResolvedValue(ok(true));
    const [reprocess, redispatch] = [vi.fn().mockResolvedValue(ok('RAN')), vi.fn().mockResolvedValue(ok('SENT'))];

    const result = await new RecoveryManager(store, reprocess, redispatch).recover(CHANNEL_ID, RUNNING);

    expect(reprocess).not.toHaveBeenCalled();
    expect(redispatch).not.toHaveBeenCalled();
    expect(store.runs.count).not.toHaveBeenCalled();
    expect(store.endFailed).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID, 35, types);
    expect(store.finalizeMessage).not.toHaveBeenCalled();
    expect(result.ok && result.value).toMatchObject({ recovered: 0, errors: 1 });
  });

  it('has a failed message left when its end cannot be saved (#947)', async () => {
    const store = makeStore([], new Map([[36, [row(36, 0, 'RECEIVED')]]]));
    vi.mocked(store.hasSourceError).mockResolvedValue(ok(true));
    vi.mocked(store.endFailed).mockResolvedValue(fail('db down'));

    expect(await new RecoveryManager(store, vi.fn(), vi.fn()).finishMessage(CHANNEL_ID, 36, RUNNING)).toBe(false);
  });

  it('does not run a message again when whether it had failed cannot be read (#947)', async () => {
    const store = makeStore([], new Map([[37, [row(37, 0, 'RECEIVED')]]]));
    vi.mocked(store.hasSourceError).mockResolvedValue(fail('no database'));
    const reprocess = vi.fn().mockResolvedValue(ok('RAN'));

    expect(await new RecoveryManager(store, reprocess, vi.fn()).finishMessage(CHANNEL_ID, 37, RUNNING)).toBe(false);
    expect(reprocess).not.toHaveBeenCalled();
    expect(store.endFailed).not.toHaveBeenCalled();
  });

  it('does not touch a source that already has its final status', async () => {
    const msgs: UnprocessedMessage[] = [{ messageId: 32, channelId: CHANNEL_ID, interruptedRuns: 0 }];
    const conns = new Map<number, ConnectorMessageRecord[]>([
      [32, [row(32, 0, 'SENT'), row(32, 1, 'SENT')]],
    ]);
    const store = makeStore(msgs, conns);

    await new RecoveryManager(store, vi.fn(), vi.fn()).recover(CHANNEL_ID, RUNNING);

    expect(store.finalizeMessage).not.toHaveBeenCalled();
    expect(store.markProcessed).toHaveBeenCalledWith(CHANNEL_ID, 32);
  });

  it('leaves the message unprocessed when the final source status cannot be saved', async () => {
    const msgs: UnprocessedMessage[] = [{ messageId: 33, channelId: CHANNEL_ID, interruptedRuns: 0 }];
    const conns = new Map<number, ConnectorMessageRecord[]>([
      [33, [row(33, 0, 'TRANSFORMED'), row(33, 1, 'SENT')]],
    ]);
    const store = makeStore(msgs, conns);
    vi.mocked(store.finalizeMessage).mockResolvedValue(fail('db down'));

    const result = await new RecoveryManager(store, vi.fn(), vi.fn()).recover(CHANNEL_ID, RUNNING);

    expect(store.markProcessed).not.toHaveBeenCalled();
    expect(result.ok && result.value.errors).toBe(1);
  });

  it('reads unprocessed messages a page at a time and recovers them all', async () => {
    const msgs: UnprocessedMessage[] = Array.from({ length: 450 }, (_, i) => ({ messageId: i + 1, channelId: CHANNEL_ID, interruptedRuns: 0 }));
    const conns = new Map<number, ConnectorMessageRecord[]>(msgs.map((m) => [m.messageId, [row(m.messageId, 0, 'RECEIVED')]]));
    const store = makeStore(msgs, conns);
    const reprocess = vi.fn().mockResolvedValue(ok('RAN'));
    const mgr = new RecoveryManager(store, reprocess, vi.fn());

    const result = await mgr.recover(CHANNEL_ID, RUNNING);

    expect(result.ok && result.value.recovered).toBe(450);
    const calls = (store.getUnprocessedMessages as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.map((c: unknown[]) => [c[1], c[2]])).toEqual([[0, 200], [200, 200], [400, 200]]);
  });

  it('does not loop forever on messages that keep failing', async () => {
    const msgs: UnprocessedMessage[] = Array.from({ length: 200 }, (_, i) => ({ messageId: i + 1, channelId: CHANNEL_ID, interruptedRuns: 0 }));
    const conns = new Map<number, ConnectorMessageRecord[]>(msgs.map((m) => [m.messageId, [row(m.messageId, 0, 'RECEIVED')]]));
    const store = makeStore(msgs, conns);
    const mgr = new RecoveryManager(store, vi.fn().mockResolvedValue(fail('still broken')), vi.fn());

    const result = await mgr.recover(CHANNEL_ID, RUNNING);

    expect(result.ok && result.value.errors).toBe(200);
    expect(store.getUnprocessedMessages).toHaveBeenCalledTimes(2);
  });

  describe('when the channel stops', () => {
    const received = (count: number): { readonly msgs: UnprocessedMessage[]; readonly conns: Map<number, ConnectorMessageRecord[]> } => {
      const msgs = Array.from({ length: count }, (_, i) => ({ messageId: i + 1, channelId: CHANNEL_ID, interruptedRuns: 0 }));
      return { msgs, conns: new Map(msgs.map((m) => [m.messageId, [row(m.messageId, 1, 'RECEIVED')]])) };
    };

    it('takes no message after it, and says it was interrupted', async () => {
      const stop = new AbortController();
      const { msgs, conns } = received(12);
      const store = makeStore(msgs, conns);
      const redispatched: number[] = [];
      const redispatch = vi.fn(async (_c: string, { messageId }: ConnectorMessageRecord) => {
        redispatched.push(messageId);
        if (messageId === 5) stop.abort();
        return ok('SENT' as const);
      });

      const result = await new RecoveryManager(store, vi.fn(), redispatch).recover(CHANNEL_ID, stop.signal);

      expect(store.getConnectorMessages).toHaveBeenCalledTimes(5);
      expect(redispatched).toEqual([1, 2, 3, 4, 5]);
      expect(result.ok && result.value).toMatchObject({ recovered: 5, errors: 0, interrupted: true });
    });

    it('reads no further page after it', async () => {
      const stop = new AbortController();
      const { msgs, conns } = received(450);
      const store = makeStore(msgs, conns);
      const redispatch = vi.fn(async (_c: string, { messageId }: ConnectorMessageRecord) => {
        if (messageId === 200) stop.abort();
        return ok('SENT' as const);
      });

      await new RecoveryManager(store, vi.fn(), redispatch).recover(CHANNEL_ID, stop.signal);

      expect(store.getUnprocessedMessages).toHaveBeenCalledOnce();
    });

    it('leaves a message unprocessed when it came between two of its destinations', async () => {
      const stop = new AbortController();
      const store = makeStore([{ messageId: 1, channelId: CHANNEL_ID, interruptedRuns: 0 }], new Map([[1, [
        row(1, 1, 'RECEIVED'), row(1, 2, 'RECEIVED'),
      ]]]));
      const redispatch = vi.fn(async () => { stop.abort(); return ok('SENT' as const); });

      const result = await new RecoveryManager(store, vi.fn(), redispatch).recover(CHANNEL_ID, stop.signal);

      expect(redispatch).toHaveBeenCalledOnce();
      expect(store.markProcessed).not.toHaveBeenCalled();
      expect(result.ok && result.value.interrupted).toBe(true);
    });
  });

  describe('a message that a server stop interrupts again and again (#401)', () => {
    const one = (interruptedRuns = 0): UnprocessedMessage[] => [{ messageId: 1, channelId: CHANNEL_ID, interruptedRuns }];
    const unrouted = new Map([[1, [row(1, 0, 'RECEIVED')]]]);
    const routed = new Map([[1, [row(1, 0, 'TRANSFORMED'), row(1, 1, 'SENT'), row(1, 2, 'RECEIVED'), row(1, 3, 'RECEIVED')]]]);
    const TOO_OFTEN = expect.stringContaining('stopped 3 times');

    it('is counted before it runs, and no longer once it is finished', async () => {
      const store = makeStore(one(), unrouted);
      const reprocess = vi.fn(async () => {
        expect(store.runs.count).toHaveBeenCalledExactlyOnceWith(1);
        expect(store.runs.end).not.toHaveBeenCalled();
        return ok('RAN' as const);
      });

      await new RecoveryManager(store, reprocess, vi.fn()).recover(CHANNEL_ID, RUNNING);

      expect(reprocess).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID, 1, undefined);
      expect(store.runs.end).toHaveBeenCalledExactlyOnceWith(1, true);
    });

    it.each([
      ['its source could not be run', unrouted],
      ['a destination was left as it was', routed],
    ])('is given back when %s and the server still runs', async (_why, connectors) => {
      const store = makeStore(one(), connectors);

      await new RecoveryManager(store, vi.fn().mockResolvedValue(fail('left')), vi.fn().mockResolvedValue(fail('left'))).recover(CHANNEL_ID, RUNNING);

      expect(store.runs.end).toHaveBeenCalledExactlyOnceWith(1, false);
    });

    it.each([[2, undefined], [3, TOO_OFTEN], [4, TOO_OFTEN]])('interrupted %i times before: its source is told %s', async (begun, refusal) => {
      const reprocess = vi.fn().mockResolvedValue(ok('FAILED'));

      await new RecoveryManager(makeStore(one(begun - 1), unrouted, begun), reprocess, vi.fn()).recover(CHANNEL_ID, RUNNING);

      expect(reprocess).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID, 1, refusal);
    });

    it('ends each destination that waits, and closes the message, after 3', async () => {
      const store = makeStore(one(2), routed, 3);
      const redispatch = vi.fn().mockResolvedValue(ok('ERROR'));

      await new RecoveryManager(store, vi.fn(), redispatch).recover(CHANNEL_ID, RUNNING);

      expect(redispatch.mock.calls).toEqual([[CHANNEL_ID, row(1, 2, 'RECEIVED'), TOO_OFTEN], [CHANNEL_ID, row(1, 3, 'RECEIVED'), TOO_OFTEN]]);
      expect(store.finalizeMessage).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID, 1, 'SENT');
      expect(store.runs.end).toHaveBeenCalledExactlyOnceWith(1, true);
    });

    it('is not run when it cannot be counted', async () => {
      const store = makeStore(one(), unrouted);
      store.runs.count.mockResolvedValue(fail('db down'));
      const reprocess = vi.fn();

      const result = await new RecoveryManager(store, reprocess, vi.fn()).recover(CHANNEL_ID, RUNNING);

      expect(reprocess).not.toHaveBeenCalled();
      expect(result.ok && result.value.errors).toBe(1);
    });

    it('is not counted when nothing of it is left to run', async () => {
      const store = makeStore(one(), new Map([[1, [row(1, 0, 'TRANSFORMED'), row(1, 1, 'SENT')]]]));

      await new RecoveryManager(store, vi.fn(), vi.fn()).recover(CHANNEL_ID, RUNNING);

      expect(store.runs.count).not.toHaveBeenCalled();
      expect(store.finalizeMessage).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID, 1, 'SENT');
    });

    it.each([
      ['one that was interrupted', 1],
      ['one that waited in a channel that answered on receipt', -1],
    ])('%s runs alone, in its turn', async (_which, interruptedRuns) => {
      const msgs = Array.from({ length: 9 }, (_, i) => ({ messageId: i + 1, channelId: CHANNEL_ID, interruptedRuns: i === 3 || i === 4 ? interruptedRuns : 0 }));
      const conns = new Map(msgs.map((m) => [m.messageId, [row(m.messageId, 0, 'RECEIVED')]]));
      const running = new Set<number>();
      const together: number[][] = [];
      const reprocess = vi.fn(async (_c: string, messageId: number) => {
        running.add(messageId);
        await new Promise((resolve) => { setTimeout(resolve, 1); });
        together.push([...running]);
        running.delete(messageId);
        return ok('RAN' as const);
      });

      await new RecoveryManager(makeStore(msgs, conns), reprocess, vi.fn()).recover(CHANNEL_ID, RUNNING);

      expect(together.filter((ids) => ids.includes(4) || ids.includes(5))).toEqual([[4], [5]]);
      expect(reprocess.mock.calls.map(([, id]) => id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    });
  });

  it('recovers at most a few messages at once', async () => {
    const msgs: UnprocessedMessage[] = Array.from({ length: 40 }, (_, i) => ({ messageId: i + 1, channelId: CHANNEL_ID, interruptedRuns: 0 }));
    const conns = new Map<number, ConnectorMessageRecord[]>(msgs.map((m) => [m.messageId, [row(m.messageId, 0, 'RECEIVED')]]));
    let running = 0;
    let peak = 0;
    const reprocess = vi.fn().mockImplementation(async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => { setTimeout(resolve, 1); });
      running -= 1;
      return ok(undefined);
    });
    const mgr = new RecoveryManager(makeStore(msgs, conns), reprocess, vi.fn());

    await mgr.recover(CHANNEL_ID, RUNNING);

    expect(reprocess).toHaveBeenCalledTimes(40);
    expect(peak).toBeLessThanOrEqual(5);
  });
});
