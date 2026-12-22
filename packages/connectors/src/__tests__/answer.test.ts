import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { afterEach, describe, it, expect } from 'vitest';
import { fetchedAnswer, readAnswer } from '../answer.js';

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

describe('fetchedAnswer (#562)', () => {
  let server: http.Server | undefined;

  afterEach(async () => {
    const running = server;
    server = undefined;
    running?.closeAllConnections();
    await new Promise<void>((resolve) => { if (running) running.close(() => { resolve(); }); else resolve(); });
  });

  async function fetched(contentEncoding: string, answer: (res: http.ServerResponse) => void, length?: number): Promise<{ text: string; problem: string | undefined }> {
    const created = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Encoding': contentEncoding, ...(length === undefined ? {} : { 'Content-Length': length }) });
      answer(res);
    });
    const { bytes, problem } = await fetchedFrom(created);
    return { text: Buffer.from(bytes).toString(), problem };
  }

  async function fetchedFrom(created: http.Server): ReturnType<typeof fetchedAnswer> {
    server = created;
    await new Promise<void>((resolve) => { created.listen(0, '127.0.0.1', resolve); });
    return fetchedAnswer(await fetch(`http://127.0.0.1:${String((created.address() as AddressInfo).port)}/`));
  }

  const long = Array.from({ length: 60_000 }, (_, i) => `${String(i * 7919 % 10_007)},`).join('');
  const compressed = gzipSync(long);
  const half = compressed.subarray(0, compressed.length / 2);

  it('gives the decompressed body and no problem', async () => {
    expect(await fetched('gzip', (res) => { res.end(compressed); })).toEqual({ text: long, problem: undefined });
  });

  it.each(['gzip', 'deflate', 'br', 'zstd'])('gives nothing for plain text that says it is %s, and says so', async (coding) => {
    expect(await fetched(coding, (res) => { res.end('OK, stored'); }))
      .toEqual({ text: '', problem: `it is not valid ${coding}, so only what could be decompressed was kept` });
  });

  it('gives what came before the damage', async () => {
    const damaged = Buffer.from(compressed);
    damaged.fill(0xff, damaged.length - 8);

    const { text, problem } = await fetched('gzip', (res) => { res.end(damaged); });

    expect(text.length).toBeGreaterThan(0);
    expect(long.startsWith(text)).toBe(true);
    expect(problem).toBe('it is not valid gzip, so only what could be decompressed was kept');
  });

  it.each([
    ['with its length given', compressed.length],
    ['in chunks', undefined],
  ])('throws when the connection drops in a body sent %s', async (_what, length) => {
    const cut = (res: http.ServerResponse): void => { res.write(half, () => { res.socket?.destroy(); }); };

    await expect(fetched('gzip', cut, length)).rejects.toThrow('terminated');
  });

  // Node 26 throws for it, and 24.13 ends it without an error.
  it('does not call a zstd body invalid that the connection cut short, when only its close marks the end', async () => {
    const body = zstdCompressSync(long);
    const created = http.createServer((_req, res) => {
      res.removeHeader('Transfer-Encoding');
      res.writeHead(200, { 'Content-Encoding': 'zstd' });
      res.end(body.subarray(0, body.length / 2));
    });
    const problem = await fetchedFrom(created).then((answer) => answer.problem, () => undefined);

    expect(problem).toBeUndefined();
  });
});
