// DNS is mocked (external boundary) so names resolve to chosen addresses. The
// transport tests talk to a real local HTTP server; for those, the address policy
// is narrowed to 10.0.0.0/8 so loopback is reachable without weakening the
// production policy, which is tested on its own in the engine package.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';

const resolveTo = vi.hoisted(() => ({ address: '127.0.0.1', family: 4 }));
const policy = vi.hoisted(() => ({ narrow: false }));

vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>();
  return {
    ...actual,
    lookup: (_host: string, _opts: unknown, cb: (e: Error | null, a: Array<{ address: string; family: number }>) => void) => {
      cb(null, [{ ...resolveTo }]);
    },
  };
});

vi.mock('@galvanigraph/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@galvanigraph/engine')>();
  return {
    ...actual,
    isBlockedAddress: (a: string) => (policy.narrow ? a.startsWith('10.') : actual.isBlockedAddress(a)),
    isBlockedHostname: (h: string) => (policy.narrow ? false : actual.isBlockedHostname(h)),
  };
});

const { safeHttpFetch, MAX_RESPONSE_BYTES } = await import('../safe-http-fetch.js');
const { default: logger } = await import('../logger.js');

let server: http.Server;
let port = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { location: 'http://169.254.169.254/' }); res.end(); return; }
    if (req.url === '/twice') { res.writeHead(200, ['Set-Cookie', 'a=1; Expires=Wed, 23 Dec 2026 10:00:00 GMT', 'Set-Cookie', 'b=2', 'ETag', '"1"', 'ETag', '"2"', 'X-Site', 'East, North']); res.end(); return; }
    if (req.url === '/huge') { res.writeHead(200); res.end(Buffer.alloc(MAX_RESPONSE_BYTES + 1, 'a')); return; }
    if (req.url === '/latin1') { res.writeHead(200, { 'content-type': 'text/plain; charset=ISO-8859-1' }); res.end(Buffer.from([0x4d, 0xfc, 0x6c])); return; }
    if (req.url === '/undeclared') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(Buffer.from([0x4d, 0xfc, 0x6c])); return; }
    if (req.url === '/unknown-charset') { res.writeHead(200, { 'content-type': 'text/plain; charset=x-nobody' }); res.end('Mul'); return; }
    if (req.url === '/unknown-coding') { res.writeHead(200, { 'content-encoding': 'compress' }); res.end('Mul'); return; }
    if (req.url === '/gzip') { res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' }); res.end(gzipSync('M\u00fcl')); return; }
    if (req.url === '/huge-gzip') { res.writeHead(200, { 'content-encoding': 'gzip' }); res.end(gzipSync(Buffer.alloc(MAX_RESPONSE_BYTES + 1, 'a'))); return; }
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => {
      res.writeHead(201, { 'content-type': 'text/plain', 'x-echo-method': req.method ?? '' });
      res.end(`${req.headers['x-api-key'] ?? ''}|${body}`);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  vi.restoreAllMocks();
  policy.narrow = false;
  resolveTo.address = '127.0.0.1';
});

describe('safeHttpFetch — policy', () => {
  it.each(['http://[::1]/', 'http://[::ffff:a9fe:a9fe]/', 'http://localhost./', 'http://169.254.169.254/latest'])(
    'refuses %s before connecting', async (url) => {
      await expect(safeHttpFetch(url, {})).rejects.toThrow(/SSRF blocked/);
    },
  );

  it('reaches a private host the administrator has allowed, and only that host', async () => {
    const res = await safeHttpFetch(`http://127.0.0.1:${String(port)}/ok`, { method: 'POST', body: 'hi' }, ['127.0.0.1']);
    expect(res.status).toBe(201);
    await expect(safeHttpFetch(`http://127.0.0.2:${String(port)}/ok`, {}, ['127.0.0.1'])).rejects.toThrow(/SSRF blocked/);
  });

  it('does not follow a redirect from an allowed host', async () => {
    const res = await safeHttpFetch(`http://127.0.0.1:${String(port)}/redirect`, {}, ['127.0.0.1']);
    expect(res.status).toBe(302);
  });

  it('refuses a DNS name that resolves to a private address', async () => {
    resolveTo.address = '10.0.0.5';
    await expect(safeHttpFetch('http://internal.example/', {})).rejects.toThrow(/resolves to a disallowed address/);
  });

  it('refuses a DNS name that resolves to the metadata address', async () => {
    resolveTo.address = '169.254.169.254';
    await expect(safeHttpFetch('http://metadata.google.internal/', {})).rejects.toThrow(/disallowed address/);
  });

  it('refuses non-http protocols', async () => {
    await expect(safeHttpFetch('file:///etc/passwd', {})).rejects.toThrow(/only supports http/);
  });
});

