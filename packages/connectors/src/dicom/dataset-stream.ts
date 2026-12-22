import { Writable } from 'node:stream';

const BLOCK_BYTES = 1024 * 1024;

/**
 * The dataset of a C-STORE as it arrives, copied into blocks: a fragment can be one byte, and kept as it came it would
 * hold far more than that. Past `maxBytes` it keeps nothing, and takes the rest only to let the sender finish.
 */
export class DatasetStream extends Writable {
  private blocks: Buffer[] = [];
  /** Of the last block. */
  private filled = BLOCK_BYTES;
  private size = 0;

  /** `onData` hears of each fragment that has something in it. */
  constructor(private readonly maxBytes: number, private readonly onData: () => void) {
    // Never full: the library would wait for a drain, and read the fragments of the next PDU before the rest of this one.
    super({ highWaterMark: Number.MAX_SAFE_INTEGER });
  }

  get isOverLimit(): boolean {
    return this.size > this.maxBytes;
  }

  /** Once: it keeps nothing after it. */
  toBuffer(): Buffer {
    const bytes = Buffer.concat(this.blocks).subarray(0, this.size);
    this.blocks = [];
    return bytes;
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void): void {
    this.size += chunk.length;
    if (this.isOverLimit) this.blocks = [];
    else this.append(chunk);
    if (chunk.length > 0) this.onData();
    callback();
  }

  private append(chunk: Buffer): void {
    for (let at = 0; at < chunk.length;) {
      if (this.filled === BLOCK_BYTES) {
        this.blocks.push(Buffer.allocUnsafe(BLOCK_BYTES));
        this.filled = 0;
      }
      const copied = chunk.copy(this.blocks.at(-1)!, this.filled, at);
      this.filled += copied;
      at += copied;
    }
  }
}
