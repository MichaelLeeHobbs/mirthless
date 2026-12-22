// A hundred bytes can decompress to maxBodyBytes, so what a receiver spends on its
// compressed bodies is limited across requests (D-334).

import { createSlots } from '@galvanigraph/core-util';
import { codingName, decompress, findCoding, type ContentCoding } from '../content-coding.js';
import { RefusedBodyError, tooLarge } from './refused-body.js';

const MAX_RUNNING = 2;

/** Times maxBodyBytes, over the requests not answered yet. */
const MAX_HELD_BODIES = 4;

/** Under a small maxBodyBytes, four bodies' worth is less than an ordinary busy minute holds. */
const MIN_HELD_LIMIT = 64 * 1024 * 1024;

export interface DecompressedBody {
  readonly bytes: Buffer;
  /** Call once, when the request has been answered. */
  readonly release: () => void;
}

/** Undefined for a body that is not compressed. */
export function contentCoding(header: string | undefined): ContentCoding | undefined {
  const name = codingName(header);
  if (name === '') return undefined;
  const coding = findCoding(name);
  if (!coding) throw new RefusedBodyError(415, `Unsupported Content-Encoding: ${name}`, { 'Accept-Encoding': 'gzip, deflate, br' });
  return coding;
}

export class Decompressor {
  private readonly maxBodyBytes: number;
  private readonly maxHeld: number;
  private readonly inTurn = createSlots(MAX_RUNNING);
  /** Decompressed so far by the bodies being decompressed, and by those whose request is not answered. */
  private held = 0;

  constructor(maxBodyBytes: number) {
    this.maxBodyBytes = maxBodyBytes;
    this.maxHeld = Math.max(MAX_HELD_BODIES * maxBodyBytes, MIN_HELD_LIMIT);
  }

  /** `isGone`: the sender left while the body waited its turn, so nothing is spent on it. */
  run(coding: ContentCoding, bytes: Buffer, isGone: () => boolean): Promise<DecompressedBody> {
    return this.inTurn(async () => {
      if (isGone()) throw new RefusedBodyError(503, 'The connection closed before the body was decompressed');
      return this.hold(coding, bytes);
    });
  }

  private async hold(coding: ContentCoding, bytes: Buffer): Promise<DecompressedBody> {
    let size = 0;
    const release = (): void => { this.held -= size; };
    const grow = (by: number): RefusedBodyError | null => {
      size += by;
      this.held += by;
      if (size > this.maxBodyBytes) return tooLarge();
      return this.held > this.maxHeld ? busy() : null;
    };
    try {
      const invalid = (): RefusedBodyError => new RefusedBodyError(400, `Request body is not valid ${coding.name}`);
      return { bytes: await decompress(coding, bytes, { grow, invalid }), release };
    } catch (err) {
      release();
      throw err;
    }
  }
}

function busy(): RefusedBodyError {
  return new RefusedBodyError(503, 'Too many compressed bodies are being processed', { 'Retry-After': '1' });
}
