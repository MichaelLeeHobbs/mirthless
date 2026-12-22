import { describe, it, expect, vi } from 'vitest';
import { DatasetStream } from '../dataset-stream.js';

describe('DatasetStream', () => {
  it('gives back what came, in the order it came, over more than one block', () => {
    const bytes = Buffer.alloc(2_500_000);
    for (let at = 0; at < bytes.length; at += 4) bytes.writeUInt32LE(at, at);
    const stream = new DatasetStream(bytes.length, () => undefined);

    for (const [from, to] of [[0, 1], [1, 700_001], [700_001, 700_001], [700_001, 2_500_000]] as const) stream.write(bytes.subarray(from, to));

    expect(stream.isOverLimit).toBe(false);
    expect(stream.toBuffer().equals(bytes)).toBe(true);
  });

  it('copies a fragment, so that it does not hold the PDU it came in', () => {
    const stream = new DatasetStream(10, () => undefined);
    const pdu = Buffer.from('abc');

    stream.write(pdu);
    pdu.fill('x');

    expect(stream.toBuffer().toString()).toBe('abc');
  });

  it('keeps nothing once it is over its limit', () => {
    const stream = new DatasetStream(4, () => undefined);

    stream.write(Buffer.from('abcd'));
    expect(stream.isOverLimit).toBe(false);
    stream.write(Buffer.from('e'));
    stream.write(Buffer.from('f'));

    expect(stream.isOverLimit).toBe(true);
    expect(stream.toBuffer()).toHaveLength(0);
  });

  it('says that data came only for a fragment that has some', () => {
    const onData = vi.fn();
    const stream = new DatasetStream(1, onData);

    stream.write(Buffer.alloc(0));
    expect(onData).not.toHaveBeenCalled();
    stream.write(Buffer.from('ab'));

    expect(onData).toHaveBeenCalledOnce();
  });
});
