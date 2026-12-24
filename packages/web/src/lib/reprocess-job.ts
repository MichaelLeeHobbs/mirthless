import {
  REPROCESS_END, REPROCESS_JOB_STATE, REPROCESS_LEFT_OUT, type ReprocessEnd, type ReprocessItemState, type ReprocessJobView, type ReprocessLeftOut,
} from '@galvanigraph/core-models';
import { plural } from './format.js';
import type { MessageFilters } from './message-filter-query.js';
import type { StatusLevel } from './status.js';

export type ReprocessSelection = { readonly filter: MessageFilters } | { readonly messageIds: readonly number[] };

export type ReprocessRequest = ReprocessSelection & {
  /** Left out, each message is reprocessed whole. */
  readonly destinations?: readonly number[];
  readonly again: boolean;
};

/** The filters of the page as the server takes them in a body: an empty value there would be searched for. */
export function reprocessFilter(filters: MessageFilters): MessageFilters {
  return Object.fromEntries(Object.entries(filters).filter(([, value]) => value !== ''));
}

const LEFT_OUT_TEXT: Readonly<Record<ReprocessLeftOut, string>> = {
  [REPROCESS_LEFT_OUT.IN_WORK]: 'still in work: being processed, or waiting on a queue that will send it',
  [REPROCESS_LEFT_OUT.QUEUE_HELD]: 'waiting on the queue of a destination that is switched off or does not queue any more',
  [REPROCESS_LEFT_OUT.OLDER_COPY]: 'with a newer copy in this job',
  [REPROCESS_LEFT_OUT.REPROCESSED]: 'reprocessed before',
  [REPROCESS_LEFT_OUT.DELIVERED]: 'delivered already, or perhaps delivered',
  [REPROCESS_LEFT_OUT.NOT_STORED]: 'without stored content',
};

export function leftOutLines(leftOut: Readonly<Partial<Record<ReprocessLeftOut, number>>>): readonly string[] {
  return Object.values(REPROCESS_LEFT_OUT).flatMap((reason) => (leftOut[reason] ? [`${leftOut[reason].toLocaleString()} ${LEFT_OUT_TEXT[reason]}`] : []));
}

export function durationText(items: number, ratePerMinute: number): string {
  const minutes = Math.ceil(items / ratePerMinute);
  return minutes < 120 ? plural(minutes, 'minute') : plural(Math.round(minutes / 60), 'hour');
}

const END_TEXT: Readonly<Record<ReprocessEnd, string>> = {
  [REPROCESS_END.DEPLOYED_ANEW]: 'the channel runs with another deployment or another configuration map than the one it was started for',
  [REPROCESS_END.CHANNEL_DELETED]: 'the channel was deleted',
  [REPROCESS_END.NOT_ALLOWED]: 'the person who started it may not reprocess here any more',
  [REPROCESS_END.NO_PROGRESS]: 'nothing was done for 24 hours',
};

export function jobTitle(job: ReprocessJobView): string {
  switch (job.state) {
    case REPROCESS_JOB_STATE.RUNNING: return job.waitsFor === null ? 'Reprocessing messages' : `Reprocessing waits: the channel is ${job.waitsFor.toLowerCase()}`;
    case REPROCESS_JOB_STATE.DONE: return 'The last reprocess job is done';
    case REPROCESS_JOB_STATE.CANCELLED: return 'The last reprocess job was cancelled';
    case REPROCESS_JOB_STATE.ENDED: return `The last reprocess job ended early: ${job.endReason === null ? 'no reason was given' : END_TEXT[job.endReason]}`;
    default: {
      const unknown: never = job.state;
      return unknown;
    }
  }
}

export function jobCounts({ total, done, failed, ended }: ReprocessJobView): string {
  const left = total - done - failed;
  return [
    `${done.toLocaleString()} of ${total.toLocaleString()} reprocessed`,
    ...(failed > 0 ? [`${failed.toLocaleString()} could not be`] : []),
    ...(left > 0 ? [`${left.toLocaleString()} left`] : []),
    ...(ended.error > 0 ? [`${ended.error.toLocaleString()} ended in error`] : []),
    ...(ended.underWay > 0 ? [`${ended.underWay.toLocaleString()} under way or queued`] : []),
  ].join(' · ');
}

export function jobLevel({ state, failed, ended }: ReprocessJobView): StatusLevel {
  if (failed > 0 || ended.error > 0 || state === REPROCESS_JOB_STATE.ENDED) return 'warning';
  if (state === REPROCESS_JOB_STATE.DONE) return 'healthy';
  return state === REPROCESS_JOB_STATE.RUNNING ? 'info' : 'neutral';
}

export const ITEM_STATE: Readonly<Record<ReprocessItemState, { readonly label: string; readonly level: StatusLevel }>> = {
  WAITING: { label: 'To do', level: 'neutral' },
  DONE: { label: 'Reprocessed', level: 'healthy' },
  FAILED: { label: 'Not reprocessed', level: 'critical' },
};
