import { mayBeDone } from './lost-answer.js';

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
