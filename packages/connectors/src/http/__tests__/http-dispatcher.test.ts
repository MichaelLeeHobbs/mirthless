import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { DEFAULT_MAX_BODY_BYTES } from '@galvanigraph/core-models';
import * as http from 'node:http';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import { HttpDispatcher, type HttpDispatcherConfig } from '../http-dispatcher.js';
import { TEST_CERT_PEM, TEST_KEY_PEM } from '../../__fixtures__/tls-certs.js';
import type { ConnectorMessage } from '../../base.js';
import { freePort } from '../../__fixtures__/free-port.js';
import { startPartner } from '../../__fixtures__/http-partner.js';
import { makeMockLogger } from '../../__fixtures__/mock-logger.js';

// New for each test. Node keeps a connection to a port open for the next request, and one to the
// closed server of the test before is reset (#576).
let destPort = 0;
let destHttpsPort = 0;

beforeEach(async () => {
  destPort = await freePort();
  destHttpsPort = await freePort();
});

function makeConfig(overrides?: Partial<HttpDispatcherConfig>): HttpDispatcherConfig {
  return {
    url: `http://127.0.0.1:${String(destPort)}/receive`,
    method: 'POST',
    headers: {},
    contentType: 'text/plain',
    responseTimeout: 5_000,
    maxResponseBytes: DEFAULT_MAX_BODY_BYTES,
    ...overrides,
  };
}

function makeMessage(overrides?: Partial<ConnectorMessage>): ConnectorMessage {
  return {
    channelId: '00000000-0000-0000-0000-000000000001',
    messageId: 1,
    metaDataId: 1,
    content: 'MSH|^~\\&|SENDER',
    dataType: 'HL7V2',
    ...overrides,
  };
}

interface MockServer {
  readonly server: http.Server;
  readonly close: () => Promise<void>;
  readonly requests: Array<{ method: string; url: string; body: string; headers: http.IncomingHttpHeaders }>;
}

function createMockServer(
  port: number,
  handler?: (req: http.IncomingMessage, body: string) => { status: number; body: string },
): MockServer {
  const requests: MockServer['requests'] = [];
  const defaultHandler = (): { status: number; body: string } => ({ status: 200, body: 'OK' });
  const requestHandler = handler ?? defaultHandler;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => { chunks.push(chunk); });
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf-8');
      requests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        body,
        headers: req.headers,
      });
      const result = requestHandler(req, body);
      res.writeHead(result.status, { 'Content-Type': 'text/plain' });
      res.end(result.body);
    });
  });

  server.listen(port, '127.0.0.1');

  return {
    server,
    close: () => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }),
    requests,
  };
}

/** Self-signed test cert: CN=localhost, SAN 127.0.0.1. */
function createMockHttpsServer(port: number): { server: https.Server; close: () => Promise<void> } {
  const server = https.createServer(
    { cert: TEST_CERT_PEM, key: TEST_KEY_PEM },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('SECURE-OK');
      });
    },
  );
  server.listen(port, '127.0.0.1');
  return {
    server,
    close: () => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }),
  };
}

let dispatcher: HttpDispatcher | null = null;
let mockServer: MockServer | null = null;
let mockHttpsServer: { server: https.Server; close: () => Promise<void> } | null = null;

afterEach(async () => {
  if (dispatcher) {
    await dispatcher.onStop();
    await dispatcher.onUndeploy();
    dispatcher = null;
  }
  if (mockServer) {
    await mockServer.close();
    mockServer = null;
  }
  if (mockHttpsServer) {
    await mockHttpsServer.close();
    mockHttpsServer = null;
  }
});

