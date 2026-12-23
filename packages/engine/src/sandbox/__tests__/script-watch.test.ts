import { afterEach, describe, expect, it } from 'vitest';
import { VmSandboxExecutor } from '../sandbox-executor.js';
import { createSandboxContext } from '../sandbox-context.js';
import { readScriptWatch, scriptWatchBuffer, StuckDetector, watchScript, type ScriptWatch } from '../script-watch.js';

const now = (): ScriptWatch => readScriptWatch(scriptWatchBuffer());

describe('watchScript', () => {
  it('shows the limit while the script runs, and nothing afterwards', () => {
    const during = watchScript(500, now);
    expect(during).toMatchObject({ limitMs: 500 });
    expect(now()).toMatchObject({ limitMs: 0 });
  });

  it('shows nothing after a script that throws', () => {
    expect(() => watchScript(500, () => { throw new Error('boom'); })).toThrow('boom');
    expect(now()).toMatchObject({ limitMs: 0 });
  });

  it('counts each script as a sign of life', () => {
    const before = now().sequence;
    watchScript(500, now);
    expect(now().sequence).not.toBe(before);
  });
});

describe('VmSandboxExecutor under watch', () => {
  let seen: ScriptWatch[] = [];
  afterEach(() => { seen = []; });

  async function run(code: string, async: boolean): Promise<void> {
    const executor = new VmSandboxExecutor(async ? { getResource: async () => 'r' } : undefined);
    const context = { ...createSandboxContext({}, ''), extras: { destinationSet: { removeAll: (): void => { seen.push(now()); } } } };
    const result = await executor.execute({ code }, context, { timeout: 30_000 });
    expect(result.ok).toBe(true);
  }

  it('watches a synchronous script under its own limit', async () => {
    await run('destinationSet.removeAll();', false);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.limitMs).toBeGreaterThan(0);
    expect(seen[0]?.limitMs).toBeLessThanOrEqual(30_000);
    expect(now().limitMs).toBe(0);
  });

  it('watches the part of a script that follows an await', async () => {
    await run('await getResource("x"); destinationSet.removeAll();', true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.limitMs).toBeGreaterThan(0);
    expect(now().limitMs).toBe(0);
  });

  it('watches reading the result', async () => {
    await run('return { toJSON() { destinationSet.removeAll(); return 1; } };', false);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.map((s) => s.limitMs)).not.toContain(0);
  });

  it('does not watch while the script waits for a bridge', async () => {
    let whileWaiting: ScriptWatch | undefined;
    const executor = new VmSandboxExecutor({ getResource: async () => { await new Promise((r) => { setImmediate(r); }); whileWaiting = now(); return 'r'; } });
    const result = await executor.execute({ code: 'return await getResource("x");' }, createSandboxContext({}, ''), { timeout: 30_000 });
    expect(result.ok).toBe(true);
    expect(whileWaiting).toMatchObject({ limitMs: 0 });
  });
});

describe('StuckDetector', () => {
  const running = (sequence: number, limitMs = 1_000): ScriptWatch => ({ sequence, limitMs });
  const detector = (): StuckDetector => new StuckDetector({ graceMs: 5_000, tickMs: 1_000 });

  /** Ticks the same reading every `elapsed` ms; the number of the first tick that says stuck, or null. */
  function firstStuck(d: StuckDetector, reading: ScriptWatch, ticks: number, elapsed = 1_000): number | null {
    for (let i = 1; i <= ticks; i += 1) if (d.tick(reading, elapsed)) return i;
    return null;
  }

  it('says stuck only past the limit and the grace together', () => {
    // The first reading starts the count at 0; 6 s more is not past 1 s + 5 s, 7 s is.
    expect(firstStuck(detector(), running(1), 20)).toBe(8);
  });

  it('gives a script with a longer limit longer', () => {
    expect(firstStuck(detector(), running(1, 300_000), 305)).toBeNull();
    expect(firstStuck(detector(), running(1, 300_000), 310)).toBe(307);
  });

  it('never says stuck when no script runs', () => {
    expect(firstStuck(detector(), { sequence: 1, limitMs: 0 }, 1_000)).toBeNull();
  });

  it('starts again at every sign of life, so a busy server is never taken for a stuck one', () => {
    const d = detector();
    for (let i = 1; i <= 100; i += 1) expect(firstStuck(d, running(i), 7)).toBeNull();
  });

  it('does not count time nobody ran: a suspended machine wakes to at most two ticks', () => {
    const d = detector();
    d.tick(running(1), 1_000);
    expect(d.tick(running(1), 8 * 3_600_000)).toBe(false);
    // 2 s counted for the sleep, so five more ticks reach 7 s.
    expect(firstStuck(d, running(1), 20)).toBe(5);
  });

  it('counts a tick that came late on a loaded machine up to twice its interval', () => {
    const d = detector();
    d.tick(running(1), 1_000);
    expect(firstStuck(d, running(1), 20, 1_500)).toBe(5);
  });
});
