import { CONTENT_TYPE } from '@galvanigraph/core-models';
import { charsetFlag, type Result } from '@galvanigraph/core-util';
import type { DestinationResponse, MessageStore } from './message-processor.js';

/** For the report of a {@link replaceEarlierAnswer} or {@link clearEarlierAnswer} that failed. */
export const EARLIER_ANSWER = 'the flag of a response and the removal of what an earlier one left';

const DONE = { ok: true, value: undefined, error: null } as Result<void>;

/** What `responseMap` holds for a destination that delivered. */
export function answerEntry(response: DestinationResponse): Pick<DestinationResponse, 'status' | 'content' | 'charsetError' | 'statusCode' | 'headers'> {
  const { status, content, statusCode, headers } = response;
  return { status, content, ...charsetFlag(response), ...(statusCode !== undefined && { statusCode }), ...(headers && { headers }) };
}

/** For a refusal without content that is the partner's answer: the message shows its latest answer, which is not the earlier one (D-557). */
export async function clearEarlierAnswer(
  store: MessageStore,
  { channelId, messageId, metaDataId }: { readonly channelId: string; readonly messageId: number; readonly metaDataId: number },
): Promise<Result<void>> {
  return await store.removeContent?.(channelId, messageId, metaDataId,
    CONTENT_TYPE.RESPONSE, CONTENT_TYPE.RESPONSE_TRANSFORMED, CONTENT_TYPE.PROCESSING_ERROR, CONTENT_TYPE.RESPONSE_ERROR) ?? DONE;
}

/**
 * What is stored beside the new response of a later delivery: its flag (D-514), and nothing that an
 * earlier answer left, whether or not the destination still has a response transformer (Resend).
 * With `transformed` the response transformer ran on this same answer before, and what it left stays.
 */
export async function replaceEarlierAnswer(
  store: MessageStore,
  { channelId, messageId, metaDataId }: { readonly channelId: string; readonly messageId: number; readonly metaDataId: number },
  charsetError: string | undefined,
  transformed = false,
): Promise<Result<void>> {
  const flagged = charsetError === undefined
    ? undefined
    : await store.storeContent(channelId, messageId, metaDataId, CONTENT_TYPE.RESPONSE_ERROR, charsetError, 'TEXT');
  if (flagged && !flagged.ok) return flagged;
  const left = [
    ...(transformed ? [] : [CONTENT_TYPE.RESPONSE_TRANSFORMED, CONTENT_TYPE.PROCESSING_ERROR]),
    ...(flagged ? [] : [CONTENT_TYPE.RESPONSE_ERROR]),
  ];
  if (left.length === 0) return DONE;
  return await store.removeContent?.(channelId, messageId, metaDataId, ...left) ?? DONE;
}
