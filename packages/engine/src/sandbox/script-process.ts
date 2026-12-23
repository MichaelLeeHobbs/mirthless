// A process that runs channel scripts for the server (D-574). It has the server's rights on the
// machine and none of its environment. What a script calls the server for is asked of the server.

import { appendFileSync, writeSync } from 'node:fs';
import { setPriority } from 'node:os';
import { Worker } from 'node:worker_threads';
import { MAX_SCRIPT_LOG_LINE_CHARS } from '@galvanigraph/core-models';
import { DestinationSet, type DestinationSetData } from '../pipeline/destination-set.js';
import { isRefusedCall } from './bridge-functions.js';
import { jsonBytes, textBytes } from './crossing-size.js';
import { firstChars } from './first-chars.js';
import { runInSandbox } from './sandbox-executor.js';
import { thrownText, UNREADABLE_ERROR } from './sandbox-value.js';
import { callBytes, isServerCall, type CallAnswer, type ScriptCalls } from './script-calls.js';
import type { ScriptOutput } from './script-input.js';
import {
  GUARD_WORDS, MAX_CALLS_UNDER_WAY, MAX_ERROR_CHARS, residentMb,
  type FromScriptProcess, type GuardStart, type RunOutcome, type RunRequest, type ToScriptProcess,
} from './script-process-protocol.js';
import { scriptWatchBuffer } from './script-watch.js';
import { workerEntry } from './worker-entry.js';

/** Past the limit of the timed call: for a script that overruns it and then ends. */
const STUCK = { graceMs: 5_000, tickMs: 20 } as const;
/** So that the server, its health check and other processes come first when the scripts want every core. */
const NICENESS = 5;
/** Linux ends the process with the most of this and memory first, and it should not be the server. */
const OOM_SCORE = '500';
const STDERR = 2;
/** Each is a line in the server log. */
const STRAYS = { max: 20, windowMs: 10_000 } as const;

const [memoryLimitMb = 0, crossingMb = 0] = process.argv.slice(2).map(Number);
const MAX_CROSSING_BYTES = crossingMb * 2 ** 20;
const runs = new Int32Array(new SharedArrayBuffer(8));
const live = new Map<number, Run>();
let readyMb = 0;
let strays = { since: 0, count: 0 };

function say(message: FromScriptProcess): void {
  // The callback takes the error of a channel that has closed, after which 'disconnect' ends the process.
  process.send?.(message, undefined, undefined, () => undefined);
}

function die(error: unknown): never {
  writeSync(STDERR, `${thrownText(error, UNREADABLE_ERROR)}\n`);
  process.exit(1);
}

function outputBytes({ json, messages }: ScriptOutput): number {
  return [...messages.values()].reduce((sum, text) => sum + textBytes(text), jsonBytes(json));
}

function inMb(bytes: number): string {
  return `${String(Math.ceil(bytes / 2 ** 20))} MB`;
}

function failed(error: string): CallAnswer {
  return { json: JSON.stringify({ ok: false, e: error, refused: false }), refused: false };
}

class Run {
  readonly halt = new AbortController();
  private readonly underWay = new Map<number, { readonly bytes: number; readonly answer: (answer: CallAnswer) => void }>();
  private bytes = 0;
  private calls = 0;
  private answered = 0;

  constructor(private readonly request: RunRequest) {}

  async run(): Promise<void> {
    const { id, input, timeout, builds, destinations } = this.request;
    const set = destinations === null ? undefined : DestinationSet.of(destinations);
    let leftOut = 0;
    const outcome = await this.outcome(() => runInSandbox(input, {
      calls: this.serverCalls(),
      destinationSet: set,
      onWait: () => { say({ type: 'waiting', id, answered: this.answered }); },
    }, {
      timeout, builds, signal: this.halt.signal,
      log: { line: (line) => { say({ type: 'log', id, line }); }, leftOut: (count) => { leftOut = count; } },
    }));
    this.end(outcome, leftOut, set?.toData() ?? null);
  }

  answer(call: number, answer: CallAnswer): void {
    const waiting = this.underWay.get(call);
    if (!waiting) return;
    this.underWay.delete(call);
    this.bytes -= waiting.bytes;
    this.answered += 1;
    waiting.answer(answer);
  }

