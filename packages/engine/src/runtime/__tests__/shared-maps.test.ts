import { describe, it, expect, vi } from 'vitest';
import { tryCatch, type Result } from '@galvanigraph/core-util';
import { UNIT_WAIT } from '../../../../test-limits.js';
import { createSandboxContext } from '../../sandbox/sandbox-context.js';
import { DEFAULT_EXECUTION_OPTIONS, VmSandboxExecutor, type ExecutionResult, type SandboxExecutor } from '../../sandbox/sandbox-executor.js';
import { GlobalChannelMap } from '../global-channel-map.js';
import { GlobalMapProxy } from '../global-map-proxy.js';
import { GLOBAL_MAP_TURN_MS, runWithSharedMaps, type SharedMaps } from '../shared-maps.js';

const COUNT_IN_CHANNEL = "$gc('n', ($gc('n') || 0) + 1); return $gc('n');";
const COUNT_IN_ALL = "globalMap.n = (globalMap.n || 0) + 1; return globalMap.n;";

function globalMap(): GlobalMapProxy {
  return new GlobalMapProxy({ save: async () => undefined, remove: async () => undefined, onFlushError: () => undefined });
}

function run(code: string, maps: SharedMaps, sandbox: SandboxExecutor = new VmSandboxExecutor(), signal?: AbortSignal): Promise<Result<ExecutionResult>> {
  return runWithSharedMaps(sandbox, { code }, createSandboxContext('', ''), { ...DEFAULT_EXECUTION_OPTIONS, signal }, maps);
}

async function returned(ran: Promise<Result<ExecutionResult>>): Promise<unknown> {
  const result = await ran;
  if (!result.ok) throw result.error;
  return result.value.returnValue;
}

/** Runs a script only when told to, as a process that is still at work on it. */
function heldSandbox(): { readonly sandbox: SandboxExecutor; readonly started: string[]; readonly end: (code: string) => void; readonly io: (code: string) => void } {
  const inner = new VmSandboxExecutor();
  const started: string[] = [];
  const ends = new Map<string, () => void>();
  const ios = new Map<string, () => void>();
  return {
    started,
    end: (code) => { ends.get(code)?.(); },
    io: (code) => { ios.get(code)?.(); },
    sandbox: {
      execute: async (script, context, { atStart, ...options }) => {
        const current = await tryCatch(async () => atStart?.());
        if (!current.ok) return current;
        started.push(script.code);
        if (options.onIo) ios.set(script.code, options.onIo);
        await new Promise<void>((resolve) => { ends.set(script.code, resolve); });
        return inner.execute(script, { ...context, ...current.value }, options);
      },
      dispose: () => undefined,
    },
  };
}

