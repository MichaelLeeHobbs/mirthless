import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DestinationSet } from '../../pipeline/destination-set.js';
import type { BridgeDependencies } from '../bridge-functions.js';
import { ProcessSandboxExecutor } from '../process-sandbox-executor.js';
import { createSandboxContext } from '../sandbox-context.js';
import type { ExecutionOptions, ExecutionResult } from '../sandbox-executor.js';
import { MessageText } from '../script-input.js';
import { isScriptEnded, processEnvironment } from '../script-process-handle.js';
import type { PoolLimits } from '../script-pool.js';
import { isRunning } from './support/is-running.js';

const LIMITS: PoolLimits = { memoryLimitMb: 256, processes: 3, perChannel: 1 };
const LOOP = 'for (;;) {}';
const FILLS_MEMORY = 'const kept = []; for (;;) kept.push(new Array(100000).fill(kept.length));';
const FILLS_BUFFERS = 'const kept = []; for (;;) kept.push(new Uint8Array(1 << 22).fill(1));';

interface Logged { readonly fields: Readonly<Record<string, unknown>>; readonly message: string }

const made: ProcessSandboxExecutor[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const executor of made.splice(0)) executor.dispose();
});

function pool(deps?: BridgeDependencies, limits: Partial<PoolLimits> = {}): { readonly executor: ProcessSandboxExecutor; readonly logged: Logged[] } {
  const logged: Logged[] = [];
  const log = (fields: Readonly<Record<string, unknown>>, message: string): void => { logged.push({ fields, message }); };
  const executor = new ProcessSandboxExecutor(deps, { logger: { warn: log, error: log }, limits: { ...LIMITS, ...limits } });
  made.push(executor);
  return { executor, logged };
}

interface Ran { readonly value?: ExecutionResult; readonly error?: string; readonly ended: boolean }

async function run(executor: ProcessSandboxExecutor, code: string, options: Partial<ExecutionOptions> = {}, extras?: Readonly<Record<string, unknown>>): Promise<Ran> {
  const context = createSandboxContext('hello', 'hello');
  const result = await executor.execute({ code }, extras ? { ...context, extras } : context, { timeout: 20_000, channelId: 'a', ...options });
  return result.ok ? { value: result.value, ended: false } : { error: result.error.message, ended: isScriptEnded(result.error) };
}

const until = async (condition: () => boolean): Promise<void> => { await expect.poll(condition).toBe(true); };

function gate(): { readonly passed: Promise<void>; readonly open: () => void } {
  let open = (): void => undefined;
  const passed = new Promise<void>((resolve) => { open = resolve; });
  return { passed, open };
}

describe('a script that loops', () => {
  it('ends at its time limit, while the server runs on and so does the script of another channel', async () => {
    const { executor } = pool();
    await run(executor, 'return 1;', { channelId: 'b' });
    const looping = run(executor, LOOP, { timeout: 5_000 });
    await until(() => executor.placed().some((r) => r.channel === 'a'));
    const other = await run(executor, 'return msg;', { channelId: 'b' });
    expect(other.value?.returnValue).toBe('hello');
    expect(executor.placed().map((r) => r.channel)).toEqual(['a']);
    expect((await looping).error).toBe('Script execution timed out after 5000ms');
  });

  it('leaves the other channels their processes, however many scripts of its channel loop', async () => {
    const { executor } = pool();
    const looping = Array.from({ length: 6 }, () => run(executor, LOOP, { timeout: 2_000 }));
    const other = await run(executor, 'return msg;', { channelId: 'b' });
    expect(other.value?.returnValue).toBe('hello');
    expect(executor.placed().filter((r) => r.channel === 'a')).toHaveLength(1);
    executor.dispose();
    expect((await Promise.all(looping)).every((r) => r.error !== undefined)).toBe(true);
  });
});

