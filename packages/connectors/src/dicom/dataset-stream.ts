import { Writable } from 'node:stream';

/** The dataset of a C-STORE as it arrives. Past `maxBytes` it keeps nothing, and takes the rest only to let the sender finish. */
export class DatasetStream extends Writable {
  private chunks: Buffer[] = [];
  private size = 0;

  constructor(private readonly maxBytes: number, private readonly onData: () => void) {
    // Never full: the library would wait for a drain, and read the fragments of the next PDU before the rest of this one.
    super({ highWaterMark: Number.MAX_SAFE_INTEGER });
  }

  get isOverLimit(): boolean {
    return this.size > this.maxBytes;
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void): void {
    this.onData();
    this.size += chunk.length;
    if (this.isOverLimit) this.chunks = [];
    else this.chunks.push(chunk);
    callback();
  }
}
