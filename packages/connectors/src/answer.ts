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
  /** Why `bytes` is not the whole body. */
  readonly problem?: string | undefined;
}

/**
 * The codes of Node's zlib for gzip and deflate, brotli and zstd, but for Z_BUF_ERROR: that is a body
 * that ended too early, as one does that a dropped connection cut short.
 */
const DECODING_ERROR = /^(Z_(?!BUF_ERROR$)|ERR__ERROR_|ERR_BROTLI_|ZSTD_)/;

/**
 * An answer that `fetch` got. `fetch` decompresses by itself and keeps no compressed bytes, so of one
 * that is not valid in its coding there is only what came out before the error. Throws when the
 * send was aborted or the connection dropped, unless only its close marks the end of the body.
 */
export async function fetchedAnswer(response: Response): Promise<HttpAnswer> {
  const contentType = response.headers.get('content-type');
  const chunks: Uint8Array[] = [];
  let problem: string | undefined;
  try {
    for await (const chunk of response.body ?? []) chunks.push(chunk);
  } catch (err: unknown) {
    if (!DECODING_ERROR.test(causeCode(err))) throw err;
    problem = `it is not valid ${codingName(response.headers.get('content-encoding') ?? undefined)}, so only what could be decompressed was kept`;
  }
  return { status: response.status, contentType, bytes: Buffer.concat(chunks), problem };
}

/** `fetch` throws the same "terminated" for each of them; the cause tells them apart. */
function causeCode(err: unknown): string {
  const cause = err instanceof Error ? err.cause : undefined;
  return cause instanceof Error && 'code' in cause ? String(cause.code) : '';
}

/** The text of an answer to a message, which is delivered or refused whatever its answer reads like. */
export async function answerText(answer: HttpAnswer, message: ConnectorMessage, logger: ConnectorLogger): Promise<string> {
  const { status, contentType, bytes } = answer;
  const read = await readAnswer(bytes, answer, DEFAULT_MAX_BODY_BYTES);
  const problem = answer.problem ?? read.problem;
  if (problem !== null) {
    const { channelId, messageId, metaDataId } = message;
    logger.warn(
      { channelId, messageId, metaDataId, status, contentType, problem },
      'The answer to a message could not be read as it was sent; bytes that could not be read are stored as U+FFFD',
    );
  }
  return read.text;
}
