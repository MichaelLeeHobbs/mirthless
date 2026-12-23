// The server's side of one script process.

import { fork, type ChildProcess } from 'node:child_process';
import type { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { DestinationSet } from '../pipeline/destination-set.js';
import type { CallAnswer, ScriptCalls } from './script-calls.js';
import type { ScriptInput, ScriptOutput } from './script-input.js';
import { RefusedCallError } from './bridge-functions.js';
import {
  guardReason, type FromScriptProcess, type RunOutcome, type ToScriptProcess,
} from './script-process-protocol.js';
import type { PooledProcess, PooledRun, PoolLimits } from './script-pool.js';
import type { ScriptLogSink } from './script-run-log.js';
import { workerEntry } from './worker-entry.js';

/** On a busy machine a start takes seconds. */
const START_LIMIT_MS = 30_000;
/** Above the guard's limit, so that the guard comes first: V8 takes seconds to give up. */
const HEAP_OVER_LIMIT = 1.5;
const STDERR_TAIL_CHARS = 2_048;
/** The time zone and the language of what a script writes. Nothing else of the server's environment. */
const PASSED_ON = /^(?:TZ|LANG|LC_\w+)$/;
/** Windows sockets and cryptography do not start without it. */
const WINDOWS_NEEDS = 'SystemRoot';

/** The process of a script ended under it. What the script had done by then is not known, so nothing runs it again by itself. */
export class ScriptEndedError extends Error {
  /** `tryCatch` keeps an error's own properties and not its class. */
  readonly isScriptEnded = true;
}

export function isScriptEnded(err: unknown): err is Error & { readonly isScriptEnded: true } {
  return err instanceof Error && 'isScriptEnded' in err && err.isScriptEnded === true;
}

export interface RunOptions {
  readonly timeout: number;
  readonly builds: 'msg' | 'tmp';
  readonly log: ScriptLogSink | undefined;
  readonly onIo: (() => void) | undefined;
  readonly signal: AbortSignal | undefined;
  readonly destinationSet: DestinationSet | undefined;
  readonly calls: ScriptCalls;
  /** Runs what the process says of the run where the run was asked for: the hops and the correlation id of its message are kept there. */
  readonly inItsContext: <T>(work: () => T) => T;
}

export interface ScriptProcessEvents {
  readonly onReady: () => void;
  /** A run waits, or is over. */
  readonly onChange: () => void;
  readonly onStray: (error: string) => void;
  readonly onEnd: (end: ProcessEnd) => void;
}

export interface ProcessEnd {
  readonly reason: 'memory' | 'time' | 'unexpected' | 'stopped' | 'start';
  readonly detail: string;
}

export type ProcessLimits = Pick<PoolLimits, 'memoryLimitMb' | 'crossingMb'>;

/** A place in a process, held from when it is given out until the script is over. */
export class PlacedRun implements PooledRun {
  waiting = false;
  aborted = false;
  answers = 0;
  begun: { readonly options: RunOptions; readonly settle: (outcome: RunOutcome | Error) => void } | null = null;

  constructor(readonly id: number, readonly channel: string) {}
}

export function processEnvironment(fromSource: Readonly<Record<string, string>>): Record<string, string> {
  const passed = Object.entries(process.env).filter(([name, value]) => value !== undefined && (PASSED_ON.test(name) || (process.platform === 'win32' && name.toLowerCase() === WINDOWS_NEEDS.toLowerCase())));
  return { ...Object.fromEntries(passed) as Record<string, string>, ...fromSource };
}

function startProcess({ memoryLimitMb, crossingMb }: ProcessLimits): ChildProcess {
  const entry = workerEntry(import.meta.url, 'script-process');
  return fork(fileURLToPath(entry.url), [String(memoryLimitMb), String(crossingMb)], {
    // Text goes over as it is, half a character too, and undefined stays undefined.
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: processEnvironment(entry.env),
    execArgv: [`--max-old-space-size=${String(Math.ceil(memoryLimitMb * HEAP_OVER_LIMIT))}`, '--max-semi-space-size=16', ...entry.execArgv],
  });
}

export class ScriptProcess implements PooledProcess {
  state: 'starting' | 'ready' | 'ended' = 'starting';
  /** Of its memory over what it had when it was ready, after the last run. */
  grownMb = 0;
  private readonly placed = new Map<number, PlacedRun>();
  private readonly child: ChildProcess;
  private readonly startTimer: NodeJS.Timeout;
  private stderr = '';
  private stopping: ProcessEnd | null = null;

  /** Throws when the system refuses the process at once. */
  constructor(private readonly limits: ProcessLimits, private readonly events: ScriptProcessEvents) {
    this.child = startProcess(limits);
    this.startTimer = setTimeout(() => { this.stop({ reason: 'start', detail: `it was not ready after ${String(START_LIMIT_MS / 1_000)} s` }); }, START_LIMIT_MS);
    this.child.on('message', (message) => { this.onMessage(message as FromScriptProcess); });
    this.child.on('error', (error) => { this.stop({ reason: this.state === 'starting' ? 'start' : 'unexpected', detail: error.message }); });
    // Not 'exit': what the process wrote last may still be on its way then.
    this.child.on('close', (code, signal) => { this.end(this.stopping ?? this.whyEnded(code, signal)); });
    this.child.stderr?.setEncoding('utf8').on('data', (text: string) => { this.stderr = (this.stderr + text).slice(-STDERR_TAIL_CHARS); });
  }

  get runs(): Iterable<PlacedRun> {
    return this.placed.values();
  }

  get isEmpty(): boolean {
    return this.placed.size === 0;
  }

  /** What it wrote before it ended, for the server log. */
  get lastWords(): string {
    return this.stderr.trim();
  }

  place(run: PlacedRun): void {
    this.placed.set(run.id, run);
    this.keepServerAlive(true);
  }

  leave(run: PlacedRun): void {
    if (!this.placed.delete(run.id)) return;
    if (this.isEmpty) this.keepServerAlive(false);
    this.events.onChange();
  }

  /** An idle process must not hold a tool, or a test, that has nothing else to do. */
  private keepServerAlive(on: boolean): void {
    const change = on ? 'ref' : 'unref';
    this.child[change]();
    this.child.channel?.[change]();
    // A socket, though its type says no more than that it can be read.
    (this.child.stderr as Socket | null)?.[change]();
  }

  run(run: PlacedRun, input: ScriptInput, options: RunOptions): Promise<ScriptOutput> {
    return new Promise((resolve, reject) => {
      if (this.state === 'ended') throw new Error('The process of the script ended before the script began');
      // A signal that is aborted already tells nobody.
      if (options.signal?.aborted) throw new Error('Execution aborted before start');
      const settle = (outcome: RunOutcome | Error): void => {
        options.signal?.removeEventListener('abort', onAbort);
        if (outcome instanceof Error) reject(outcome);
        else if (outcome.ok) resolve(outcome.output);
        else reject(outcome.refused ? new RefusedCallError(outcome.error) : new Error(outcome.error));
      };
      const onAbort = (): void => { this.giveUp(run, new Error('Script execution timed out')); };
      run.begun = { options, settle };
      options.signal?.addEventListener('abort', onAbort, { once: true });
      const { calls, destinationSet, timeout, builds } = options;
      this.send({ type: 'run', id: run.id, input, offers: calls.offers, destinations: destinationSet?.toData() ?? null, timeout, builds });
    });
  }

  /** Ends the process at once, and every run in it. */
  stop(end: ProcessEnd): void {
    if (this.state === 'ended' || this.stopping) return;
    this.stopping = end;
    this.child.kill('SIGKILL');
    this.end(end);
  }

  /** Settles the run now. It keeps its place until its process has ended the script. */
  private giveUp(run: PlacedRun, error: Error): void {
    run.begun?.settle(error);
    if (!this.placed.has(run.id)) return;
    run.aborted = true;
    if (!this.stopWhenOnlyAborted()) this.send({ type: 'abort', id: run.id });
  }

  /** A script that computes hears nothing. Its process ends when no other script would lose by it. */
  private stopWhenOnlyAborted(): boolean {
    const runs = [...this.placed.values()];
    if (runs.length === 0 || !runs.every((run) => run.aborted) || runs.every((run) => run.waiting)) return false;
    this.stop({ reason: 'stopped', detail: 'its channel was halted' });
    return true;
  }

  private send(message: ToScriptProcess): void {
    if (this.state === 'ended') return;
    // The error of a process that has just ended. 'close' says so for every run in it.
    this.child.send(message, () => undefined);
  }

  private onMessage(message: FromScriptProcess): void {
    if (this.state === 'ended') return;
    if (message.type === 'ready') {
      clearTimeout(this.startTimer);
      this.state = 'ready';
      this.events.onReady();
      if (this.isEmpty) this.keepServerAlive(false);
    } else if (message.type === 'stray') {
      this.events.onStray(message.error);
    } else {
      const run = this.placed.get(message.id);
      if (!run?.begun) return;
      try {
        run.begun.options.inItsContext(() => { this.onRunMessage(run, message); });
      } catch (error) {
        // Thrown on, it would end the server.
        this.giveUp(run, error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  private onRunMessage(run: PlacedRun, message: Exclude<FromScriptProcess, { type: 'ready' | 'stray' }>): void {
    const { begun } = run;
    if (!begun) return;
    const { options } = begun;
    switch (message.type) {
      case 'log': options.log?.line(message.line); return;
      case 'waiting':
        run.waiting = message.answered === run.answers;
        if (run.waiting && !this.stopWhenOnlyAborted()) this.events.onChange();
        return;
      case 'call':
        // It may have been on its way when the run was given up.
        if (run.aborted) return;
        options.onIo?.();
        this.answer(run, options.calls, message);
        return;
      default:
        this.grownMb = message.grownMb;
        try {
          if (message.leftOut > 0) options.log?.leftOut(message.leftOut);
          if (message.destinations) options.destinationSet?.take(message.destinations);
          begun.settle(message.outcome);
        } finally {
          this.leave(run);
          this.stopWhenOnlyAborted();
        }
    }
  }

  private answer(run: PlacedRun, calls: ScriptCalls, { call, op, args }: Extract<FromScriptProcess, { type: 'call' }>): void {
    void calls.answer(op, args)?.then((answer: CallAnswer) => {
      if (!this.placed.has(run.id)) return;
      run.answers += 1;
      run.waiting = false;
      this.send({ type: 'answer', id: run.id, call, answer });
    });
  }

  private whyEnded(code: number | null, signal: NodeJS.Signals | null): ProcessEnd {
    const detail = signal === null ? `exit code ${String(code)}` : signal;
    if (this.state === 'starting') return { reason: 'start', detail };
    return { reason: guardReason(this.stderr) ?? (this.stderr.includes('heap out of memory') ? 'memory' : 'unexpected'), detail };
  }

  private end(end: ProcessEnd): void {
    if (this.state === 'ended') return;
    clearTimeout(this.startTimer);
    const runs = [...this.placed.values()];
    this.placed.clear();
    const computing = runs.filter((run) => !run.waiting);
    this.state = 'ended';
    for (const run of runs) run.begun?.settle(new ScriptEndedError(this.whatHappened(end, run, computing)));
    this.events.onEnd(end);
  }

  private whatHappened(end: ProcessEnd, run: PlacedRun, computing: readonly PlacedRun[]): string {
    if (end.reason === 'stopped') return `The script was ended: ${end.detail}`;
    if (end.reason === 'unexpected' || end.reason === 'start') return `The process of the script ended unexpectedly (${end.detail})`;
    const what = end.reason === 'memory' ? `used more than ${String(this.limits.memoryLimitMb)} MB of memory` : 'did not stop at its time limit';
    if (computing.length === 1 && computing[0] === run) return `The script ${what} and was ended`;
    return `The process of the script was ended, because a script in it ${what}`;
  }
}
