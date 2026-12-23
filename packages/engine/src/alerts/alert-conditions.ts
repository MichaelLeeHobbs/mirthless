// What a queue or an error rate must come to for its alert, and how the alert says it.

import type { AlertTriggerInput } from '@galvanigraph/core-models';
import type { Outcomes } from './outcome-window.js';

export type QueueDepthTrigger = Extract<AlertTriggerInput, { type: 'QUEUE_DEPTH' }>;
export type ErrorRateTrigger = Extract<AlertTriggerInput, { type: 'ERROR_RATE' }>;

export interface QueueReading {
  /** 0 for what waits on receipt, before its first run. */
  readonly metaDataId: number;
  readonly name: string;
  readonly waiting: number;
  /** Null for an empty queue. */
  readonly oldestAgeMs: number | null;
}

/** What earlier checks of a queue found. */
export interface QueueWatch {
  readonly nonEmptySince: number | null;
  readonly aboveSince: number | null;
}

export const NOT_WATCHED: QueueWatch = { nonEmptySince: null, aboveSince: null };

const MINUTE_MS = 60_000;

const counted = (n: number, noun: string): string => `${String(n)} ${noun}${n === 1 ? '' : 's'}`;

function queuesOf(trigger: QueueDepthTrigger, readings: readonly QueueReading[]): { readonly queues: readonly QueueReading[]; readonly total: number; readonly oldestAgeMs: number } {
  const queues = readings.filter((r) => r.waiting > 0 && (trigger.destination === null || r.metaDataId === trigger.destination));
  return {
    queues,
    total: queues.reduce((sum, r) => sum + r.waiting, 0),
    oldestAgeMs: Math.max(0, ...queues.map((r) => r.oldestAgeMs ?? 0)),
  };
}

function queueText(queues: readonly QueueReading[], total: number, oldestAgeMs: number): string {
  const each = [...queues].sort((a, b) => b.waiting - a.waiting)
    .map((r) => (r.metaDataId === 0 ? `${String(r.waiting)} not processed yet` : `${String(r.waiting)} for ${r.name}`));
  return `${counted(total, 'message')} ${total === 1 ? 'is' : 'are'} queued: ${each.join(', ')}. The oldest was received ${counted(Math.floor(oldestAgeMs / MINUTE_MS), 'minute')} ago`;
}

export interface QueueVerdict {
  readonly watch: QueueWatch;
  /** Null while the queue is as it may be. */
  readonly problem: string | null;
}

export function judgeQueues(trigger: QueueDepthTrigger, readings: readonly QueueReading[], before: QueueWatch, now: number): QueueVerdict {
  const { queues, total, oldestAgeMs } = queuesOf(trigger, readings);
  const { depth, oldestMinutes } = trigger;
  const watch: QueueWatch = {
    nonEmptySince: total > 0 ? before.nonEmptySince ?? now : null,
    aboveSince: depth !== null && total > depth.moreThan ? before.aboveSince ?? now : null,
  };
  const tooMany = depth !== null && watch.aboveSince !== null && now - watch.aboveSince >= depth.forMinutes * MINUTE_MS;
  // Not from before the queue was seen to hold something: a start, or an old message put back on it, gets the full time too.
  const waited = watch.nonEmptySince === null ? 0 : Math.min(oldestAgeMs, now - watch.nonEmptySince);
  const tooOld = oldestMinutes !== null && waited >= oldestMinutes * MINUTE_MS;
  return { watch, problem: tooMany || tooOld ? queueText(queues, total, oldestAgeMs) : null };
}

/** Null while no more fail than may. */
export function judgeErrorRate(trigger: ErrorRateTrigger, { messages, failed }: Outcomes): string | null {
  const { moreThan, percent, windowMinutes } = trigger;
  const tooMany = moreThan !== null && failed > moreThan;
  const tooLarge = percent !== null && messages >= percent.ofAtLeast && failed * 100 > percent.moreThan * messages;
  if (!tooMany && !tooLarge) return null;
  // A queue can give up now on messages that ran before the window.
  const of = failed > messages ? '' : ` of ${String(messages)}`;
  return `${String(failed)}${of} message${(of === '' ? failed : messages) === 1 ? '' : 's'} failed in the last ${counted(windowMinutes, 'minute')}`;
}