describe('a script that uses up the memory', () => {
  it.each([['objects', FILLS_MEMORY], ['bytes outside the heap', FILLS_BUFFERS]])('of %s fails alone, and says so', async (_, code) => {
    const { executor, logged } = pool();
    const other = run(executor, 'const end = Date.now() + 2000; while (Date.now() < end) {} return msg;', { channelId: 'b' });
    const failed = await run(executor, code);
    expect(failed).toMatchObject({ error: 'The script used more than 256 MB of memory and was ended', ended: true });
    expect((await other).value?.returnValue).toBe('hello');
    expect((await run(executor, 'return 2;')).value?.returnValue).toBe(2);
    expect(logged.map(({ fields }) => fields['reason'])).toEqual(['memory']);
  });

  it('has not lost what it logged before', async () => {
    const lines: string[] = [];
    const { executor } = pool();
    const failed = await run(executor, `logger.info('before'); ${FILLS_MEMORY}`, { log: { line: ({ text }) => { lines.push(text); }, leftOut: () => undefined } });
    expect(failed.ended).toBe(true);
    expect(lines).toEqual(['before']);
  });

  it('takes the scripts that share its process with it, and tells them why', async () => {
    const reached = gate();
    const { executor } = pool({ getResource: async () => { reached.open(); return new Promise<string>(() => undefined); } }, { processes: 1 });
    const waiting = run(executor, "return await getResource('x');", { channelId: 'b' });
    await reached.passed;
    const failed = run(executor, FILLS_MEMORY);
    expect(await waiting).toMatchObject({ error: 'The process of the script was ended, because a script in it used more than 256 MB of memory', ended: true });
    expect((await failed).error).toBe('The script used more than 256 MB of memory and was ended');
  });
});

describe('a halt', () => {
  it('ends a script that computes, at once', async () => {
    const { executor } = pool();
    await run(executor, 'return 1;');
    const halt = new AbortController();
    const looping = run(executor, LOOP, { signal: halt.signal });
    await until(() => executor.placed().length === 1);
    halt.abort();
    expect((await looping).error).toBeDefined();
    expect(executor.placed()).toEqual([]);
  });

  it('leaves the other scripts of the process alone', async () => {
    const answers = gate();
    const both = gate();
    let calls = 0;
    const { executor } = pool({
      getResource: async (name) => {
        calls += 1;
        if (calls === 2) both.open();
        await answers.passed;
        return name;
      },
    }, { processes: 1 });
    const halt = new AbortController();
    const kept = run(executor, "return await getResource('kept');", { channelId: 'b' });
    const halted = run(executor, "return await getResource('halted');", { signal: halt.signal });
    await both.passed;
    halt.abort();
    expect((await halted).error).toBeDefined();
    answers.open();
    expect((await kept).value?.returnValue).toBe('kept');
  });

  it('keeps a script that waits for a process from starting, and lets one that has begun end', async () => {
    const { executor } = pool({}, { processes: 1 });
    const halt = new AbortController();
    const begun = run(executor, 'const end = Date.now() + 500; while (Date.now() < end) {} return 1;', { waitSignal: halt.signal });
    await until(() => executor.placed().length === 1);
    const waiting = run(executor, 'return 2;', { waitSignal: halt.signal });
    halt.abort();
    expect(await waiting).toMatchObject({ error: 'The channel was halted before the script ran', ended: false });
    expect((await begun).value?.returnValue).toBe(1);
  });
});

describe('the calls of a script', () => {
  it('are made in the context of the message that its run is for', async () => {
    const message = new AsyncLocalStorage<string>();
    const { executor } = pool({ getResource: async () => message.getStore() ?? 'none' }, { processes: 1 });
    const ask = (name: string): Promise<Ran> => message.run(name, () => run(executor, "return await getResource('x') + await getResource('y');"));
    const [first, second] = await Promise.all([ask('1'), ask('2')]);
    expect([first?.value?.returnValue, second?.value?.returnValue]).toEqual(['11', '22']);
  });

  it('leave the process to the script they wait for, also when there is one process', async () => {
    const { executor } = pool({
      routeMessage: async (_, data) => {
        const inner = await run(executor, `return ${data} * 2;`, { channelId: 'b' });
        return { ok: true, value: inner.value?.returnValue } as never;
      },
    }, { processes: 1 });
    expect((await run(executor, "return (await routeMessage('b', '21')).value;")).value?.returnValue).toBe(42);
  });

  it('that are too many or too large at once are refused to the script', async () => {
    const { executor } = pool({ getResource: async () => new Promise<string>(() => undefined) });
    const many = "for (let i = 0; i < 10000; i += 1) getResource('x'); try { await getResource('x'); } catch (e) { return e.message; }";
    expect((await run(executor, many)).value?.returnValue).toBe('A script may wait for 10000 calls at once');
  });

  it('tell the caller of the first of them', async () => {
    const { executor } = pool({ getResource: async () => 'r' });
    const seen: string[] = [];
    await run(executor, "return await getResource('x');", { onIo: () => { seen.push('io'); } });
    expect(seen).toEqual(['io']);
  });
});

