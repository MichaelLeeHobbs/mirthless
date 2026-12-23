// How the server takes the end of a script process, with the process faked: the tests of
// process-sandbox-executor end real ones.

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSandboxContext } from '../sandbox-context.js';
import { isScriptEnded } from '../script-process-handle.js';
import { guardWords, type FromScriptProcess, type ToScriptProcess } from '../script-process-protocol.js';

class FakeChild extends EventEmitter {
  readonly sent: ToScriptProcess[] = [];
  readonly stderr = Object.assign(new EventEmitter(), { setEncoding(): unknown { return this; } });
  readonly channel = { ref: vi.fn(), unref: vi.fn() };
  readonly ref = vi.fn();
  readonly unref = vi.fn();
  readonly kill = vi.fn();

  send(message: ToScriptProcess): void { this.sent.push(message); }
  says(message: FromScriptProcess): void { this.emit('message', message); }
  ends(stderr: string, code: number | null, signal: string | null = null): void {
    this.stderr.emit('data', stderr);
    this.emit('close', code, signal);
  }
}

const { children } = vi.hoisted(() => ({ children: [] as unknown[] }));
vi.mock('node:child_process', () => ({
  fork: () => {
    const child = new FakeChild();
    children.push(child);
    return child;
  },
}));
const { ProcessSandboxExecutor } = await import('../process-sandbox-executor.js');

const logged: Array<Readonly<Record<string, unknown>>> = [];
const log = (fields: Readonly<Record<string, unknown>>): void => { logged.push(fields); };
const started = (): readonly FakeChild[] => children as FakeChild[];

function start(processes = 3): { readonly executor: InstanceType<typeof ProcessSandboxExecutor>; readonly run: (channelId?: string) => Promise<{ readonly text: string; readonly ended: boolean }> } {
  const executor = new ProcessSandboxExecutor({ getResource: async () => 'r' }, { logger: { warn: log, error: log }, limits: { memoryLimitMb: 256, processes, perChannel: processes } });
  return {
    executor,
    run: async (channelId = 'a') => {
      const result = await executor.execute({ code: '' }, createSandboxContext('', ''), { timeout: 1_000, channelId });
      return result.ok ? { text: 'ran', ended: false } : { text: result.error.message, ended: isScriptEnded(result.error) };
    },
  };
}

const flush = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0); };

beforeEach(() => {
  vi.useFakeTimers();
  children.length = 0;
  logged.length = 0;
});
afterEach(() => { vi.useRealTimers(); });

describe('a process that ends under its script', () => {
  it.each([
    ['its guard found it past the time limit', guardWords('time'), 'The script did not stop at its time limit and was ended'],
    ['its guard found it over the memory limit', guardWords('memory'), 'The script used more than 256 MB of memory and was ended'],
    ['V8 gave up first', 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n', 'The script used more than 256 MB of memory and was ended'],
    ['nobody knows why', 'Segmentation fault', 'The process of the script ended unexpectedly (exit code 139)'],
  ])('is an error that nothing runs again: %s', async (_, stderr, text) => {
    const { run } = start();
    const running = run();
    started()[0]?.says({ type: 'ready' });
    await flush();
    expect(started()[0]?.sent.map((m) => m.type)).toEqual(['run']);
    started()[0]?.ends(stderr, 139);
    expect(await running).toEqual({ text, ended: true });
    expect(logged[0]).toMatchObject({ detail: 'exit code 139', output: stderr.trim() });
  });
});

describe('a process that cannot start', () => {
  it('fails the scripts that wait for it when there is no other, and they may run again', async () => {
    const { run } = start();
    const running = run();
    started()[0]?.emit('error', new Error('spawn EAGAIN'));
    expect(await running).toEqual({ text: 'No process could be started for the script: spawn EAGAIN', ended: false });
  });

  it('is given up after 30 seconds', async () => {
    const { run } = start();
    const running = run();
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await running).text).toBe('No process could be started for the script: it was not ready after 30 s');
    expect(started()[0]?.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('leaves its script to the next that is ready, and is not started again at once', async () => {
    const { run } = start();
    void run('a');
    started()[0]?.says({ type: 'ready' });
    await flush();
    void run('b');
    expect(started()).toHaveLength(2);
    started()[1]?.emit('error', new Error('spawn EAGAIN'));
    await flush();
    expect(started()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(started()).toHaveLength(3);
    started()[2]?.says({ type: 'ready' });
    await flush();
    expect(started()[2]?.sent.map((m) => m.type)).toEqual(['run']);
  });
});

describe('an empty process', () => {
  const done = (id: number, grownMb: number): FromScriptProcess => ({
    type: 'done', id, outcome: { ok: false, error: 'over', refused: false }, leftOut: 0, destinations: null, grownMb,
  });

  it('ends after half a minute, but for the last one', async () => {
    const { run, executor } = start();
    const both = [run('a'), run('b')];
    for (const child of started()) child.says({ type: 'ready' });
    await flush();
    for (const child of started()) child.says(done(child.sent[0]?.id ?? 0, 0));
    await Promise.all(both);
    expect(executor.size).toBe(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(executor.size).toBe(1);
  });

  it('is replaced when it kept more than half of what one script may use', async () => {
    const { run, executor } = start();
    const running = run();
    started()[0]?.says({ type: 'ready' });
    await flush();
    started()[0]?.says(done(1, 129));
    expect(await running).toEqual({ text: 'over', ended: false });
    expect(executor.size).toBe(0);
  });
});

describe('a script that waits', () => {
  it('computes again from when it is answered, also when it said so before the answer came', async () => {
    const { run } = start(1);
    void run('a');
    const [child] = started();
    child?.says({ type: 'ready' });
    await flush();
    child?.says({ type: 'call', id: 1, call: 1, op: 'getResource', args: ['x'] });
    await flush();
    expect(child?.sent.map((m) => m.type)).toEqual(['run', 'answer']);
    child?.says({ type: 'waiting', id: 1, answered: 0 });
    void run('b');
    await flush();
    expect(child?.sent.map((m) => m.type)).toEqual(['run', 'answer']);
    child?.says({ type: 'waiting', id: 1, answered: 1 });
    await flush();
    expect(child?.sent.map((m) => m.type)).toEqual(['run', 'answer', 'run']);
  });
});