describe('HttpDispatcher', () => {
  it('validates missing URL on deploy', async () => {
    dispatcher = new HttpDispatcher(makeConfig({ url: '' }));
    const result = await dispatcher.onDeploy();

    expect(result.ok).toBe(false);
  });

  it('validates invalid URL on deploy', async () => {
    dispatcher = new HttpDispatcher(makeConfig({ url: 'not-a-url' }));
    const result = await dispatcher.onDeploy();

    expect(result.ok).toBe(false);
  });

  it('validates invalid method on deploy', async () => {
    dispatcher = new HttpDispatcher(makeConfig({ method: 'INVALID' }));
    const result = await dispatcher.onDeploy();

    expect(result.ok).toBe(false);
  });

  it('deploys with valid config', async () => {
    dispatcher = new HttpDispatcher(makeConfig());
    const result = await dispatcher.onDeploy();

    expect(result.ok).toBe(true);
  });

  it('sends message and receives response', async () => {
    mockServer = createMockServer(destPort);
    await new Promise<void>((resolve) => {
      mockServer!.server.once('listening', resolve);
    });

    dispatcher = new HttpDispatcher(makeConfig());
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('SENT');
    expect(result.value.content).toBe('OK');
  });

  it('returns ERROR for non-2xx response', async () => {
    mockServer = createMockServer(destPort, () => ({ status: 500, body: 'Server Error' }));
    await new Promise<void>((resolve) => {
      mockServer!.server.once('listening', resolve);
    });

    dispatcher = new HttpDispatcher(makeConfig());
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('ERROR');
    expect(result.value.content).toBe('Server Error');
    expect(result.value.errorMessage).toBe('HTTP 500');
  });

  it('sends correct content and headers', async () => {
    mockServer = createMockServer(destPort);
    await new Promise<void>((resolve) => {
      mockServer!.server.once('listening', resolve);
    });

    dispatcher = new HttpDispatcher(makeConfig({
      contentType: 'application/json',
      headers: { 'X-Custom': 'test-value' },
    }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    await dispatcher.send(
      makeMessage({ content: '{"msg":"hello"}' }),
      AbortSignal.timeout(5_000),
    );

    expect(mockServer.requests).toHaveLength(1);
    const req = mockServer.requests[0]!;
    expect(req.body).toBe('{"msg":"hello"}');
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.headers['x-custom']).toBe('test-value');
  });

  it('sends with custom method (PUT)', async () => {
    mockServer = createMockServer(destPort);
    await new Promise<void>((resolve) => {
      mockServer!.server.once('listening', resolve);
    });

    dispatcher = new HttpDispatcher(makeConfig({ method: 'PUT' }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(mockServer.requests[0]!.method).toBe('PUT');
  });

  it('errors when dispatcher not started', async () => {
    dispatcher = new HttpDispatcher(makeConfig());

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(false);
  });

  it('errors when signal is already aborted', async () => {
    mockServer = createMockServer(destPort);
    await new Promise<void>((resolve) => {
      mockServer!.server.once('listening', resolve);
    });

    dispatcher = new HttpDispatcher(makeConfig());
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const controller = new AbortController();
    controller.abort();

    const result = await dispatcher.send(makeMessage(), controller.signal);

    expect(result.ok).toBe(false);
  });

  it('captures response body', async () => {
    mockServer = createMockServer(destPort, () => ({ status: 200, body: 'Response payload here' }));
    await new Promise<void>((resolve) => {
      mockServer!.server.once('listening', resolve);
    });

    dispatcher = new HttpDispatcher(makeConfig());
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.content).toBe('Response payload here');
  });

  const httpsUrl = (): string => `https://127.0.0.1:${String(destHttpsPort)}/receive`;

  async function startHttpsServer(): Promise<void> {
    mockHttpsServer = createMockHttpsServer(destHttpsPort);
    await new Promise<void>((resolve) => {
      mockHttpsServer!.server.once('listening', resolve);
    });
  }

  it('sends over HTTPS when the server CA is trusted via tls.ca', async () => {
    await startHttpsServer();

    dispatcher = new HttpDispatcher(makeConfig({
      url: httpsUrl(),
      tls: { ca: TEST_CERT_PEM },
    }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('SENT');
    expect(result.value.content).toBe('SECURE-OK');
  });

  it('accepts a self-signed cert when rejectUnauthorized is false (no CA)', async () => {
    await startHttpsServer();

    dispatcher = new HttpDispatcher(makeConfig({
      url: httpsUrl(),
      tls: { rejectUnauthorized: false },
    }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('SENT');
    expect(result.value.content).toBe('SECURE-OK');
  });

  it('reads an answer in the charset it declares, over HTTPS too (#415)', async () => {
    mockHttpsServer = {
      server: https.createServer({ cert: TEST_CERT_PEM, key: TEST_KEY_PEM }, (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=ISO-8859-1' });
        res.end(Buffer.from([0x4d, 0xfc, 0x6c]));
      }),
      close: () => new Promise<void>((resolve) => { mockHttpsServer!.server.close(() => { resolve(); }); }),
    };
    await new Promise<void>((resolve) => { mockHttpsServer!.server.listen(destHttpsPort, '127.0.0.1', () => { resolve(); }); });
    dispatcher = new HttpDispatcher(makeConfig({ url: httpsUrl(), tls: { rejectUnauthorized: false } }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.value).toEqual({ status: 'SENT', content: 'M\u00fcl' });
  });

  it.each([
    ['an answer over maxResponseBytes', {}, 'x'.repeat(11), 'is larger than the limit of 10 bytes'],
    ['an answer that is not valid in its coding', { 'Content-Encoding': 'gzip' }, 'plain', 'is damaged or ends too early'],
  ])('CONN-DST-15: ends in an ERROR that no queue retries for %s, and stores none of it', async (_what, headers, body, why) => {
    const partner = await startPartner({ status: 201, headers, body });
    dispatcher = new HttpDispatcher(makeConfig({ url: partner.url, maxResponseBytes: 10 }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));
    await partner.close();

    expect(result.value).toEqual({ status: 'ERROR', content: '', final: true, answered: true, errorMessage: expect.stringContaining(why) });
    expect(result.ok && result.value.errorMessage).toMatch(/^HTTP 201: the partner received the message/);
  });

  it.each([
    ['503', {}, 'x'.repeat(11), 'HTTP 503. The answer is larger than the limit of 10 bytes (maxResponseBytes), and none of it was stored.'],
    ['503', { 'Content-Encoding': 'gzip' }, 'plain', 'HTTP 503. The answer is compressed (gzip) and is damaged or ends too early, and none of it was stored.'],
    ['302', {}, 'x'.repeat(11), 'HTTP 302: the server redirected to /login. Redirects are not followed; set the destination URL to the final address. The answer is larger than the limit of 10 bytes (maxResponseBytes), and none of it was stored.'],
  ])('CONN-DST-15: leaves a message refused with %s to the queue when its answer is not stored', async (status, headers, body, errorMessage) => {
    const partner = await startPartner({ status: Number(status), headers: { Location: '/login', ...headers }, body });
    dispatcher = new HttpDispatcher(makeConfig({ url: partner.url, maxResponseBytes: 10 }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));
    await partner.close();

    expect(result.value).toEqual({ status: 'ERROR', content: '', answered: true, errorMessage });
  });

  it.each([
    ['without a body as the partner\'s answer', '', { answered: true }],
    ['with a body by that body alone', 'down', {}],
  ])('CONN-DST-18: gives a refusal %s (#763)', async (_what, body, answered) => {
    const partner = await startPartner({ status: 500, body });
    dispatcher = new HttpDispatcher(makeConfig({ url: partner.url }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));
    await partner.close();

    expect(result.value).toEqual({ status: 'ERROR', content: body, errorMessage: 'HTTP 500', ...answered });
  });

  it.each(['HTTP', 'HTTPS'] as const)('CONN-DST-14: does not count a message as sent when the connection drops in an answer of success, over %s (#562)', async (scheme) => {
    const cutShort = (_req: http.IncomingMessage, res: http.ServerResponse): void => {
      res.writeHead(200, { 'Content-Length': '100' });
      res.write('MSA|AA', () => { res.socket?.destroy(); });
    };
    const secure = scheme === 'HTTPS';
    const server = secure ? https.createServer({ cert: TEST_CERT_PEM, key: TEST_KEY_PEM }, cutShort) : http.createServer(cutShort);
    mockServer = { server, requests: [], close: () => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }) };
    await new Promise<void>((resolve) => { server.listen(secure ? destHttpsPort : destPort, '127.0.0.1', () => { resolve(); }); });
    dispatcher = new HttpDispatcher(makeConfig(secure ? { url: httpsUrl(), tls: { rejectUnauthorized: false } } : {}));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result).toMatchObject({ ok: false, error: { message: 'aborted' } });
  });

  it('rejects a self-signed HTTPS server when no TLS options are provided', async () => {
    await startHttpsServer();

    dispatcher = new HttpDispatcher(makeConfig({ url: httpsUrl() }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(false);
  });

  it('fails a send with a client certificate to a server whose own is not trusted', async () => {
    await startHttpsServer();

    dispatcher = new HttpDispatcher(makeConfig({
      url: httpsUrl(),
      tls: { cert: TEST_CERT_PEM, key: TEST_KEY_PEM, rejectUnauthorized: true },
    }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(false);
  });

  it('sends the request body over HTTPS for non-GET methods', async () => {
    let received = '';
    mockHttpsServer = {
      server: https.createServer({ cert: TEST_CERT_PEM, key: TEST_KEY_PEM }, (req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => { chunks.push(c); });
        req.on('end', () => {
          received = Buffer.concat(chunks).toString('utf-8');
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('OK');
        });
      }),
      close: () => new Promise<void>((resolve) => { mockHttpsServer!.server.close(() => { resolve(); }); }),
    };
    mockHttpsServer.server.listen(destHttpsPort, '127.0.0.1');
    await new Promise<void>((resolve) => { mockHttpsServer!.server.once('listening', resolve); });

    dispatcher = new HttpDispatcher(makeConfig({
      url: httpsUrl(),
      tls: { ca: TEST_CERT_PEM },
    }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    await dispatcher.send(makeMessage({ content: 'PAYLOAD-42' }), AbortSignal.timeout(5_000));

    expect(received).toBe('PAYLOAD-42');
  });
});

it('ends a send to a partner that does not answer within responseTimeout', async () => {
  const silent = await startPartner(() => undefined);
  dispatcher = new HttpDispatcher(makeConfig({ url: silent.url, responseTimeout: 100 }));
  await dispatcher.onStart();

  const result = await dispatcher.send(makeMessage(), new AbortController().signal);
  await silent.close();

  expect(result.error?.message).toMatch(/timeout/);
});

describe('HttpDispatcher per-message values, parameters and Basic auth', () => {
  it('fills the URL, parameters and headers from the message variables and sends Basic credentials', async () => {
    mockServer = createMockServer(destPort);
    dispatcher = new HttpDispatcher(makeConfig({
      url: `http://127.0.0.1:${String(destPort)}/orders/\${accession}`,
      method: 'PUT',
      parameters: { site: '${site}', fixed: 'a b' },
      headers: { 'X-Site': '${site}' },
      basicAuth: { username: 'mirth', password: 's3cret' },
    }));
    expect((await dispatcher.onDeploy()).ok).toBe(true);
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage({ variables: { accession: 'ACC1', site: 'NORTH' } }), AbortSignal.timeout(5_000));

    expect(result.ok && result.value.status).toBe('SENT');
    const req = mockServer.requests[0]!;
    expect(req.method).toBe('PUT');
    expect(req.url).toBe('/orders/ACC1?site=NORTH&fixed=a+b');
    expect(req.headers['x-site']).toBe('NORTH');
    expect(req.headers['authorization']).toBe(`Basic ${Buffer.from('mirth:s3cret').toString('base64')}`);
  });

  it.each([
    ['its path', '/orders/${site}', {}],
    ['the query of its URL', '/orders?site=${site}', {}],
    ['a query parameter', '/orders', { site: '${site}' }],
  ])('sends nothing, now or later, when %s names a variable the message does not have', async (_where, pathname, parameters) => {
    mockServer = createMockServer(destPort);
    dispatcher = new HttpDispatcher(makeConfig({ url: `http://127.0.0.1:${String(destPort)}${pathname}`, parameters }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage({ variables: { other: 'x' } }), AbortSignal.timeout(5_000));

    expect(result.ok && result.value).toEqual({
      status: 'ERROR', content: '', final: true, errorMessage: 'The message has no value for ${site}, which decides where it goes; nothing was sent',
    });
    expect(mockServer.requests).toHaveLength(0);
  });

  it('keeps a value in the part of the URL it was put in, and leaves a header the message cannot fill as written', async () => {
    mockServer = createMockServer(destPort);
    dispatcher = new HttpDispatcher(makeConfig({
      url: `http://127.0.0.1:${String(destPort)}/orders/${'${id}'}/lines?by=${'${id}'}`, headers: { 'X-Site': '${site}' },
    }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage({ variables: { id: 'A/1?x#y' } }), AbortSignal.timeout(5_000));

    expect(result.ok && result.value.status).toBe('SENT');
    expect(mockServer.requests[0]!.url).toBe('/orders/A%2F1%3Fx%23y/lines?by=A%2F1%3Fx%23y');
    expect(mockServer.requests[0]!.headers['x-site']).toBe('${site}');
  });
});

describe('HttpDispatcher URL credentials', () => {
  const withCredentials = (scheme: string, port: number): string => `${scheme}://svc:hunter2@127.0.0.1:${String(port)}/receive`;

  it.each([
    ['its URL', withCredentials('http', 0), {}],
    ['a message variable', 'http://${login}@127.0.0.1:0/receive', { login: 'svc:hunter2' }],
  ])('signs in with those in %s', async (_where, url, variables) => {
    mockServer = createMockServer(destPort);
    dispatcher = new HttpDispatcher(makeConfig({ url: url.replace(':0/', `:${String(destPort)}/`) }));
    expect((await dispatcher.onDeploy()).ok).toBe(true);
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage({ variables }), AbortSignal.timeout(5_000));

    expect(result.ok && result.value.status).toBe('SENT');
    expect(mockServer.requests[0]?.headers.authorization).toBe(`Basic ${Buffer.from('svc:hunter2').toString('base64')}`);
  });

  it('names a header whose value holds a line break, and not its value', async () => {
    mockServer = createMockServer(destPort);
    dispatcher = new HttpDispatcher(makeConfig({ headers: { Authorization: 'Bearer hunter2\nline2' } }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toMatch(/^(?!.*hunter2).*Authorization/s);
  });

  it('sends a header value without the line break at its end', async () => {
    mockServer = createMockServer(destPort);
    dispatcher = new HttpDispatcher(makeConfig({ headers: { 'X-Token': 'abc\n' } }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok && result.value.status).toBe('SENT');
    expect(mockServer.requests[0]!.headers['x-token']).toBe('abc');
  });

  it('does not quote a URL that is not one', async () => {
    dispatcher = new HttpDispatcher(makeConfig({ url: 'https://svc:hun/ter2@host.example/' }));
    const result = await dispatcher.onDeploy();

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).not.toMatch(/hun|ter2/);
  });

  it('does not send over HTTP what is set to go over HTTPS', async () => {
    mockServer = createMockServer(destPort);
    dispatcher = new HttpDispatcher(makeConfig({ url: withCredentials('http', destPort), scheme: 'HTTPS' }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok || result.error.message).toBe('The mode is HTTPS, so the URL must start with https://');
    expect(mockServer.requests).toEqual([]);
  });

  it('signs in with those in its URL over HTTPS too', async () => {
    let authorization: string | undefined;
    const server = https.createServer({ cert: TEST_CERT_PEM, key: TEST_KEY_PEM }, (req, res) => {
      authorization = req.headers.authorization;
      res.writeHead(200);
      res.end('OK');
    });
    server.listen(destHttpsPort, '127.0.0.1');
    mockHttpsServer = { server, close: () => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }) };
    dispatcher = new HttpDispatcher(makeConfig({ url: withCredentials('https', destHttpsPort), scheme: 'HTTPS', tls: { rejectUnauthorized: false } }));
    expect((await dispatcher.onDeploy()).ok).toBe(true);
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok && result.value.status).toBe('SENT');
    expect(authorization).toBe(`Basic ${Buffer.from('svc:hunter2').toString('base64')}`);
  });
});

describe('HttpDispatcher redirects', () => {
  function createRedirectingServer(port: number, status: number): MockServer {
    const requests: MockServer['requests'] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      req.on('end', () => {
        requests.push({ method: req.method ?? '', url: req.url ?? '', body: Buffer.concat(chunks).toString('utf-8'), headers: req.headers });
        if (req.url === '/login') { res.writeHead(200); res.end('<html>Please sign in</html>'); return; }
        res.writeHead(status, { Location: '/login' });
        res.end();
      });
    });
    server.listen(port, '127.0.0.1');
    return { server, requests, close: () => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }) };
  }

  it.each([301, 302, 303, 307, 308])('reports a %i redirect as an error and does not follow it', async (status) => {
    mockServer = createRedirectingServer(destPort, status);
    dispatcher = new HttpDispatcher(makeConfig({ url: `http://127.0.0.1:${String(destPort)}/receive` }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('ERROR');
    expect(result.value.errorMessage).toContain(`HTTP ${String(status)}`);
    expect(result.value.errorMessage).toContain('/login');
    expect(mockServer.requests.map((r) => r.url)).toEqual(['/receive']);
  });

  it('reports a redirect as an error on the HTTPS path too', async () => {
    const server = https.createServer({ cert: TEST_CERT_PEM, key: TEST_KEY_PEM }, (_req, res) => {
      res.writeHead(302, { Location: 'https://elsewhere.example/login' });
      res.end();
    });
    server.listen(destHttpsPort, '127.0.0.1');
    mockHttpsServer = { server, close: () => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }) };
    dispatcher = new HttpDispatcher(makeConfig({
      url: `https://127.0.0.1:${String(destHttpsPort)}/receive`, scheme: 'HTTPS', tls: { rejectUnauthorized: false },
    }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok && result.value.status).toBe('ERROR');
    expect(result.ok && result.value.errorMessage).toContain('https://elsewhere.example/login');
  });
});

describe('HttpDispatcher answer charset (#415)', () => {
  let server: http.Server | null = null;

  afterEach(async () => {
    await new Promise((resolve) => { if (server) server.close(resolve); else resolve(null); });
    server = null;
  });

  async function answering(status: number, contentType: string | undefined, body: Buffer): Promise<string> {
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(status, contentType === undefined ? {} : { 'Content-Type': contentType });
        res.end(body);
      });
    });
    await new Promise<void>((resolve) => { server!.listen(0, '127.0.0.1', resolve); });
    return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/receive`;
  }

  it.each([
    ['text/plain; charset=ISO-8859-1', [0x4d, 0xfc, 0x6c], 'Mül'],
    ['text/plain; charset=windows-1252', [0x93, 0x41, 0x94], '“A”'],
    ['text/plain', [...Buffer.from('Mül')], 'Mül'],
    [undefined, [...Buffer.from('Mül')], 'Mül'],
  ])('reads an answer sent as %s', async (contentType, bytes, text) => {
    const { logger, warnings } = makeMockLogger();
    dispatcher = new HttpDispatcher(makeConfig({ url: await answering(200, contentType, Buffer.from(bytes)) }), logger);
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.value).toEqual({ status: 'SENT', content: text });
    expect(warnings).toEqual([]);
  });

  it('reads a refusal in its charset too', async () => {
    dispatcher = new HttpDispatcher(makeConfig({ url: await answering(422, 'text/plain; charset=ISO-8859-1', Buffer.from([0xfc])) }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.value).toEqual({ status: 'ERROR', content: 'ü', errorMessage: 'HTTP 422' });
  });

  it.each([
    [200, { status: 'SENT' }],
    [422, { status: 'ERROR', errorMessage: 'HTTP 422' }],
  ])('CONN-DST-17: an answer it cannot read changes nothing about HTTP %i, is flagged, and is logged without its content', async (status, outcome) => {
    const { logger, warnings } = makeMockLogger();
    dispatcher = new HttpDispatcher(makeConfig({ url: await answering(status, 'text/plain', Buffer.from([0x4d, 0xfc, 0x6c])) }), logger);
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.value).toEqual({ ...outcome, content: 'M�l', charsetError: 'The answer could not be read as it was sent: it is not valid utf-8. Bytes that could not be read are U+FFFD.' });
    expect(warnings).toEqual([{
      obj: { channelId: makeMessage().channelId, messageId: 1, metaDataId: 1, status, contentType: 'text/plain', problem: 'it is not valid utf-8' },
      msg: expect.stringContaining('U+FFFD') as string,
    }]);
  });
});
