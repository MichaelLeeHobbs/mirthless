import { answerCodings, codingName, decompress } from './content-coding.js';
import { decodeAnswer, type DecodedAnswer } from './encoding.js';

export interface AnswerHeaders {
  readonly contentType: string | null;
  readonly contentEncoding: string | undefined;
}

interface AnswerBody {
  readonly bytes: Uint8Array;
  /** Why it is still compressed; null when it is not. */
  readonly problem: string | null;
  /** Why what it holds cannot be had, when its coding is known. */
  readonly lost: 'tooLarge' | 'damaged' | null;
}

/** A few bytes can decompress to more than fits in memory, so no more than `maxBytes` are. */
async function decompressed(bytes: Uint8Array, contentEncoding: string | undefined, maxBytes: number): Promise<AnswerBody> {
  const name = codingName(contentEncoding);
  if (bytes.length === 0 || name === '') return { bytes, problem: null, lost: null };
  const codings = answerCodings(name);
  if (!codings) return { bytes, problem: `it is compressed (${name}) and was not decompressed`, lost: null };
  const tooLarge = new Error(`it is compressed (${name}) and larger than ${String(maxBytes)} bytes decompressed, so it was not decompressed`);
  const invalid = (): Error => new Error(`it is not valid ${name}, so it was not decompressed`);
  let whole = bytes;
  try {
    for (const coding of codings) {
      let size = 0;
      const grow = (by: number): Error | null => { size += by; return size > maxBytes ? tooLarge : null; };
      whole = await decompress(coding, whole, { grow, invalid });
    }
    return { bytes: whole, problem: null, lost: null };
  } catch (err: unknown) {
    return { bytes, problem: err instanceof Error ? err.message : String(err), lost: err === tooLarge ? 'tooLarge' : 'damaged' };
  }
}

/** An answer as text, as {@link decodeAnswer}, or as base64 if it is `binary`, once it is decompressed. One that cannot be is read as it came. */
export async function readAnswer(bytes: Uint8Array, headers: AnswerHeaders, maxBytes: number, binary = false): Promise<DecodedAnswer & Pick<AnswerBody, 'lost'>> {
  const body = await decompressed(bytes, headers.contentEncoding, maxBytes);
  if (binary) return { text: Buffer.from(body.bytes).toString('base64'), problem: body.problem, lost: body.lost };
  const { text, problem } = decodeAnswer(body.bytes, headers.contentType);
  return { text, problem: body.problem ?? problem, lost: body.lost };
}
