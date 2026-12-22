import type { Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

/** Node's 16 KiB makes a 50 MB body several times slower. */
const CHUNK_SIZE = 128 * 1024;

interface Engine extends Transform {
  /** Compressed bytes the engine has used. */
  readonly bytesWritten: number;
}

export interface ContentCoding {
  readonly name: string;
  readonly createEngine: (options: { readonly chunkSize: number }) => Engine;
}

const ENGINES: ReadonlyMap<string, ContentCoding['createEngine']> = new Map<string, ContentCoding['createEngine']>([
  ['gzip', createGunzip],
  ['x-gzip', createGunzip],
  ['deflate', createInflate],
  ['br', createBrotliDecompress],
]);

/** A Content-Encoding as it is compared; '' for a body that is not compressed. */
export function codingName(header: string | undefined): string {
  const name = (header ?? '').trim().toLowerCase();
  return name === 'identity' ? '' : name;
}

/** Undefined for one that is not supported. Two codings are one unknown name here. */
export function findCoding(name: string): ContentCoding | undefined {
  const createEngine = ENGINES.get(name);
  return createEngine && { name, createEngine };
}

export interface DecompressRules {
  /** Told of each piece; stops the rest by returning an error. */
  readonly grow: (by: number) => Error | null;
  /** The error for bytes that are not valid in the coding. */
  readonly invalid: () => Error;
}

/**
 * Every byte given must belong to the compressed data: past the end of a deflate or brotli
 * stream Node reports no error and drops what follows.
 */
export function decompress(coding: ContentCoding, bytes: Uint8Array, { grow, invalid }: DecompressRules): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const engine = coding.createEngine({ chunkSize: CHUNK_SIZE });
    const pieces: Buffer[] = [];
    const take = (piece: Buffer): void => {
      const refusal = grow(piece.length);
      if (refusal === null) {
        pieces.push(piece);
        return;
      }
      engine.off('data', take);
      engine.destroy();
      reject(refusal);
    };
    engine.on('data', take);
    engine.on('error', () => { reject(invalid()); });
    engine.on('end', () => {
      if (engine.bytesWritten === bytes.length) resolve(Buffer.concat(pieces));
      else reject(invalid());
    });
    engine.end(bytes);
  });
}
