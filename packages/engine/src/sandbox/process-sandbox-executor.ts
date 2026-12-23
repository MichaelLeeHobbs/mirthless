// Runs channel scripts in processes of their own, so that one that loops, uses up the memory or
// cannot be stopped takes neither the server nor another channel with it (D-574).

import { AsyncLocalStorage } from 'node:async_hooks';
import { tryCatch, type Result } from '@galvanigraph/core-util';
import { DestinationSet } from '../pipeline/destination-set.js';
import type { BridgeDependencies } from './bridge-functions.js';
import type { SandboxContext } from './sandbox-context.js';
import type { CompiledScript, ExecutionOptions, ExecutionResult, SandboxExecutor } from './sandbox-executor.js';
import { scriptCalls, type ScriptCalls } from './script-calls.js';
import { readScriptOutput, scriptInput } from './script-input.js';
import { placeFor, poolLimits, shareOf, thisMachine, type PoolLimits } from './script-pool.js';
import { PlacedRun, ScriptProcess, type ProcessEnd } from './script-process-handle.js';

/** An empty process ends after so long, but for the last one. */
const IDLE_MS = 30_000;
/** After a start that failed, before the next. */
const START_PAUSE_MS = 1_000;

export interface ScriptProcessLogger {
  warn(fields: Readonly<Record<string, unknown>>, message: string): void;
  error(fields: Readonly<Record<string, unknown>>, message: string): void;
}

export interface ProcessExecutorOptions {
  readonly logger: ScriptProcessLogger;
  /** The machine's, when left out. */
  readonly limits?: Partial<PoolLimits> | undefined;
}

interface Place {
  readonly process: ScriptProcess;
  readonly run: PlacedRun;
}

interface Waiting {
  readonly order: number;
  readonly give: (place: Place) => void;
  readonly fail: (error: Error) => void;
}

interface Queue {
  readonly channel: string;
  readonly waiting: ReadonlySet<Waiting>;
  /** Of its scripts, how many compute. */
  load: number;
  /** For how many of those that wait a process starts. */
  promised: number;
}

/** The channel with the fewest scripts that compute, and of those the one whose script came first. */
function nextInTurn(queues: readonly Queue[], perChannel: number): Queue | null {
  let best: { readonly queue: Queue; readonly order: number } | null = null;
  for (const queue of queues) {
    const [first] = queue.waiting;
    if (!first || queue.waiting.size <= queue.promised || queue.load >= perChannel) continue;
    if (best === null || queue.load < best.queue.load || (queue.load === best.queue.load && first.order < best.order)) best = { queue, order: first.order };
  }
  return best?.queue ?? null;
}

function destinationSetOf(context: SandboxContext): DestinationSet | undefined {
  const set = context.extras?.['destinationSet'];
  if (set === undefined || set instanceof DestinationSet) return set;
  throw new Error('A script takes its destinations as a DestinationSet');
}

export class ProcessSandboxExecutor implements SandboxExecutor {
  readonly limits: PoolLimits;
  private readonly calls: ScriptCalls;
  private readonly logger: ScriptProcessLogger;
  private readonly processes = new Set<ScriptProcess>();
  private readonly idle = new Map<ScriptProcess, NodeJS.Timeout>();
  /** By channel, those that came first in front. */
  private readonly waiting = new Map<string, Set<Waiting>>();
  private startPause: NodeJS.Timeout | null = null;
  /** A process that worked was ended to make room for the one that starts. */
  private replacing = false;
  private lastRun = 0;
  private lastWaiting = 0;
  private disposed = false;

  constructor(deps: BridgeDependencies | undefined, { logger, limits }: ProcessExecutorOptions) {
    this.calls = scriptCalls(deps);
    this.logger = logger;
    this.limits = { ...poolLimits(thisMachine(), limits?.memoryLimitMb), ...limits };
  }

  async execute(script: CompiledScript, context: SandboxContext, options: ExecutionOptions): Promise<Result<ExecutionResult>> {
    return tryCatch(async () => {
      if (options.signal?.aborted) throw new Error('Execution aborted before start');
      const { place, current } = await this.begin(options);
      try {
        const output = await place.process.run(place.run, scriptInput(script, { ...context, ...current }), {
          calls: this.calls,
          destinationSet: destinationSetOf(context),
          timeout: options.timeout,
          builds: options.builds ?? 'msg',
          log: options.log,
          onIo: options.onIo,
          signal: options.signal,
          inItsContext: AsyncLocalStorage.snapshot(),
        });
        return readScriptOutput(output);
      } catch (error) {
        // One that was aborted stays until its process has ended it.
        if (!place.run.aborted) place.process.leave(place.run);
        throw error;
      }
    });
  }

  /** How many processes there are, those that start included. */
  get size(): number {
    return this.processes.size;
  }

  /** The scripts that have a process. */
  placed(): readonly PlacedRun[] {
    return [...this.processes].flatMap((process) => [...process.runs]);
  }

  dispose(): void {
    this.disposed = true;
    if (this.startPause) clearTimeout(this.startPause);
    for (const process of this.processes) process.stop({ reason: 'stopped', detail: 'the server stops' });
    this.failWaiting(new Error('The server stops, so the script did not run'));
  }

