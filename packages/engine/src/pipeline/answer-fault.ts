import { CONTENT_TYPE } from '@galvanigraph/core-models';
import { charsetFlag, type Result } from '@galvanigraph/core-util';
import type { DestinationResponse, MessageStore } from './message-processor.js';

/** For the report of a {@link recordAnswerFault} that failed. */
export const ANSWER_FAULT = 'whether the response of a destination could be read as it was sent';

/** What `responseMap` holds for a destination that delivered. */
export function answerEntry(response: DestinationResponse): Pick<DestinationResponse, 'status' | 'content' | 'charsetError'> {
  return { status: response.status, content: response.content, ...charsetFlag(response) };
}

/** Beside the stored response, so that one of an earlier answer goes when this answer could be read (D-514). */
export async function recordAnswerFault(
  store: MessageStore,
  { channelId, messageId, metaDataId }: { readonly channelId: string; readonly messageId: number; readonly metaDataId: number },
  charsetError: string | undefined,
): Promise<Result<void>> {
  if (charsetError !== undefined) return store.storeContent(channelId, messageId, metaDataId, CONTENT_TYPE.RESPONSE_ERROR, charsetError, 'TEXT');
  return store.removeContent?.(channelId, messageId, metaDataId, CONTENT_TYPE.RESPONSE_ERROR) ?? { ok: true, value: undefined, error: null } as Result<void>;
}