describe('what a script is given and leaves', () => {
  it('is as it is in the server: the message, the destinations and the log', async () => {
    const { executor } = pool();
    const set = new DestinationSet([{ name: 'one', metaDataId: 1 }, { name: 'two', metaDataId: 2 }]);
    const lines: string[] = [];
    const log = { line: ({ text }: { readonly text: string }): void => { lines.push(text); }, leftOut: () => undefined };
    const context = { ...createSandboxContext(new MessageText('MSH|^~\\&|A\rPID|1', 'HL7V2'), 'MSH|^~\\&|A\rPID|1'), extras: { destinationSet: set } };
    const code = "msg.set('PID.1', '\u{1F600}\\ud800'); destinationSet.remove('one'); logger.info('done'); $c('n', 1); return msg;";
    const result = await executor.execute({ code }, context, { timeout: 20_000, log });
    if (!result.ok) throw result.error;
    expect(String(result.value.returnValue)).toBe('MSH|^~\\&|A\rPID|\u{1F600}\ud800');
    expect(result.value.mapUpdates.channelMap).toEqual({ n: 1 });
    expect([...set.getActiveMetaDataIds()]).toEqual([2]);
    expect(lines).toEqual(['done']);
  });

  it.each([
    ['text', "return 'x'.repeat(130 * 1024 * 1024);"],
    ['a parsed message', "const m = parseHL7('MSH|^~\\\\&|A\\rPID|1'); m.setText('PID.1', 'x'.repeat(130 * 1024 * 1024)); return m;"],
  ])('is refused when it is more than the server should read: %s', async (_, code) => {
    const { executor } = pool({}, { memoryLimitMb: 4_096 });
    const result = await run(executor, code, { timeout: 60_000 });
    expect(result.error).toMatch(/^The script leaves \d+ characters in its message, what it returns and its maps; it may leave 134217728$/);
  });
});

describe('a process', () => {
  it('is gone when the server stops, one whose script loops and one whose script waits too', async () => {
    const children: ChildProcess[] = [];
    const onChild = (message: unknown): void => { children.push((message as { readonly process: ChildProcess }).process); };
    subscribe('child_process', onChild);
    try {
      const { executor } = pool({ getResource: async () => new Promise<string>(() => undefined) });
      await run(executor, 'return 1;', { channelId: 'idle' });
      const looping = run(executor, LOOP);
      const waiting = run(executor, "return await getResource('x');", { channelId: 'b' });
      await until(() => executor.placed().length === 2 && executor.placed().some((r) => r.waiting));
      await run(executor, 'return 1;', { channelId: 'c' });
      const pids = children.map((child) => child.pid);
      expect(pids.map(isRunning)).toEqual([true, true, true]);
      executor.dispose();
      expect((await Promise.all([looping, waiting])).map((r) => r.error)).toEqual(Array(2).fill('The script was ended: the server stops'));
      await until(() => !pids.some(isRunning));
    } finally {
      unsubscribe('child_process', onChild);
    }
  });

  it('has the time zone of the server', async () => {
    vi.stubEnv('TZ', 'Asia/Tokyo');
    const { executor } = pool();
    expect((await run(executor, 'return new Date(0).getHours();')).value?.returnValue).toBe(9);
  });

  it('has nothing else of the environment of the server but the language', () => {
    vi.stubEnv('TZ', 'Asia/Tokyo');
    vi.stubEnv('LC_ALL', 'de_DE.UTF-8');
    vi.stubEnv('LANG', undefined);
    vi.stubEnv('DATABASE_URL', 'postgres://user:pass@db/x');
    const windows = process.platform === 'win32' ? ['SystemRoot'] : [];
    const names = Object.keys(processEnvironment({})).filter((name) => !(name.startsWith('LC_') && name !== 'LC_ALL'));
    expect(names.map((name) => name.toLowerCase()).sort()).toEqual(['LC_ALL', 'TZ', ...windows].map((name) => name.toLowerCase()).sort());
  });

  it('reports a promise that nothing handled, and runs on', async () => {
    const { executor, logged } = pool({ getResource: async () => 'r' });
    expect((await run(executor, "Promise.reject(new Error('stray')); return await getResource('x');")).value?.returnValue).toBe('r');
    await until(() => logged.length === 1);
    expect(logged[0]?.fields).toEqual({ errMsg: 'stray' });
  });
});