describe('safeHttpFetch — transport', () => {
  beforeEach(() => { policy.narrow = true; });

  it('forwards method, headers and body and maps the response', async () => {
    const res = await safeHttpFetch(`http://api.test:${String(port)}/x`, {
      method: 'POST', headers: { 'x-api-key': 'k' }, body: '{"a":1}',
    });
    expect(res.status).toBe(201);
    expect(res.headers['x-echo-method']).toBe('POST');
    expect(res.body).toBe('k|{"a":1}');
  });

  it('reads the body in the charset the answer declares (#415)', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const res = await safeHttpFetch(`http://api.test:${String(port)}/latin1`, {});
    expect(res.body).toBe('M\u00fcl');
    expect(res).not.toHaveProperty('charsetError');
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs a body it cannot read, with the host and never the body or the path (#415)', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const res = await safeHttpFetch(`http://api.test:${String(port)}/undeclared`, {});
    expect(res.body).toBe('M\ufffdl');
    expect(warn.mock.calls).toEqual([[
      { host: `api.test:${String(port)}`, status: 200, contentType: 'text/plain', problem: 'it is not valid utf-8' },
      expect.stringContaining('U+FFFD'),
    ]]);
  });

  it.each([
    ['/undeclared', 'M\ufffdl', 'it is not valid utf-8'],
    ['/unknown-charset', 'Mul', 'its charset is not known, so it was read as utf-8'],
    ['/unknown-coding', 'Mul', 'it is compressed (compress) and was not decompressed'],
  ])('SCR-API-13: tells the script why it could not read the body of %s as it was sent, without the body (#758)', async (path, body, problem) => {
    const res = await safeHttpFetch(`http://api.test:${String(port)}${path}`, {});
    expect(res).toMatchObject({ status: 200, body, charsetError: `The answer could not be read as it was sent: ${problem}. Bytes that could not be read are U+FFFD.` });
  });

  it('SCR-API-15: gives a header that came more than once as a list and one that came once as text, cookies too (#861)', async () => {
    const { headers } = await safeHttpFetch(`http://api.test:${String(port)}/twice`, {});
    expect(headers).toMatchObject({
      'set-cookie': ['a=1; Expires=Wed, 23 Dec 2026 10:00:00 GMT', 'b=2'],
      etag: ['"1"', '"2"'],
      'x-site': 'East, North',
    });
  });

  it('returns a redirect to the script instead of following it', async () => {
    const res = await safeHttpFetch(`http://api.test:${String(port)}/redirect`, {});
    expect(res.status).toBe(302);
    expect(res.headers['location']).toBe('http://169.254.169.254/');
  });

  it('decompresses the body (#441)', async () => {
    expect((await safeHttpFetch(`http://api.test:${String(port)}/gzip`, {})).body).toBe('M\u00fcl');
  });

  it.each(['/huge', '/huge-gzip'])('fails when the response exceeds the size cap: %s', async (path) => {
    await expect(safeHttpFetch(`http://api.test:${String(port)}${path}`, {})).rejects.toThrow(`httpFetch response exceeds ${String(MAX_RESPONSE_BYTES)} bytes`);
  });
});
