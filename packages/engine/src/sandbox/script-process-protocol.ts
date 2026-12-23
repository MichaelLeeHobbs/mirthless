// What the server and a script process say to each other.

import type { ScriptLogLine } from '@galvanigraph/core-models';
import type { DestinationSetData } from '../pipeline/destination-set.js';
import type { CallAnswer, Offer } from './script-calls.js';
import type { ScriptInput, ScriptOutput } from './script-input.js';
import type { StuckLimits } from './script-watch.js';

/** Each is work for the server from a script that does not wait for it. */
export const MAX_CALLS_UNDER_WAY = 10_000;
/** It is stored with the message and goes into the log. */
const MAX_ERROR_CHARS = 1_000_000;

export function errorText(text: string): string {
  return text.length <= MAX_ERROR_CHARS ? text : `${text.slice(0, MAX_ERROR_CHARS)}… (${String(text.length)} characters)`;
}

export interface RunRequest {
  readonly type: 'run';
  readonly id: number;
  readonly input: ScriptInput;
  readonly offers: readonly Offer[];
  readonly destinations: DestinationSetData | null;
  readonly timeout: number;
  readonly builds: 'msg' | 'tmp';
}

export type ToScriptProcess =
  | RunRequest
  | { readonly type: 'answer'; readonly id: number; readonly call: number; readonly answer: CallAnswer }
  | { readonly type: 'abort'; readonly id: number };

export type RunOutcome =
  | { readonly ok: true; readonly output: ScriptOutput }
  | { readonly ok: false; readonly error: string; readonly refused: boolean };

export type FromScriptProcess =
  | { readonly type: 'ready' }
  | { readonly type: 'log'; readonly id: number; readonly line: ScriptLogLine }
  | { readonly type: 'call'; readonly id: number; readonly call: number; readonly op: string; readonly args: readonly unknown[] }
  /** The run does nothing until an answer comes. `answered`: how many it had, since one more may be on its way. */
  | { readonly type: 'waiting'; readonly id: number; readonly answered: number }
  | {
    readonly type: 'done'; readonly id: number; readonly outcome: RunOutcome; readonly leftOut: number;
    readonly destinations: DestinationSetData | null;
    /** Resident memory now, over that of the process when it was ready. */
    readonly grownMb: number;
  }
  | { readonly type: 'stray'; readonly error: string };

export type GuardReason = 'memory' | 'time';

/** The guard's last words, on stderr: the main thread is stuck when it has something to say. */
const GUARD_SAYS = 'script-guard ends the process: ';

export function guardWords(reason: GuardReason): string {
  return `${GUARD_SAYS}${reason}\n`;
}

export function guardReason(stderr: string): GuardReason | null {
  if (stderr.includes(guardWords('memory'))) return 'memory';
  return stderr.includes(guardWords('time')) ? 'time' : null;
}

/** What the guard reads: [0] runs in the process, [1] resident memory in MB when the first of them began. */
export const GUARD_WORDS = { RUNS: 0, BEFORE_MB: 1 } as const;

export interface GuardStart {
  readonly runs: SharedArrayBuffer;
  readonly watch: SharedArrayBuffer;
  readonly memoryLimitMb: number;
  readonly limits: StuckLimits;
}

export function residentMb(): number {
  return Math.ceil(process.memoryUsage.rss() / 2 ** 20);
}
