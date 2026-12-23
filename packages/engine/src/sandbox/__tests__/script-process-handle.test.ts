// How the server takes the end of a script process, with the process faked: the tests of
// process-sandbox-executor end real ones.

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSandboxContext } from '../sandbox-context.js';
import { isScriptEnded } from '../script-process-handle.js';
import { guardWords, type FromScriptProcess, type ToScriptProcess } from '../script-process-protocol.js';

class FakeChild extends EventEmitter {
  readonly sent: ToScriptProcess[] = [];
  readonly stderr = Object.assign(new EventEmitter(), { setEncoding(): unknown { return this; }, ref: vi.fn(), unref: vi.fn() });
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

const { children, refused } = vi.hoisted(() => ({ children: [] as unknown[], refused: { starts: 0 } }));
vi.mock('node:child_process', () => ({
  fork: () => {
    if (refused.starts > 0) {
      refused.starts -= 1;
      throw new Error('spawn ENOMEM');
    }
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

const done = (id: number, grownMb = 0, leftOut = 0): FromScriptProcess => ({
  type: 'done', id, outcome: { ok: false, error: 'over', refused: false }, leftOut, destinations: null, grownMb,
});

const flush = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0); };

beforeEach(() => {
  vi.useFakeTimers();
  children.length = 0;
  refused.starts = 0;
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

  it('fails them too when the system refuses it at once, and keeps no place for them', async () => {
    refused.starts = 1;
    const { run, executor } = start(1);
    expect(await run()).toEqual({ text: 'No process could be started for the script: spawn ENOMEM', ended: false });
    const next = run();
    await vi.advanceTimersByTimeAsync(1_000);
    started()[0]?.says({ type: 'ready' });
    await flush();
    expect(executor.placed()).toHaveLength(1);
    expect(started()[0]?.sent.map((m) => m.type)).toEqual(['run']);
    started()[0]?.says(done(1));
    expect((await next).text).toBe('over');
  });

  it('does not end the server when that happens as another ends', async () => {
    const { run } = start(1);
    const first = run();
    const second = run();
    started()[0]?.says({ type: 'ready' });
    await flush();
    refused.starts = 1;
    started()[0]?.ends('', 1);
    expect((await first).ended).toBe(true);
    expect(await second).toEqual({ text: 'No process could be started for the script: spawn ENOMEM', ended: false });
  });

  it('is not started again at once when it ran out of memory', async () => {
    const { run } = start();
    const running = run();
    started()[0]?.ends('FATAL ERROR: Zone Allocation failed - process out of memory, JavaScript heap out of memory\n', null, 'SIGABRT');
    expect(await running).toEqual({ text: 'No process could be started for the script: SIGABRT', ended: false });
    expect(started()).toHaveLength(1);
    void run();
    expect(started()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(started()).toHaveLength(2);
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

  it.each([
    ['takes the next script that waits while it kept no more than one may use', 256, 1, ['run', 'run']],
    ['is replaced before the next script that waits when it kept more', 257, 2, ['run']],
  ])('%s', async (_, grownMb, processes, sent) => {
    const { run } = start(1);
    void run('a');
    void run('b');
    started()[0]?.says({ type: 'ready' });
    await flush();
    started()[0]?.says(done(1, grownMb));
    await flush();
    expect(started()[0]?.sent.map((m) => m.type)).toEqual(sent);
    expect(started()).toHaveLength(processes);
  });

  it('that is replaced costs the scripts that wait nothing when the next one starts only at the second try', async () => {
    const { run } = start(1);
    void run('a');
    const waiting = run('b');
    started()[0]?.says({ type: 'ready' });
    await flush();
    refused.starts = 1;
    started()[0]?.says(done(1, 257));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(started()).toHaveLength(2);
    started()[1]?.says({ type: 'ready' });
    await flush();
    started()[1]?.says(done(2));
    expect(await waiting).toEqual({ text: 'over', ended: false });
  });

  it('that is replaced fails the scripts that wait when the second try fails too', async () => {
    const { run } = start(1);
    void run('a');
    const waiting = run('b');
    started()[0]?.says({ type: 'ready' });
    await flush();
    refused.starts = 2;
    started()[0]?.says(done(1, 257));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await waiting).toEqual({ text: 'No process could be started for the script: spawn ENOMEM', ended: false });
  });
});

describe('a run that cannot go on in the server', () => {
  const context = createSandboxContext('', '');
  const broken = (): never => { throw new Error('the sink broke'); };

  it.each([
    ['a line', { line: broken, leftOut: () => undefined }, { type: 'log', id: 1, line: { level: 'info', text: 'x', at: '' } } as unknown as FromScriptProcess],
    ['how many were left out', { line: () => undefined, leftOut: broken }, done(1, 0, 3)],
  ])('fails, and only that run, when its log cannot take %s', async (_, sink, message) => {
    const { executor } = start(1);
    const running = executor.execute({ code: '' }, context, { timeout: 1_000, log: sink });
    started()[0]?.says({ type: 'ready' });
    await flush();
    started()[0]?.says(message);
    expect((await running).error?.message).toBe('the sink broke');
    expect(executor.placed()).toEqual([]);
  });

  it('fails when its process has ended before it began', async () => {
    const { executor } = start(1);
    const running = executor.execute({ code: '' }, context, {
      timeout: 1_000,
      atStart: () => {
        void Promise.resolve().then(() => undefined).then(() => { executor.dispose(); });
        return Promise.resolve({});
      },
    });
    started()[0]?.says({ type: 'ready' });
    const result = await running;
    expect(result.error?.message).toMatch(/^The (?:process of the script ended before the script began|server stops, so the script did not run)$/);
  });
});

describe('a script that is halted', () => {
  it('does not begin when that happens as it gets a second process', async () => {
    const { executor } = start(1);
    const halt = new AbortController();
    const running = executor.execute({ code: '' }, createSandboxContext('', ''), {
      timeout: 1_000, channelId: 'a', signal: halt.signal,
      atStart: () => { started()[0]?.ends('', 1); return Promise.resolve({}); },
    });
    started()[0]?.says({ type: 'ready' });
    await flush();
    started()[1]?.says({ type: 'ready' });
    halt.abort();
    expect((await running).error?.message).toBe('Execution aborted before start');
    expect(started()[1]?.sent).toEqual([]);
    expect(executor.placed()).toEqual([]);
  });

  it('is ended when it computes and the last other script of its process leaves', async () => {
    const executor = new ProcessSandboxExecutor({ getResource: async () => 'r' }, { logger: { warn: log, error: log }, limits: { memoryLimitMb: 256, processes: 1, perChannel: 1 } });
    const halt = new AbortController();
    let begin = (): void => undefined;
    const atStart = (): Promise<object> => new Promise((resolve) => { begin = () => { resolve({}); }; });
    const options = { timeout: 1_000, channelId: 'a', signal: halt.signal };
    const computing = executor.execute({ code: '' }, createSandboxContext('', ''), options);
    const [child] = started();
    child?.says({ type: 'ready' });
    await flush();
    child?.says({ type: 'waiting', id: 1, answered: 0 });
    const beginning = executor.execute({ code: '' }, createSandboxContext('', ''), { ...options, atStart });
    await flush();
    child?.says({ type: 'call', id: 1, call: 1, op: 'getResource', args: ['x'] });
    await flush();
    halt.abort();
    expect(child?.kill).not.toHaveBeenCalled();
    begin();
    await Promise.all([computing, beginning]);
    expect(child?.kill).toHaveBeenCalledWith('SIGKILL');
    expect(executor.placed()).toEqual([]);
  });

  it('has no more of its calls made', async () => {
    const getResource = vi.fn(async () => 'r');
    const executor = new ProcessSandboxExecutor({ getResource }, { logger: { warn: log, error: log }, limits: { memoryLimitMb: 256, processes: 1, perChannel: 1 } });
    const halt = new AbortController();
    const running = executor.execute({ code: '' }, createSandboxContext('', ''), { timeout: 1_000, signal: halt.signal });
    const [child] = started();
    child?.says({ type: 'ready' });
    await flush();
    child?.says({ type: 'waiting', id: 1, answered: 0 });
    halt.abort();
    await running;
    expect(child?.sent.map((m) => m.type)).toEqual(['run', 'abort']);
    child?.says({ type: 'call', id: 1, call: 1, op: 'getResource', args: ['x'] });
    await flush();
    expect(getResource).not.toHaveBeenCalled();
  });
});

describe('many scripts that wait for a process', () => {
  it('cost the server little, however many they are', async () => {
    const { run, executor } = start(1);
    const all = Array.from({ length: 1_000 }, () => run());
    const [child] = started();
    const before = process.cpuUsage();
    child?.says({ type: 'ready' });
    for (let id = 1; id <= all.length; id += 1) {
      await flush();
      child?.says(done(id));
    }
    await Promise.all(all);
    expect(process.cpuUsage(before).user / 1_000).toBeLessThan(5_000);
    expect(executor.placed()).toEqual([]);
  });

  it('get their places in the order they came, whatever their channel is, while none of them computes', async () => {
    const { run } = start(1);
    const order: string[] = [];
    const all = ['a', 'a', 'b', 'a'].map(async (channel, i) => { await run(channel); order.push(`${channel}${String(i)}`); });
    started()[0]?.says({ type: 'ready' });
    for (let id = 1; id <= all.length; id += 1) {
      await flush();
      started()[0]?.says(done(id));
    }
    await Promise.all(all);
    expect(order).toEqual(['a0', 'a1', 'b2', 'a3']);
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
