import { describe, expect, it } from 'vitest';
import { inTestTurn, MAX_WAITING_TESTS } from '../test-turn.js';

/** Work that ends when told to. */
function held(): { readonly run: () => Promise<void>; readonly end: () => void } {
  let end = (): void => undefined;
  const ended = new Promise<void>((resolve) => { end = resolve; });
  return { run: () => ended, end: () => { end(); } };
}

describe('Test runs', () => {
  it('take turns in the order they asked, also after one that failed', async () => {
    const first = held();
    const order: number[] = [];
    const runs = [
      inTestTurn(undefined, async () => { await first.run(); order.push(1); throw new Error('failed'); }).catch(() => undefined),
      inTestTurn(undefined, async () => { order.push(2); }),
      inTestTurn(undefined, async () => { order.push(3); }),
    ];
    first.end();
    await Promise.all(runs);

    expect(order).toEqual([1, 2, 3]);
  });

  it('are refused while too many wait, and after waiting too long', async () => {
    const first = held();
    const running = inTestTurn(undefined, first.run);
    // Until it runs, it waits too.
    await new Promise((resolve) => { setImmediate(resolve); });
    const waiting = Array.from({ length: MAX_WAITING_TESTS }, () => inTestTurn(undefined, async () => undefined, 200).catch((error: unknown) => error));

    await expect(inTestTurn(undefined, async () => undefined)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await Promise.all(waiting)).toEqual(waiting.map(() => expect.objectContaining({ code: 'CONFLICT' })));
    first.end();
    await running;
    expect(await inTestTurn(undefined, async () => 'ran')).toBe('ran');
  });

  it('do not run for a caller that left while it waited', async () => {
    const first = held();
    const caller = new AbortController();
    let ran = false;
    const running = inTestTurn(undefined, first.run);
    const left = inTestTurn(caller.signal, async () => { ran = true; });
    caller.abort();

    await expect(left).rejects.toMatchObject({ code: 'CONFLICT' });
    first.end();
    await running;
    expect(ran).toBe(false);
  });
});
