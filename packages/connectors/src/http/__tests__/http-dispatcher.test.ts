import { describe, it, expect, afterEach } from 'vitest';
import { DEFAULT_MAX_BODY_BYTES } from '@galvanigraph/core-models';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpDispatcher, type HttpDispatcherConfig } from '../http-dispatcher.js';
import { TEST_CERT_PEM, TEST_KEY_PEM } from '../../__fixtures__/tls-certs.js';
import type { ConnectorMessage } from '../../base.js';
import { startPartner, type HttpPartner } from '../../__fixtures__/http-partner.js';
import { makeMockLogger } from '../../__fixtures__/mock-logger.js';

function makeConfig(overrides?: Partial<HttpDispatcherConfig>): HttpDispatcherConfig {
  return {
    url: 'http://127.0.0.1:1/receive',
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

let dispatcher: HttpDispatcher | null = null;
const partners: HttpPartner[] = [];

/** Closed after the test. */
async function serve(...how: Parameters<typeof startPartner>): Promise<HttpPartner> {
  const partner = await startPartner(...how);
  partners.push(partner);
  return partner;
}

afterEach(async () => {
  if (dispatcher) {
    await dispatcher.onStop();
    await dispatcher.onUndeploy();
    dispatcher = null;
  }
  for (const partner of partners.splice(0)) await partner.close();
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
    const partner = await serve({ body: 'OK' });

    dispatcher = new HttpDispatcher(makeConfig({ url: partner.url }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('SENT');
    expect(result.value.content).toBe('OK');
  });

  it('returns ERROR for non-2xx response', async () => {
    const partner = await serve({ status: 500, body: 'Server Error' });

    dispatcher = new HttpDispatcher(makeConfig({ url: partner.url }));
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
    const partner = await serve({ body: 'OK' });

    dispatcher = new HttpDispatcher(makeConfig({
      url: partner.url,
      contentType: 'application/json',
      headers: { 'X-Custom': 'test-value' },
    }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    await dispatcher.send(
      makeMessage({ content: '{"msg":"hello"}' }),
      AbortSignal.timeout(5_000),
    );

    expect(partner.requests).toHaveLength(1);
    const req = partner.requests[0]!;
    expect(req.body).toBe('{"msg":"hello"}');
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.headers['x-custom']).toBe('test-value');
  });

  it('sends with custom method (PUT)', async () => {
    const partner = await serve({ body: 'OK' });

    dispatcher = new HttpDispatcher(makeConfig({ url: partner.url, method: 'PUT' }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(partner.requests[0]!.method).toBe('PUT');
  });

  it('errors when dispatcher not started', async () => {
    dispatcher = new HttpDispatcher(makeConfig());

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(false);
  });

  it('errors when signal is already aborted', async () => {
    const partner = await serve({ body: 'OK' });

    dispatcher = new HttpDispatcher(makeConfig({ url: partner.url }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const controller = new AbortController();
    controller.abort();

    const result = await dispatcher.send(makeMessage(), controller.signal);

    expect(result.ok).toBe(false);
  });

  it('captures response body', async () => {
    const partner = await serve({ status: 200, body: 'Response payload here' });

    dispatcher = new HttpDispatcher(makeConfig({ url: partner.url }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.content).toBe('Response payload here');
  });

  it('sends over HTTPS when the server CA is trusted via tls.ca', async () => {
    const partner = await serve({ body: 'SECURE-OK' }, { secure: true });

    dispatcher = new HttpDispatcher(makeConfig({
      url: partner.url,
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
    const partner = await serve({ body: 'SECURE-OK' }, { secure: true });

    dispatcher = new HttpDispatcher(makeConfig({
      url: partner.url,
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
    const partner = await serve({ headers: { 'Content-Type': 'text/plain; charset=ISO-8859-1' }, body: Buffer.from([0x4d, 0xfc, 0x6c]) }, { secure: true });
    dispatcher = new HttpDispatcher(makeConfig({ url: partner.url, tls: { rejectUnauthorized: false } }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.value).toEqual({ status: 'SENT', content: 'M\u00fcl', statusCode: 200, headers: expect.objectContaining({ 'content-type': 'text/plain; charset=ISO-8859-1' }) as unknown });
  });

  it('CONN-HTTP-06: gives the status and the headers of the answer, each value of a header that comes twice, and no session cookie (#342)', async () => {
    const partner = await serve({ status: 201, headers: { Location: '/orders/7', 'X-Warning': ['late', 'partial'], 'Set-Cookie': ['session=secret', 'b=2'] }, body: 'made' });
    dispatcher = new HttpDispatcher(makeConfig({ url: partner.url }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.value).toMatchObject({
      status: 'SENT', content: 'made', statusCode: 201,
      headers: { location: '/orders/7', 'x-warning': ['late', 'partial'], 'set-cookie': '[redacted]' },
    });
  });

  it('CONN-HTTP-07: takes a status in acceptedStatusCodes as sent, and no other refusal (#342)', async () => {
    const accepting = async (status: number): Promise<unknown> => {
      const partner = await serve({ status, headers: { Location: '/login' }, body: 'no such order' });
      dispatcher = new HttpDispatcher(makeConfig({ url: partner.url, acceptedStatusCodes: [404, 409] }));
      await dispatcher.onStart();
      return (await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000))).value;
    };

    expect(await accepting(404)).toMatchObject({ status: 'SENT', content: 'no such order', statusCode: 404 });
    expect(await accepting(204)).toMatchObject({ status: 'SENT', statusCode: 204 });
    expect(await accepting(410)).toEqual({ status: 'ERROR', content: 'no such order', errorMessage: 'HTTP 410' });
    expect(await accepting(302)).toMatchObject({ status: 'ERROR', errorMessage: expect.stringContaining('Redirects are not followed') as string });
  });

  it('does not send a message again whose accepted answer cannot be stored: the partner has it (#342)', async () => {
    const partner = await serve({ status: 404, body: 'x'.repeat(11) });
    dispatcher = new HttpDispatcher(makeConfig({ url: partner.url, acceptedStatusCodes: [404], maxResponseBytes: 10 }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.value).toMatchObject({ status: 'ERROR', content: '', final: true, errorMessage: expect.stringMatching(/^HTTP 404: the partner received the message/) as string });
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
  ])('CPI-DST-22: gives a refusal %s (#763)', async (_what, body, answered) => {
    const partner = await startPartner({ status: 500, body });
    dispatcher = new HttpDispatcher(makeConfig({ url: partner.url }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));
    await partner.close();

    expect(result.value).toEqual({ status: 'ERROR', content: body, errorMessage: 'HTTP 500', ...answered });
  });

  it.each(['HTTP', 'HTTPS'] as const)('CONN-DST-14: does not count a message as sent when the connection drops in an answer of success, over %s (#562)', async (scheme) => {
    const secure = scheme === 'HTTPS';
    const partner = await serve((res) => {
      res.writeHead(200, { 'Content-Length': '100' });
      res.write('MSA|AA', () => { res.socket?.destroy(); });
    }, { secure });
    dispatcher = new HttpDispatcher(makeConfig({ url: partner.url, ...(secure ? { tls: { rejectUnauthorized: false } } : {}) }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result).toMatchObject({ ok: false, error: { message: 'aborted' } });
  });

  it('rejects a self-signed HTTPS server when no TLS options are provided', async () => {
    const partner = await serve({ body: 'SECURE-OK' }, { secure: true });

    dispatcher = new HttpDispatcher(makeConfig({ url: partner.url }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(false);
  });

  it('fails a send with a client certificate to a server whose own is not trusted', async () => {
    const partner = await serve({ body: 'SECURE-OK' }, { secure: true });

    dispatcher = new HttpDispatcher(makeConfig({
      url: partner.url,
      tls: { cert: TEST_CERT_PEM, key: TEST_KEY_PEM, rejectUnauthorized: true },
    }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(false);
  });

  it('sends the request body over HTTPS for non-GET methods', async () => {
    const partner = await serve({ body: 'OK' }, { secure: true });

    dispatcher = new HttpDispatcher(makeConfig({
      url: partner.url,
      tls: { ca: TEST_CERT_PEM },
    }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    await dispatcher.send(makeMessage({ content: 'PAYLOAD-42' }), AbortSignal.timeout(5_000));

    expect(partner.requests.map((request) => request.body)).toEqual(['PAYLOAD-42']);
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
    const partner = await serve({ body: 'OK' });
    dispatcher = new HttpDispatcher(makeConfig({
      url: `${partner.url}/orders/\${accession}`,
      method: 'PUT',
      parameters: { site: '${site}', fixed: 'a b' },
      headers: { 'X-Site': '${site}' },
      auth: { type: 'BASIC', username: 'mirth', password: 's3cret' },
    }));
    expect((await dispatcher.onDeploy()).ok).toBe(true);
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage({ variables: { accession: 'ACC1', site: 'NORTH' } }), AbortSignal.timeout(5_000));

    expect(result.ok && result.value.status).toBe('SENT');
    const req = partner.requests[0]!;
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
    const partner = await serve({ body: 'OK' });
    dispatcher = new HttpDispatcher(makeConfig({ url: `${partner.url}${pathname}`, parameters }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage({ variables: { other: 'x' } }), AbortSignal.timeout(5_000));

    expect(result.ok && result.value).toEqual({
      status: 'ERROR', content: '', final: true, errorMessage: 'The message has no value for ${site}, which decides where it goes; nothing was sent',
    });
    expect(partner.requests).toHaveLength(0);
  });

  it('keeps a value in the part of the URL it was put in, and leaves a header the message cannot fill as written', async () => {
    const partner = await serve({ body: 'OK' });
    dispatcher = new HttpDispatcher(makeConfig({
      url: `${partner.url}/orders/${'${id}'}/lines?by=${'${id}'}`, headers: { 'X-Site': '${site}' },
    }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage({ variables: { id: 'A/1?x#y' } }), AbortSignal.timeout(5_000));

    expect(result.ok && result.value.status).toBe('SENT');
    expect(partner.requests[0]!.url).toBe('/orders/A%2F1%3Fx%23y/lines?by=A%2F1%3Fx%23y');
    expect(partner.requests[0]!.headers['x-site']).toBe('${site}');
  });
});

describe('HttpDispatcher URL credentials', () => {
  const withLogin = (url: string, login = 'svc:hunter2'): string => url.replace('://', `://${login}@`);

  it.each([
    ['its URL', 'svc:hunter2', {}],
    ['a message variable', '${login}', { login: 'svc:hunter2' }],
  ])('signs in with those in %s', async (_where, login, variables) => {
    const partner = await serve({ body: 'OK' });
    dispatcher = new HttpDispatcher(makeConfig({ url: withLogin(partner.url, login) }));
    expect((await dispatcher.onDeploy()).ok).toBe(true);
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage({ variables }), AbortSignal.timeout(5_000));

    expect(result.ok && result.value.status).toBe('SENT');
    expect(partner.requests[0]?.headers.authorization).toBe(`Basic ${Buffer.from('svc:hunter2').toString('base64')}`);
  });

  it('names a header whose value holds a line break, and not its value', async () => {
    const partner = await serve({ body: 'OK' });
    dispatcher = new HttpDispatcher(makeConfig({ url: partner.url, headers: { Authorization: 'Bearer hunter2\nline2' } }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toMatch(/^(?!.*hunter2).*Authorization/s);
  });

  it('sends a header value without the line break at its end', async () => {
    const partner = await serve({ body: 'OK' });
    dispatcher = new HttpDispatcher(makeConfig({ url: partner.url, headers: { 'X-Token': 'abc\n' } }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok && result.value.status).toBe('SENT');
    expect(partner.requests[0]!.headers['x-token']).toBe('abc');
  });

  it('does not quote a URL that is not one', async () => {
    dispatcher = new HttpDispatcher(makeConfig({ url: 'https://svc:hun/ter2@host.example/' }));
    const result = await dispatcher.onDeploy();

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).not.toMatch(/hun|ter2/);
  });

  it('does not send over HTTP what is set to go over HTTPS', async () => {
    const partner = await serve({ body: 'OK' });
    dispatcher = new HttpDispatcher(makeConfig({ url: withLogin(partner.url), scheme: 'HTTPS' }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok || result.error.message).toBe('The mode is HTTPS, so the URL must start with https://');
    expect(partner.requests).toEqual([]);
  });

  it('signs in with those in its URL over HTTPS too', async () => {
    const partner = await serve({ body: 'OK' }, { secure: true });
    dispatcher = new HttpDispatcher(makeConfig({ url: withLogin(partner.url), scheme: 'HTTPS', tls: { rejectUnauthorized: false } }));
    expect((await dispatcher.onDeploy()).ok).toBe(true);
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok && result.value.status).toBe('SENT');
    expect(partner.requests[0]?.headers.authorization).toBe(`Basic ${Buffer.from('svc:hunter2').toString('base64')}`);
  });
});

describe('HttpDispatcher redirects', () => {
  it.each([301, 302, 303, 307, 308])('reports a %i redirect as an error and does not follow it', async (status) => {
    const partner = await serve({ status, headers: { Location: '/login' } });
    dispatcher = new HttpDispatcher(makeConfig({ url: `${partner.url}/receive` }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('ERROR');
    expect(result.value.errorMessage).toContain(`HTTP ${String(status)}`);
    expect(result.value.errorMessage).toContain('/login');
    expect(partner.requests.map((r) => r.url)).toEqual(['/receive']);
  });

  it('reports a redirect as an error on the HTTPS path too', async () => {
    const partner = await serve({ status: 302, headers: { Location: 'https://elsewhere.example/login' } }, { secure: true });
    dispatcher = new HttpDispatcher(makeConfig({
      url: partner.url, scheme: 'HTTPS', tls: { rejectUnauthorized: false },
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

    expect(result.value).toMatchObject({ status: 'SENT', content: text });
    expect(result.value).not.toHaveProperty('charsetError');
    expect(warnings).toEqual([]);
  });

  it('reads a refusal in its charset too', async () => {
    dispatcher = new HttpDispatcher(makeConfig({ url: await answering(422, 'text/plain; charset=ISO-8859-1', Buffer.from([0xfc])) }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.value).toEqual({ status: 'ERROR', content: 'ü', errorMessage: 'HTTP 422' });
  });

  it.each([
    [200, { status: 'SENT', statusCode: 200, headers: expect.objectContaining({ 'content-type': 'text/plain' }) as unknown }],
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
