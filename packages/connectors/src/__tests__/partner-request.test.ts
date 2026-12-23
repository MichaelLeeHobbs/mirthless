import * as http from 'node:http';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { askPartner, type PartnerRequest } from '../partner-request.js';
import { TEST_CERT_PEM, TEST_KEY_PEM } from '../__fixtures__/tls-certs.js';

const never = new AbortController().signal;
let server: http.Server | null = null;

afterEach(async () => {
  vi.unstubAllGlobals();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => { if (server) server.close(() => { resolve(); }); else resolve(); });
  server = null;
});

interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }

async function partner(answer: (res: http.ServerResponse) => void, secure = false): Promise<{ readonly url: URL; readonly seen: Seen[] }> {
  const seen: Seen[] = [];
  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => { chunks.push(chunk); });
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      answer(res);
    });
  };
  const listening = secure ? https.createServer({ cert: TEST_CERT_PEM, key: TEST_KEY_PEM }, handler) : http.createServer(handler);
  server = listening;
  await new Promise<void>((resolve) => { listening.listen(0, '127.0.0.1', resolve); });
  const { port } = listening.address() as AddressInfo;
  return { url: new URL(`${secure ? 'https' : 'http'}://127.0.0.1:${String(port)}/in?a=1`), seen };
}

const post = (url: URL, over: Partial<PartnerRequest> = {}): PartnerRequest =>
  ({ url, method: 'POST', headers: { 'Content-Type': 'text/plain', 'X-Site': 'A' }, body: 'M\u00fcller', timeoutMs: 5_000, ...over });

describe('a request to a partner', () => {
  it('that may wait longer than fetch does not go through fetch, which gives up after 5 minutes', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('fetch failed'))));
    const { url } = await partner((res) => { res.end('late'); });

    await expect(askPartner(post(url, { timeoutMs: 300_000 }), never)).rejects.toThrow('fetch failed');
    const answer = await askPartner(post(url, { timeoutMs: 300_001 }), never);

    expect(Buffer.from(answer.bytes).toString()).toBe('late');
  });

  it.each([['a short', 5_000], ['a long', 600_000]])('with %s wait sends the same request and reads the same answer', async (_what, timeoutMs) => {
    const { url, seen } = await partner((res) => { res.writeHead(302, { Location: '/login', 'Content-Type': 'text/html' }); res.end('moved'); });

    const answer = await askPartner(post(url, { timeoutMs }), never);

    expect(answer).toMatchObject({ status: 302, contentType: 'text/html', location: '/login' });
    expect(Buffer.from(answer.bytes).toString()).toBe('moved');
    expect(seen).toMatchObject([{ method: 'POST', url: '/in?a=1', body: 'M\u00fcller', headers: { 'content-type': 'text/plain', 'x-site': 'A', 'content-length': '7' } }]);
  });

  it('with a long wait and no body is a GET', async () => {
    const { url, seen } = await partner((res) => { res.end('ok'); });
    expect((await askPartner(post(url, { method: 'GET', body: undefined, timeoutMs: 600_000 }), never)).location).toBeNull();
    expect(seen).toMatchObject([{ method: 'GET', body: '' }]);
  });

  it('with a long wait trusts no certificate that is not known', async () => {
    const { url } = await partner((res) => { res.end('ok'); }, true);
    await expect(askPartner(post(url, { timeoutMs: 600_000 }), never)).rejects.toThrow(/self-signed/);
    expect((await askPartner(post(url, { timeoutMs: 600_000, tls: { ca: TEST_CERT_PEM } }), never)).status).toBe(200);
  });

  it.each([['fetch', undefined], ['node', { ca: TEST_CERT_PEM }]])('over %s says that its time was up', async (_client, tls) => {
    const { url } = await partner(() => undefined, tls !== undefined);
    await expect(askPartner(post(url, { timeoutMs: 100, tls }), never)).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('with a long wait ends when it is told to, also while the answer arrives', async () => {
    const halt = new AbortController();
    const { url } = await partner((res) => { res.write('first part', () => { halt.abort(new Error('halted')); }); });
    await expect(askPartner(post(url, { timeoutMs: 600_000 }), halt.signal)).rejects.toThrow('halted');
  });
});
