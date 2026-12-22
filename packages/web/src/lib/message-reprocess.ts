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
    ? `It is not known whether message ${String(messageId)} was ${queued}. If neither its status nor Events shows it, ask the receiver before you resend it.`
    : `Message ${String(messageId)} was not ${queued}: ${error.message}`;
}

export function bulkReprocessFailure(error: Error, count: number): string {
  return mayBeDone(error) ? `It is not known which of the ${String(count)} messages were reprocessed. ${LOOK_FIRST}` : `Bulk reprocess failed: ${error.message}`;
}

function mayBeReprocessed({ code, error }: BulkReprocessItemResult): boolean {
  return code !== undefined && mayBeDone(changeError({ code, message: error ?? '' }));
}

/** What to tell the user, and as what, when some of the messages may have failed. */
export function reprocessNotice({ requested, reprocessed, results }: BulkReprocessResult): readonly [text: string, severity: 'success' | 'warning'] {
  const unknown = results.filter(mayBeReprocessed).map((r) => r.messageId);
  const failed = requested - reprocessed - unknown.length;
  const done = `Reprocessed ${String(reprocessed)}/${String(requested)}${failed > 0 ? `; ${String(failed)} failed` : ''}`;
  if (unknown.length > 0) return [`${done}. It is not known whether these were reprocessed: ${namedMessages(unknown)}. ${LOOK_FIRST}`, 'warning'];
  return [done, failed > 0 ? 'warning' : 'success'];
}