  private async outcome(run: () => Promise<ScriptOutput>): Promise<RunOutcome> {
    try {
      const output = await run();
      const bytes = outputBytes(output);
      if (bytes > MAX_CROSSING_BYTES) throw new Error(`The server would need ${inMb(bytes)} for the message, the maps and what the script returns; a script may leave ${inMb(MAX_CROSSING_BYTES)}`);
      return { ok: true, output };
    } catch (error) {
      return { ok: false, error: firstChars(error instanceof Error ? error.message : String(error), MAX_ERROR_CHARS), refused: isRefusedCall(error) };
    }
  }

  private end(outcome: RunOutcome, leftOut: number, destinations: DestinationSetData | null): void {
    live.delete(this.request.id);
    Atomics.store(runs, GUARD_WORDS.RUNS, live.size);
    say({ type: 'done', id: this.request.id, outcome, leftOut, destinations, grownMb: residentMb() - readyMb });
  }

  private serverCalls(): ScriptCalls {
    return { offers: this.request.offers, answer: (op, args) => (isServerCall(op) ? this.ask(op, args) : null) };
  }

  private async ask(op: string, args: readonly unknown[]): Promise<CallAnswer> {
    const bytes = callBytes(op, args);
    if (this.underWay.size >= MAX_CALLS_UNDER_WAY) return failed(`A script may wait for ${String(MAX_CALLS_UNDER_WAY)} calls at once`);
    if (this.bytes + bytes > MAX_CROSSING_BYTES) return failed(`The server would need ${inMb(this.bytes + bytes)} for the calls the script waits for; they may take ${inMb(MAX_CROSSING_BYTES)}`);
    this.calls += 1;
    this.bytes += bytes;
    const call = this.calls;
    return new Promise((answer) => {
      this.underWay.set(call, { bytes, answer });
      say({ type: 'call', id: this.request.id, call, op, args });
    });
  }
}

function begin(request: RunRequest): void {
  if (live.size === 0) Atomics.store(runs, GUARD_WORDS.BEFORE_MB, residentMb());
  const run = new Run(request);
  live.set(request.id, run);
  Atomics.store(runs, GUARD_WORDS.RUNS, live.size);
  Atomics.notify(runs, GUARD_WORDS.RUNS);
  run.run().catch(die);
}

function onMessage(message: ToScriptProcess): void {
  if (message.type === 'run') begin(message);
  else if (message.type === 'answer') live.get(message.id)?.answer(message.call, message.answer);
  else live.get(message.id)?.halt.abort();
}

function startGuard(): void {
  const entry = workerEntry(import.meta.url, 'script-guard');
  const start: GuardStart = { runs: runs.buffer as SharedArrayBuffer, watch: scriptWatchBuffer(), memoryLimitMb, limits: STUCK };
  const guard = new Worker(entry.url, { workerData: start, execArgv: entry.execArgv, env: entry.env });
  guard.once('message', () => {
    readyMb = residentMb();
    say({ type: 'ready' });
  });
  guard.on('error', die);
  guard.on('exit', () => { die(new Error('The guard of a script process ended')); });
}

function onStray(reason: unknown): void {
  const now = performance.now();
  if (now - strays.since > STRAYS.windowMs) strays = { since: now, count: 0 };
  strays.count += 1;
  if (strays.count > STRAYS.max) return;
  const text = firstChars(thrownText(reason, UNREADABLE_ERROR), MAX_SCRIPT_LOG_LINE_CHARS);
  say({ type: 'stray', error: strays.count === STRAYS.max ? `${text} (more from this process within ${String(STRAYS.windowMs / 1_000)} seconds are left out)` : text });
}

function yieldToTheServer(): void {
  try {
    setPriority(NICENESS);
    if (process.platform === 'linux') appendFileSync('/proc/self/oom_score_adj', OOM_SCORE);
  } catch {
    // Not every system lets a process do this, and the scripts run without it.
  }
}

// A stop is the server's to handle: it lets the scripts that run end first.
process.on('SIGINT', () => undefined);
process.on('SIGTERM', () => undefined);
process.on('disconnect', () => { process.exit(0); });
process.on('uncaughtException', die);
process.on('unhandledRejection', onStray);
process.on('message', onMessage);
yieldToTheServer();
startGuard();
