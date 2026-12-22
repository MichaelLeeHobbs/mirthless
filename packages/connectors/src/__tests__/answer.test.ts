import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { describe, it, expect } from 'vitest';
import { readAnswer } from '../answer.js';

const LIMIT = 1_000;
const contentType = 'text/plain; charset=ISO-8859-1';
const latin1 = Buffer.from('M\u00fcl', 'latin1');

describe('readAnswer (#441)', () => {
  it.each([
    ['gzip', gzipSync(latin1)],
    ['x-gzip', gzipSync(latin1)],
    ['deflate', deflateSync(latin1)],
    ['br', brotliCompressSync(latin1)],
    [' GZIP ', gzipSync(latin1)],
    ['identity', latin1],
    ['', latin1],
    [undefined, latin1],
  ])('reads a body with Content-Encoding %j in the charset it declares', async (contentEncoding, bytes) => {
    expect(await readAnswer(bytes, { contentType, contentEncoding }, LIMIT)).toEqual({ text: 'M\u00fcl', problem: null, tooLarge: false });
  });

  it('decompresses up to the limit, and keeps one over it as it came', async () => {
    const exact = await readAnswer(gzipSync(Buffer.alloc(LIMIT, 'a')), { contentType, contentEncoding: 'gzip' }, LIMIT);
    expect(exact).toEqual({ text: 'a'.repeat(LIMIT), problem: null, tooLarge: false });

    const over = await readAnswer(gzipSync(Buffer.alloc(LIMIT + 1, 'a')), { contentType, contentEncoding: 'gzip' }, LIMIT);
    expect(over).toMatchObject({ problem: 'it is compressed (gzip) and larger than 1000 bytes decompressed, so it was not decompressed', tooLarge: true });
    expect(over.text.startsWith('\u001f\u2039')).toBe(true);
  });

  it.each([
    ['a coding the server does not know', 'zstd', latin1, 'it is compressed (zstd) and was not decompressed'],
    ['two codings', 'gzip, br', latin1, 'it is compressed (gzip, br) and was not decompressed'],
    ['a body that is not in its coding', 'gzip', latin1, 'it is not valid gzip, so it was not decompressed'],
    ['a body with bytes after its end', 'deflate', Buffer.concat([deflateSync(latin1), latin1]), 'it is not valid deflate, so it was not decompressed'],
  ])('keeps %s as it came, and says so', async (_what, contentEncoding, bytes, problem) => {
    const answer = await readAnswer(bytes, { contentType: 'text/plain; charset=ISO-8859-1', contentEncoding }, LIMIT);
    expect(answer).toMatchObject({ problem, tooLarge: false });
    expect(answer.text.endsWith('M\u00fcl')).toBe(true);
  });

  it('reads no body as none, whatever its coding', async () => {
    expect(await readAnswer(Buffer.alloc(0), { contentType, contentEncoding: 'gzip' }, LIMIT)).toEqual({ text: '', problem: null, tooLarge: false });
  });

  it('says what it could not read once it is decompressed', async () => {
    expect(await readAnswer(gzipSync(latin1), { contentType: 'text/plain', contentEncoding: 'gzip' }, LIMIT)).toMatchObject({ text: 'M\ufffdl', problem: 'it is not valid utf-8' });
  });
});
