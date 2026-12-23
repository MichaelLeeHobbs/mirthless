// What an Email source does with an email it has read, over IMAP and over POP3.

import { isUtf8 } from 'node:buffer';
import { tryCatch, type Result } from '@galvanigraph/core-util';
import { dispatchFailure, type DispatchResult, type MessageDispatcher } from '../base.js';
import { countAttachments } from './attachments.js';
import type { Envelope } from './email-header.js';

/** How many emails one log line names. */
export const REPORTED_EMAILS = 20;

export type EmailCharset = 'utf-8' | 'latin1';

export function matchesSubject({ subject }: Pick<Envelope, 'subject'>, filter: string): boolean {
  return subject.toLowerCase().includes(filter.toLowerCase());
}

/** No byte is replaced: an email that is not valid UTF-8 is read with each as the character of its number. A throw becomes a failed result. */
export async function dispatchEmail(
  dispatcher: MessageDispatcher,
  source: Buffer,
  { subject, from, to, date }: Envelope,
): Promise<{ readonly charset: EmailCharset; readonly result: Result<DispatchResult> }> {
  const charset = isUtf8(source) ? 'utf-8' : 'latin1';
  const raw = { content: source.toString(charset), sourceMap: { subject, from, to, date, attachmentCount: countAttachments(source), charset } };
  const called = await tryCatch(() => dispatcher(raw));
  return { charset, result: called.ok ? called.value : called };
}

/**
 * Why an email is to stay on the server, or null. Removing it takes away what a message with a failed
 * destination is reprocessed from, when the channel does not store it.
 */
export function unrecorded(result: Result<DispatchResult>, removes: boolean): Error | null {
  if (removes && result.ok && result.value.destinationFailed === true) {
    return new Error(`A destination or the postprocessor failed for message ${String(result.value.messageId)}`);
  }
  return dispatchFailure(result);
}
