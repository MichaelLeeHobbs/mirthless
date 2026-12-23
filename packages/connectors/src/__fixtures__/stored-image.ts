import { dispatchFailure, INPUT_STATE, type DispatchResult, type InputLookup, type InputState, type MessageDispatcher, type RawMessage } from '../base.js';
import type { Result } from '@galvanigraph/core-util';

/** The channel of a listener under test. Its first and its last part are in the names of its images. */
export const LISTENER_CHANNEL = 'c0ffee00-1111-4222-8333-444455556666';

/** Answers the same for each id, or that none has a message. */
export function everyInput(state: InputState | null = INPUT_STATE.DONE): InputLookup {
  return async (ids) => ({ ok: true, value: new Map(state === null ? [] : ids.map((id) => [id, state])), error: null });
}

/** A pipeline, and a lookup that says an image is done with once this pipeline has processed its message. */
export function processedInputs(pipeline: (raw: RawMessage) => Promise<Result<DispatchResult>>): { readonly dispatcher: MessageDispatcher; readonly lookup: InputLookup } {
  const done = new Set<unknown>();
  return {
    dispatcher: async (raw) => {
      const result = await pipeline(raw);
      if (result.ok && dispatchFailure(result) === null && result.value.queued !== true && result.value.destinationFailed !== true) done.add(raw.sourceMap['correlationId']);
      return result;
    },
    lookup: (ids) => everyInput()(ids.filter((id) => done.has(id))),
  };
}

/** `1.2.3.dcm` for a stored file of that UID, so a test can say which image it is. Any other name as it is. */
export function imageName(fileName: string): string {
  return fileName.replace(/_[0-9a-f]{20}_[0-9a-f-]{36}_[0-9a-f]{8}(?:_keep)?\.dcm$/, '.dcm');
}
