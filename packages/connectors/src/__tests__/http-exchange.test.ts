import * as http from 'node:http';
import * as net from 'node:net';
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { exchange, type OutboundRequest, type SendContext } from '../http-exchange.js';
import type { ConnectorMessage, ConnectorResponse } from '../base.js';
import { freePort } from '../__fixtures__/free-port.js';
import { startPartner, type HttpPartner, type PartnerAnswer } from '../__fixtures__/http-partner.js';
import { makeMockLogger } from '../__fixtures__/mock-logger.js';

const LIMIT = 100_000;
const message: ConnectorMessage = { channelId: 'c1', messageId: 7, metaDataId: 1, content: 'payload', dataType: 'RAW' };
/** Compresses to about a fifth, so its first half decompresses to thousands of characters. */
const TEXT = Array.from({ length: 15_000 }, (_, i) => `${String(i * 7919 % 10_007)},`).join('').slice(0, LIMIT);

let partner: HttpPartner | undefined;

afterEach(async () => {
  await partner?.close();
  partner = undefined;
});

interface Sent {
  readonly response: ConnectorResponse;
  readonly problems: readonly unknown[];
}

async function send(request: Partial<OutboundRequest> = {}, context: Partial<SendContext> = {}): Promise<Sent> {
  const { logger, warnings } = makeMockLogger();
  const response = await exchange(
    { url: new URL('/in', partner?.url ?? 'http://127.0.0.1'), method: 'POST', headers: {}, body: 'MSH|1', tls: { rejectUnauthorized: false }, ...request },
    { message, logger, signal: AbortSignal.timeout(10_000), maxResponseBytes: LIMIT, ...context },
    ({ status, location, content }) => ({ status: 'SENT', content: `${String(status)} ${String(location)} ${content}` }),
  );
  return { response, problems: warnings.map(({ obj }) => obj['problem']) };
}

async function answered(answer: PartnerAnswer | ((res: http.ServerResponse) => void), secure = false): Promise<Sent> {
  partner = await startPartner(answer, { secure });
  return send();
}

const refusal = (status: number, why: string): Sent => ({
  response: {
    status: 'ERROR',
    content: '',
    errorMessage: `HTTP ${String(status)}: the partner received the message, but its answer ${why}. None of the answer was stored, and the message is not sent again.`,
    final: true,
  },
  problems: [],
});
const TOO_LARGE = `is larger than the limit of ${String(LIMIT)} bytes (maxResponseBytes)`;
const damaged = (coding: string): string => `is compressed (${coding}) and is damaged or ends too early`;

describe('CONN-DST-15: an answer that is not stored', () => {
  it.each([
    ['over HTTP', false],
    ['over HTTPS', true],
  ])('is one larger than the limit, %s', async (_how, secure) => {
    expect(await answered({ status: 201, body: Buffer.alloc(LIMIT + 1, 'a') }, secure)).toEqual(refusal(201, TOO_LARGE));
  });

  it('is one larger than the limit once it is decompressed', async () => {
    expect(await answered({ headers: { 'Content-Encoding': 'gzip' }, body: gzipSync(Buffer.alloc(LIMIT + 1, 'a')) })).toEqual(refusal(200, TOO_LARGE));
  });

  it('is not read to its end once it is over the limit', async () => {
    let closing: (finished: boolean) => void = () => undefined;
    const closed = new Promise<boolean>((resolve) => { closing = resolve; });
    const endless = (res: http.ServerResponse): void => {
      res.writeHead(200);
      const write = (): void => { while (!res.destroyed && res.write(Buffer.alloc(16_384))); };
      res.on('drain', write);
      res.on('close', () => { closing(res.writableFinished); });
      write();
    };

    expect(await answered(endless)).toEqual(refusal(200, TOO_LARGE));
    expect(await closed).toBe(false);
  });

  it.each([
    ['gzip', gzipSync(TEXT)],
    ['deflate', deflateSync(TEXT)],
    ['br', brotliCompressSync(TEXT)],
    ['zstd', zstdCompressSync(TEXT)],
    ['deflate', deflateRawSync(TEXT)],
    ['gzip, br', brotliCompressSync(gzipSync(TEXT))],
  ])('is one whose %s data ends too early', async (coding, whole) => {
    const headers = { 'Content-Encoding': coding };
    expect(await answered({ headers, body: whole.subarray(0, whole.length / 2) })).toEqual(refusal(200, damaged(coding)));
    await partner?.close();
    expect(await answered({ headers, body: whole.subarray(0, -1) })).toEqual(refusal(200, damaged(coding)));
  });

  it.each([
    ['is plain text', Buffer.from('OK, stored')],
    ['is damaged near its end', Buffer.concat([gzipSync(TEXT).subarray(0, -8), Buffer.alloc(8, 0xff)])],
    ['has other bytes after its end', Buffer.concat([gzipSync(TEXT), Buffer.from('more')])],
  ])('is one whose gzip data %s', async (_what, body) => {
    expect(await answered({ status: 202, headers: { 'Content-Encoding': 'gzip' }, body })).toEqual(refusal(202, damaged('gzip')));
  });
});

