import { describe, it, expect, vi } from 'vitest';
import type { Result } from '@galvanigraph/core-util';
import { RunsUnderWay, type MessageRun, type RunStore } from '../runs-under-way.js';

const ok = <T>(value: T): Result<T> => ({ ok: true, value, error: null }) as Result<T>;
const fail = (message: string): Result<never> => ({ ok: false, value: null, error: new Error(message) }) as unknown as Result<never>;
const run = (messageId: number, metaDataId = 0): MessageRun => ({ channelId: 'c1', messageId, metaDataId });

/** What the store has counted, by message. */
function setup(store: Partial<RunStore> = {}): { readonly counts: Map<number, number>; readonly runs: RunsUnderWay; readonly onNotGivenBack: ReturnType<typeof vi.fn> } {
  const counts = new Map<number, number>();
  const add = (messageId: number, n: number): number => {
    counts.set(messageId, (counts.get(messageId) ?? 0) + n);
    return counts.get(messageId)!;
  };
  const onNotGivenBack = vi.fn();
  const runs = new RunsUnderWay({
    countRun: async ({ messageId }) => ok(add(messageId, 1)),
    giveBackRuns: async (given) => { for (const { messageId } of given) add(messageId, -1); return ok(undefined); },
    ...store,
  }, onNotGivenBack);
  return { counts, runs, onNotGivenBack };
}

describe('RunsUnderWay', () => {
  it('leaves a run counted that finished or never ended', async () => {
    const { counts, runs } = setup();

    expect(await runs.count(run(1))).toEqual(ok(1));
    expect(await runs.count(run(2))).toEqual(ok(1));
    await runs.end(run(1), true);

    expect([...counts]).toEqual([[1, 1], [2, 1]]);
  });

  it('gives back a run that ended by itself without finishing, once', async () => {
    const { counts, runs } = setup();
    await runs.count(run(1));

    await runs.end(run(1), false);
    await runs.end(run(1), false);

    expect(counts.get(1)).toBe(0);
  });

  it('gives back every run under way when someone stops the server, first runs too, and nothing twice', async () => {
    const { counts, runs } = setup();
    runs.first(run(1));
    runs.first(run(2));
    await runs.end(run(2), true);
    await runs.count(run(3));
    await runs.count(run(4, 1));

    await runs.serverStops(true);
    await runs.end(run(3), false);

    expect([...counts].sort()).toEqual([[1, -1], [3, 0], [4, 0]]);
  });

  it('leaves every run counted that was under way at a crash, however it ends', async () => {
    const { counts, runs } = setup();
    runs.first(run(1));
    await runs.count(run(2));

    await runs.serverStops(false);
    await runs.end(run(1), false);
    await runs.end(run(2), false);

    expect([...counts]).toEqual([[2, 1]]);
  });

  it.each([['that', true], ['a crash', false]])('counts none that begins after %s', async (_what, asked) => {
    const { counts, runs } = setup();
    await runs.serverStops(asked);

    expect(await runs.count(run(1))).toEqual(ok(1));
    runs.first(run(2));

    expect([...counts]).toEqual([[1, 0], [2, -1]]);
  });

  it('gives back one that is being counted at that moment, once', async () => {
    let counted = (): void => undefined;
    const given = vi.fn(async () => ok(undefined));
    const { runs } = setup({ countRun: () => new Promise((resolve) => { counted = () => { resolve(ok(1)); }; }), giveBackRuns: given });

    const counting = runs.count(run(1));
    await runs.serverStops(true);
    counted();
    await counting;

    expect(given).toHaveBeenCalledExactlyOnceWith([run(1)]);
  });

  it('gives nothing back for one that the store did not count', async () => {
    const giveBackRuns = vi.fn(async () => ok(undefined));
    const { runs } = setup({ countRun: async () => fail('db down'), giveBackRuns });

    expect((await runs.count(run(1))).ok).toBe(false);
    await runs.end(run(1), false);
    await runs.serverStops(true);

    expect(giveBackRuns).not.toHaveBeenCalled();
  });

  it('reports what it could not give back', async () => {
    const { runs, onNotGivenBack } = setup({ giveBackRuns: async () => fail('db down') });
    await runs.count(run(1));

    await runs.end(run(1), false);

    expect(onNotGivenBack).toHaveBeenCalledExactlyOnceWith([run(1)], expect.objectContaining({ message: 'db down' }));
  });
});