describe('SHR-MAP-06: scripts that run beside each other and share a map', () => {
  it('counts every run in the global channel map', async () => {
    const globalChannelMap = new GlobalChannelMap();
    const seen = await Promise.all(Array.from({ length: 20 }, () => returned(run(COUNT_IN_CHANNEL, { globalChannelMap }))));
    expect(globalChannelMap.get('n')).toBe(20);
    expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('counts every run of every channel in the global map', async () => {
    const shared = globalMap();
    await Promise.all(Array.from({ length: 20 }, () => returned(run(COUNT_IN_ALL, { globalChannelMap: new GlobalChannelMap(), globalMap: shared }))));
    expect(shared.toRecord()).toEqual({ n: 20 });
  });

  it.each(['$gc', 'globalChannelMap', '$g', 'globalMap'])('takes turns by the name %s', async (name) => {
    const maps = { globalChannelMap: new GlobalChannelMap(), globalMap: globalMap() };
    const count = name.startsWith('$') ? `${name}('n', (${name}('n') || 0) + 1);` : `${name}.n = (${name}.n || 0) + 1;`;
    await Promise.all(Array.from({ length: 5 }, () => returned(run(count, maps))));
    expect({ ...maps.globalChannelMap.toRecord(), ...maps.globalMap.toRecord() }).toEqual({ n: 5 });
  });

  it('does not wait for the global map with a script that names only the global channel map', async () => {
    const shared = globalMap();
    const endTurn = await shared.turns.take({});
    expect(await returned(run(COUNT_IN_CHANNEL, { globalChannelMap: new GlobalChannelMap(), globalMap: shared }))).toBe(1);
    endTurn();
  });

  it('goes on after a script that failed', async () => {
    const globalChannelMap = new GlobalChannelMap();
    const failed = run("$gc('n', 7); throw new Error('no');", { globalChannelMap });
    const next = returned(run(COUNT_IN_CHANNEL, { globalChannelMap }));
    expect((await failed).ok).toBe(false);
    expect(await next).toBe(1);
  });

  it('does not wait with a script that uses neither map', async () => {
    const globalChannelMap = new GlobalChannelMap();
    const held = heldSandbox();
    const counting = run(COUNT_IN_CHANNEL, { globalChannelMap }, held.sandbox);
    const other = run('return 1;', { globalChannelMap }, held.sandbox);
    await vi.waitFor(() => { expect(new Set(held.started)).toEqual(new Set([COUNT_IN_CHANNEL, 'return 1;'])); }, UNIT_WAIT);
    held.end('return 1;');
    expect(await returned(other)).toBe(1);
    held.end(COUNT_IN_CHANNEL);
    await counting;
  });

  it('lets the next one begin when a script makes a call', async () => {
    const globalChannelMap = new GlobalChannelMap();
    const held = heldSandbox();
    const waiting = `${COUNT_IN_CHANNEL} // waits`;
    const first = run(waiting, { globalChannelMap }, held.sandbox);
    const second = run(COUNT_IN_CHANNEL, { globalChannelMap }, held.sandbox);
    await vi.waitFor(() => { expect(held.started).toEqual([waiting]); }, UNIT_WAIT);
    held.io(waiting);
    await vi.waitFor(() => { expect(held.started).toEqual([waiting, COUNT_IN_CHANNEL]); }, UNIT_WAIT);
    held.end(COUNT_IN_CHANNEL);
    await second;
    held.end(waiting);
    await first;
  });

  it('a call of a real script ends its turn', async () => {
    const globalChannelMap = new GlobalChannelMap();
    let answer = (_text: string): void => undefined;
    const sandbox = new VmSandboxExecutor({ getResource: () => new Promise((resolve) => { answer = resolve; }) });
    const first = returned(run("await getResource('r'); $gc('late', 1); return 'first';", { globalChannelMap }, sandbox));
    expect(await returned(run(COUNT_IN_CHANNEL, { globalChannelMap }, sandbox))).toBe(1);
    answer('text');
    expect(await first).toBe('first');
    expect(globalChannelMap.toRecord()).toEqual({ n: 1, late: 1 });
  });

  it('one script that computes on and on holds the other channels up for a second at most', async () => {
    vi.useFakeTimers();
    try {
      const shared = globalMap();
      const held = heldSandbox();
      const endless = `${COUNT_IN_ALL} // endless`;
      const bad = run(endless, { globalChannelMap: new GlobalChannelMap(), globalMap: shared }, held.sandbox);
      const good = run(COUNT_IN_ALL, { globalChannelMap: new GlobalChannelMap(), globalMap: shared }, held.sandbox);
      await vi.advanceTimersByTimeAsync(GLOBAL_MAP_TURN_MS - 1);
      expect(held.started).toEqual([endless]);
      await vi.advanceTimersByTimeAsync(1);
      expect(held.started).toEqual([endless, COUNT_IN_ALL]);
      held.end(COUNT_IN_ALL);
      held.end(endless);
      await Promise.all([bad, good]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a halt ends the wait of a script whose turn has not come', async () => {
    const globalChannelMap = new GlobalChannelMap();
    const held = heldSandbox();
    const halt = new AbortController();
    const first = run(COUNT_IN_CHANNEL, { globalChannelMap }, held.sandbox);
    await vi.waitFor(() => { expect(held.started).toHaveLength(1); }, UNIT_WAIT);
    const halted = run(COUNT_IN_CHANNEL, { globalChannelMap }, new VmSandboxExecutor(), halt.signal);
    halt.abort();
    expect((await halted).ok).toBe(false);
    held.end(COUNT_IN_CHANNEL);
    expect(await returned(first)).toBe(1);
    expect(await returned(run(COUNT_IN_CHANNEL, { globalChannelMap }))).toBe(2);
  });

  it('keeps the order of the others when one that waits is halted, and does not run that one', async () => {
    const globalChannelMap = new GlobalChannelMap();
    const held = heldSandbox();
    const halt = new AbortController();
    const [first, second, third] = ['first', 'second', 'third'].map((name) => `${COUNT_IN_CHANNEL} // ${name}`) as [string, string, string];
    const a = run(first, { globalChannelMap }, held.sandbox);
    const b = run(second, { globalChannelMap, halted: halt.signal }, held.sandbox);
    const c = run(third, { globalChannelMap }, held.sandbox);
    halt.abort();
    expect((await b).error?.message).toBe('The channel was halted before the script ran');
    expect(held.started).toEqual([first]);
    held.end(first);
    await a;
    await vi.waitFor(() => { expect(held.started).toEqual([first, third]); }, UNIT_WAIT);
    held.end(third);
    expect(await returned(c)).toBe(2);
  });
});
