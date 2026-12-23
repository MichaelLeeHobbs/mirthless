import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { decodeAscii, decodeWindows1252, singleByteDecoder } from '../single-byte.js';

const EVERY_BYTE = Uint8Array.from({ length: 256 }, (_, i) => i);

describe('decodeWindows1252', () => {
  it('reads every byte as the WHATWG Encoding Standard does', () => {
    const c1 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f'
      + '\u0090‘’“”•–—˜™š›œ\u009džŸ';
    const text = decodeWindows1252(EVERY_BYTE);

    expect(text.slice(0x80, 0xa0)).toBe(c1);
    expect(text.slice(0, 0x80) + text.slice(0xa0)).toBe(Buffer.from([...EVERY_BYTE.subarray(0, 0x80), ...EVERY_BYTE.subarray(0xa0)]).toString('latin1'));
  });

  it('reads no bytes as no text', () => {
    expect(decodeWindows1252(new Uint8Array())).toBe('');
  });

  // The bytes must not repeat with the 8192 it decodes at a time, or a piece read twice or out of order looks right.
  it.each([8191, 8192, 8193, 100_000])('reads %i bytes whole, in order', (length) => {
    const bytes = Buffer.alloc(length).map((_, i) => ((i % 251) + (i >> 13)) % 0x80);

    expect(decodeWindows1252(bytes) === Buffer.from(bytes).toString('latin1')).toBe(true);
  });

  it('reads the bytes on both sides of 8192 as Windows-1252', () => {
    const bytes = Buffer.alloc(16_385, 'x');
    bytes.set([0x93, 0x94], 8191);
    bytes.set([0x80, 0x96], 16_383);

    const text = decodeWindows1252(bytes);

    expect([text.length, text.slice(8190, 8194), text.slice(16_382)]).toEqual([16_385, 'x“”x', 'x€–']);
  });

  it('reads only the bytes a view covers', () => {
    expect(decodeWindows1252(Buffer.from([0x41, 0x93, 0x42]).subarray(1, 2))).toBe('“');
  });
});

describe('decodeAscii', () => {
  it('marks every byte above 0x7F', () => {
    expect(decodeAscii(EVERY_BYTE)).toBe(Buffer.from(EVERY_BYTE.subarray(0, 0x80)).toString('latin1') + '\ufffd'.repeat(128));
  });
});

describe('singleByteDecoder', () => {
  // Node 24.0 to 24.13 read these bytes as other characters, or took and refused the wrong ones (#427).
  it.each([
    ['koi8-u', [0xae, 0xbe, 0xc1], 'ўЎа'],
    ['ibm866', [0x1a, 0x1c, 0x7f, 0x80], '\u001a\u001c\u007fА'],
    ['windows-874', [0xa1, 0xdb, 0xfc], 'ก\ufffd\ufffd'],
    ['windows-1253', [0xe1, 0xaa], 'α\ufffd'],
    ['windows-1255', [0xe0, 0xca, 0xff], 'א\u05ba\ufffd'],
    ['windows-1252', [0x93, 0xfc, 0x81], '“ü\u0081'],
  ])('reads %s as the WHATWG Encoding Standard does', (encoding, bytes, text) => {
    expect(singleByteDecoder(encoding)?.(Uint8Array.from(bytes))).toBe(text);
  });

  // Of the text that TextDecoder of Node 26.12 gives for every byte.
  it.each([
    ['ibm866', '3c8cc5cb485f93d2'],
    ['koi8-u', '896c218aaf12ca1b'],
    ['windows-874', '6a2c7940c3d68216'],
    ['windows-1252', 'cc916e51644a12e8'],
    ['windows-1253', 'e4570135cbc6e3d5'],
    ['windows-1255', '870c5c5e687fabcd'],
  ])('reads every byte of %s as that standard does', (encoding, hash) => {
    expect(createHash('sha256').update(singleByteDecoder(encoding)?.(EVERY_BYTE) ?? '').digest('hex').slice(0, 16)).toBe(hash);
  });

  it.each(['ibm866', 'koi8-u', 'windows-874', 'windows-1253', 'windows-1255'])('reads the lower half of %s as ASCII', (encoding) => {
    expect(singleByteDecoder(encoding)?.(EVERY_BYTE.subarray(0, 0x80))).toBe(Buffer.from(EVERY_BYTE.subarray(0, 0x80)).toString('latin1'));
  });

  it('leaves a charset that every Node reads alike to TextDecoder', () => {
    expect(singleByteDecoder('iso-8859-2')).toBeUndefined();
    expect(singleByteDecoder('toString')).toBeUndefined();
  });
});
