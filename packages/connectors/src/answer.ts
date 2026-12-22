import type { ConnectorMessage } from './base.js';
import { DEFAULT_MAX_BODY_BYTES } from '@galvanigraph/core-models';
import { codingName, decompress, findCoding } from './content-coding.js';
import { decodeAnswer, type DecodedAnswer } from './encoding.js';
import type { ConnectorLogger } from './logger.js';

export interface AnswerHeaders {
  readonly contentType: string | null;
  /** Of a body that nothing has decompressed; `fetch` does it by itself. */
  readonly contentEncoding?: string | undefined;
}

interface AnswerBody {
  readonly bytes: Uint8Array;
  /** Why it is still compressed; null when it is not. */
  readonly problem: string | null;
  readonly tooLarge: boolean;
}

/** A few bytes can decompress to more than fits in memory, so no more than `maxBytes` are. */
async function decompressed(bytes: Uint8Array, contentEncoding: string | undefined, maxBytes: number): Promise<AnswerBody> {
  const name = codingName(contentEncoding);
  if (bytes.length === 0 || name === '') return { bytes, problem: null, tooLarge: false };
  const coding = findCoding(name);
  if (!coding) return { bytes, problem: `it is compressed (${name}) and was not decompressed`, tooLarge: false };
  let size = 0;
  const tooLarge = new Error(`it is compressed (${name}) and larger than ${String(maxBytes)} bytes decompressed, so it was not decompressed`);
  const rules = {
    grow: (by: number): Error | null => { size += by; return size > maxBytes ? tooLarge : null; },
    invalid: (): Error => new Error(`it is not valid ${name}, so it was not decompressed`),
  };
  return decompress(coding, bytes, rules).then(
    (whole) => ({ bytes: whole, problem: null, tooLarge: false }),
    (err: unknown) => ({ bytes, problem: err instanceof Error ? err.message : String(err), tooLarge: err === tooLarge }),
  );
}

/** An answer as text, as {@link decodeAnswer}, once it is decompressed. One that cannot be is read as it came. */
export async function readAnswer(bytes: Uint8Array, headers: AnswerHeaders, maxBytes: number): Promise<DecodedAnswer & { readonly tooLarge: boolean }> {
  const body = await decompressed(bytes, headers.contentEncoding, maxBytes);
  const { text, problem } = decodeAnswer(body.bytes, headers.contentType);
  return { text, problem: body.problem ?? problem, tooLarge: body.tooLarge };
}

export interface HttpAnswer extends AnswerHeaders {
  readonly status: number;
  readonly bytes: Uint8Array;
}

/** The text of an answer to a message, which is delivered or refused whatever its answer reads like. */
export async function answerText(answer: HttpAnswer, message: ConnectorMessage, logger: ConnectorLogger): Promise<string> {
  const { status, contentType, bytes } = answer;
  const { text, problem } = await readAnswer(bytes, answer, DEFAULT_MAX_BODY_BYTES);
  if (problem !== null) {
    const { channelId, messageId, metaDataId } = message;
    logger.warn(
      { channelId, messageId, metaDataId, status, contentType, problem },
      'The answer to a message could not be read as it was sent; bytes that could not be read are stored as U+FFFD',
    );
  }
  return text;
}