describe('an answer that is stored', () => {
  it('may be as large as the limit', async () => {
    const { response } = await answered({ body: 'a'.repeat(LIMIT) });
    expect(response).toEqual({ status: 'SENT', content: `200 null ${'a'.repeat(LIMIT)}` });
  });

  it.each([
    ['gzip', gzipSync(TEXT)],
    ['x-gzip', gzipSync(TEXT)],
    ['deflate', deflateSync(TEXT)],
    ['deflate', deflateRawSync(TEXT)],
    ['br', brotliCompressSync(TEXT)],
    ['zstd', zstdCompressSync(TEXT)],
    ['deflate, gzip', gzipSync(deflateSync(TEXT))],
  ])('is decompressed from %s', async (coding, body) => {
    expect(await answered({ headers: { 'Content-Encoding': coding }, body })).toEqual({ response: { status: 'SENT', content: `200 null ${TEXT}` }, problems: [] });
  });

  it('is kept as it came, with a warning, when its coding or its charset is not known', async () => {
    expect(await answered({ headers: { 'Content-Encoding': 'gzip, other' }, body: 'as is' }))
      .toEqual({ response: { status: 'SENT', content: '200 null as is' }, problems: ['it is compressed (gzip, other) and was not decompressed'] });
    await partner?.close();
    expect(await answered({ headers: { 'Content-Type': 'text/plain; charset=x-none' }, body: 'as is' }))
      .toEqual({ response: { status: 'SENT', content: '200 null as is' }, problems: ['its charset is not known, so it was read as utf-8'] });
  });

  it('is that of a redirect, which is not followed', async () => {
    const { response } = await answered({ status: 307, headers: { Location: '/moved' }, body: 'moved' });
    expect(response.content).toBe('307 /moved moved');
    expect(partner?.requests).toHaveLength(1);
  });
});

describe('what a partner receives', () => {
  it.each([
    ['HTTP', false, 'gzip, deflate'],
    ['HTTPS', true, 'br, gzip, deflate'],
  ])('is the length and the headers that fetch sent, over %s', async (_how, secure, encodings) => {
    partner = await startPartner({}, { secure });
    await send({ headers: { 'Content-Type': 'text/plain', 'X-Token': ' abc\n' }, body: 'Mül' });

    expect(partner.requests).toEqual([{
      method: 'POST',
      url: '/in',
      body: 'Mül',
      headers: {
        'host': new URL(partner.url).host,
        'connection': 'keep-alive',
        'content-type': 'text/plain',
        'x-token': 'abc',
        'accept': '*/*',
        'accept-language': '*',
        'sec-fetch-mode': 'cors',
        'user-agent': 'node',
        'accept-encoding': encodings,
        'content-length': '4',
      },
    }]);
  });

  it('is a configured header in place of the default one, whatever its case, but never a configured length', async () => {
    partner = await startPartner();
    await send({ headers: { 'user-agent': 'lab', 'ACCEPT': 'text/xml', 'Content-Type': 'text/plain', 'content-type': 'text/xml', 'content-length': '2', 'Transfer-Encoding': 'chunked' }, body: 'whole' });

    expect(partner.requests[0]).toMatchObject({ body: 'whole', headers: { 'user-agent': 'lab', 'accept': 'text/xml', 'content-type': 'text/xml', 'content-length': '5' } });
    expect(partner.requests[0]?.headers).not.toHaveProperty('transfer-encoding');
  });

  // Node gives a DELETE no length by itself, and its body then reads as the start of the next request.
  it.each([
    ['DELETE', 'one', '3'],
    ['DELETE', '', undefined],
    ['GET', undefined, undefined],
    ['POST', '', '0'],
  ])('is a %s with the body %j', async (method, body, length) => {
    partner = await startPartner();
    await send({ method, body });
    await send({ method, body });

    expect(partner.requests.map((request) => [request.method, request.body, request.headers['content-length']])).toEqual(Array(2).fill([method, body ?? '', length]));
  });

  it('is one connection for sends that follow each other', async () => {
    const ports: (number | undefined)[] = [];
    partner = await startPartner((res) => { ports.push(res.socket?.remotePort); res.end(); });
    await send();
    await send();

    expect(ports).toEqual([ports[0], ports[0]]);
  });
});

describe('a send that fails', () => {
  it('says that it took too long', async () => {
    partner = await startPartner(() => undefined);
    await expect(send({}, { signal: AbortSignal.timeout(50) })).rejects.toThrow(/timeout/);
  });

  it('names each address it could not reach', async () => {
    const port = await freePort();
    await expect(send({ url: new URL(`http://localhost:${String(port)}/`) })).rejects.toThrow(/ECONNREFUSED/);
  });

  it.each(['HTTP', 'HTTPS'])('is one whose answer the connection cut short, compressed or not, over %s', async (scheme) => {
    for (const headers of [{ 'Content-Length': '1000' }, { 'Content-Encoding': 'gzip' }]) {
      const cut = (res: http.ServerResponse): void => {
        res.writeHead(200, headers);
        res.write(gzipSync(TEXT).subarray(0, 500), () => { res.socket?.destroy(); });
      };
      await expect(answered(cut, scheme === 'HTTPS')).rejects.toThrow('aborted');
      await partner?.close();
    }
  });

  it('names a header whose value holds a line break, and not its value', async () => {
    partner = await startPartner();
    await expect(send({ headers: { Authorization: 'Bearer hunter2\nline2' } })).rejects.toThrow(/^(?!.*hunter2).*Authorization/s);
    expect(partner.requests).toEqual([]);
  });
});

it('closes an idle connection before a server that keeps one for 5 seconds does', async () => {
  let closing: (idleFor: number) => void = () => undefined;
  const closed = new Promise<number>((resolve) => { closing = resolve; });
  const server = net.createServer((socket) => {
    let answeredAt = 0;
    socket.on('error', () => undefined);
    socket.on('data', () => { answeredAt = performance.now(); socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'); });
    socket.on('close', () => { closing(performance.now() - answeredAt); });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  await send({ url: new URL(`http://127.0.0.1:${String((server.address() as net.AddressInfo).port)}/`) });

  const idleFor = await closed;
  server.close();

  expect(idleFor).toBeGreaterThan(3_000);
  expect(idleFor).toBeLessThan(4_900);
}, 10_000);