  private async begin(options: ExecutionOptions): Promise<{ readonly place: Place; readonly current: Partial<SandboxContext> }> {
    let place = await this.takePlace(options);
    try {
      const current = await options.atStart?.() ?? {};
      if (options.signal?.aborted) throw new Error('Execution aborted before start');
      // It ended meanwhile, and the script has not begun, so another process may run it.
      while (place.process.state === 'ended') place = await this.takePlace(options);
      return { place, current };
    } catch (error) {
      place.process.leave(place.run);
      throw error;
    }
  }

  private async takePlace({ channelId, signal, waitSignal }: ExecutionOptions): Promise<Place> {
    if (this.disposed) throw new Error('The server stops, so the script did not run');
    const ends = [signal, waitSignal].filter((s) => s !== undefined);
    const channel = channelId ?? '';
    const queue = this.waiting.get(channel) ?? new Set<Waiting>();
    this.waiting.set(channel, queue);
    return new Promise<Place>((resolve, reject) => {
      const done = (): void => {
        queue.delete(waiting);
        if (queue.size === 0) this.waiting.delete(channel);
        for (const s of ends) s.removeEventListener('abort', onAbort);
      };
      const waiting: Waiting = {
        order: this.lastWaiting += 1,
        give: (place) => { done(); resolve(place); },
        fail: (error) => { done(); reject(error); },
      };
      const onAbort = (): void => { waiting.fail(new Error('The channel was halted before the script ran')); };
      queue.add(waiting);
      for (const s of ends) s.addEventListener('abort', onAbort, { once: true });
      if (ends.some((s) => s.aborted)) onAbort();
      else this.giveOut();
    });
  }

  /** Gives the scripts that wait their places: first the channel with the fewest that compute, then the one that came first. */
  private giveOut(): void {
    let starting = [...this.processes].filter((p) => p.state === 'starting').length;
    const queues: readonly Queue[] = [...this.waiting].map(([channel, waiting]) => ({ channel, waiting, load: shareOf(this.processes, channel), promised: 0 }));
    for (;;) {
      const next = nextInTurn(queues, this.limits.perChannel);
      if (next === null) return;
      const mayStart = this.startPause === null && this.processes.size < this.limits.processes;
      const place = placeFor(next.channel, [...this.processes].filter((p) => p.state === 'ready'), starting > 0 || mayStart);
      if (place === null) return;
      next.load += 1;
      if (place !== 'start') {
        this.give(next, place);
        continue;
      }
      next.promised += 1;
      if (starting > 0) starting -= 1;
      else this.start();
    }
  }

  private give({ channel, waiting }: Queue, process: ScriptProcess): void {
    const [first] = waiting;
    if (!first) return;
    clearTimeout(this.idle.get(process));
    this.idle.delete(process);
    this.lastRun += 1;
    const run = new PlacedRun(this.lastRun, channel);
    process.place(run);
    first.give({ process, run });
  }

  private start(): void {
    try {
      this.processes.add(this.newProcess());
    } catch (error) {
      this.startFailed({ reason: 'start', detail: error instanceof Error ? error.message : String(error) }, '');
    }
  }

  private startFailed(end: ProcessEnd, output: string): void {
    this.logger.error({ ...end, output }, 'A process for scripts could not be started');
    if (this.startPause) clearTimeout(this.startPause);
    this.startPause = setTimeout(() => { this.startPause = null; this.giveOut(); }, START_PAUSE_MS);
    if (this.processes.size === 0 && !this.replacing) this.failWaiting(new Error(`No process could be started for the script: ${end.detail}`));
    this.replacing = false;
  }

  private newProcess(): ScriptProcess {
    const process: ScriptProcess = new ScriptProcess(this.limits, {
      onReady: () => { this.replacing = false; this.useAgain(process); },
      onChange: () => { this.useAgain(process); },
      onStray: (error) => { this.logger.error({ errMsg: error }, 'Unhandled promise rejection. This is a bug, in the server or in a channel script: a promise failed with nothing handling it'); },
      onEnd: (end) => { this.onEnd(process, end); },
    });
    return process;
  }

  private onEnd(process: ScriptProcess, end: ProcessEnd): void {
    this.processes.delete(process);
    clearTimeout(this.idle.get(process));
    this.idle.delete(process);
    if (this.disposed) return;
    if (end.reason === 'start') {
      this.startFailed(end, process.lastWords);
    } else if (end.reason !== 'stopped') {
      this.logger.error({ ...end, output: process.lastWords }, 'A process for scripts ended; the message of each script that was in it is an error');
    }
    this.giveOut();
  }

  private useAgain(process: ScriptProcess): void {
    const letGo = (): void => { process.stop({ reason: 'stopped', detail: 'it kept too much memory' }); };
    // Right after a run most of it is garbage, and a start costs the scripts that wait more than that.
    if (process.isEmpty && process.grownMb > this.limits.memoryLimitMb) {
      this.replacing = this.waiting.size > 0;
      letGo();
      return;
    }
    this.giveOut();
    if (process.isEmpty && process.grownMb > this.limits.memoryLimitMb / 2) letGo();
    else this.letGoIfIdle(process);
  }

  private letGoIfIdle(process: ScriptProcess): void {
    if (!process.isEmpty || process.state !== 'ready' || this.idle.has(process)) return;
    this.idle.set(process, setTimeout(() => {
      this.idle.delete(process);
      if (process.isEmpty && this.processes.size > 1) process.stop({ reason: 'stopped', detail: 'it was idle' });
    }, IDLE_MS).unref());
  }

  private failWaiting(error: Error): void {
    for (const waiting of [...this.waiting.values()].flatMap((queue) => [...queue])) waiting.fail(error);
  }
}
