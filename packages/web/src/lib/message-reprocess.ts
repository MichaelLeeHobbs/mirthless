import type { BulkReprocessItemResult, BulkReprocessResult } from '../hooks/use-message-actions.js';
import { changeError, mayBeDone } from './lost-answer.js';
import { namedMessages } from './message-delete.js';

const LOOK_FIRST = 'Look for new messages in the channel before you reprocess them again.';

export function reprocessFailure(error: Error, messageId: number): string {
  return mayBeDone(error)
    ? `It is not known whether message ${String(messageId)} was reprocessed. Look for a new message in the channel before you reprocess it again.`
    : `Message ${String(messageId)} was not reprocessed: ${error.message}`;
}

export function resendFailure(error: Error, messageId: number, metaDataId: number): string {
  const queued = `queued again for destination ${String(metaDataId)}`;
  return mayBeDone(error)
    ? `It is not known whether message ${String(messageId)} was ${queued}. Events lists it if it was: look there before you resend it.`
    : `Message ${String(messageId)} was not ${queued}: ${error.message}`;
}

export function bulkReprocessFailure(error: Error, count: number): string {
  return mayBeDone(error) ? `It is not known which of the ${String(count)} messages were reprocessed. ${LOOK_FIRST}` : `Bulk reprocess failed: ${error.message}`;
}

function mayBeReprocessed({ code, error }: BulkReprocessItemResult): boolean {
  return code === undefined || mayBeDone(changeError({ code, message: error ?? '' }));
}

/** Each message that was not reprocessed, or may not have been, with why. */
export function reprocessProblems({ results }: BulkReprocessResult): readonly string[] {
  return results.filter((r) => r.newMessageId === undefined).map((r) => `#${String(r.messageId)}: ${mayBeReprocessed(r)
    ? 'It is not known whether it was reprocessed. Look for a new message in the channel before you reprocess it again.'
    : r.error ?? 'No reason was given.'}`);
}

/** What to tell the user, and as what, when some of the messages may have failed. */
export function reprocessNotice({ requested, reprocessed, results }: BulkReprocessResult): readonly [text: string, severity: 'success' | 'warning'] {
  const missed = results.filter((r) => r.newMessageId === undefined);
  const unknown = missed.filter(mayBeReprocessed).map((r) => r.messageId);
  const failed = missed.filter((r) => !mayBeReprocessed(r)).map((r) => r.messageId);
  const done = `Reprocessed ${String(reprocessed)}/${String(requested)}${failed.length > 0 ? `; ${String(failed.length)} failed: ${namedMessages(failed)}` : ''}`;
  const unnamed = requested - results.length;
  const notKnown = [
    ...(unknown.length > 0 ? [`It is not known whether these were reprocessed: ${namedMessages(unknown)}.`] : []),
    ...(unnamed > 0 ? [`It is not known whether ${String(unnamed)} more were reprocessed.`] : []),
  ];
  if (notKnown.length > 0) return [[`${done}.`, ...notKnown, LOOK_FIRST].join(' '), 'warning'];
  return [done, failed.length > 0 ? 'warning' : 'success'];
}
