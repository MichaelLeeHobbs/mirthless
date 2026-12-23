import { describe, it, expect } from 'vitest';
import {
  httpSourcePropertiesSchema,
  httpDestinationPropertiesSchema,
  parseHeaderLines,
  DEFAULT_MAX_BODY_BYTES,
} from '../http-connector.schema.js';
import { QUEUE_CHARSETS } from '../queue-connector.schema.js';

const SOURCE_DEFAULTS = {
  host: '0.0.0.0',
  path: '/',
  method: 'POST',
  responseContentType: 'text/plain',
  responseStatusCode: 200,
  errorStatusCode: 500,
  maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
  bodyCharset: 'utf-8',
};

describe('httpSourcePropertiesSchema', () => {
  it('needs only a port and fills the defaults', () => {
    expect(httpSourcePropertiesSchema.parse({ port: 8080 })).toEqual({ ...SOURCE_DEFAULTS, port: 8080 });
  });

  it('accepts every key the connector reads', () => {
    const all = {
      host: '127.0.0.1', port: '8080', path: '/api', matchSubpaths: true, method: 'PUT',
      responseContentType: 'application/json', responseStatusCode: 202, errorStatusCode: 503, maxBodyBytes: 1024, bodyCharset: 'base64', binaryContentTypes: 'image/.*', responseBinary: true, readForms: true,
      auth: { type: 'BASIC', username: 'u', password: 'p' }, scheme: 'HTTPS',
      tls: { serverCertId: 'srv', caCertId: 'ca', requireClientCert: true }, processBatch: true,
      responseHeaders: { Location: '/orders/${orderId}', ETag: '"1"' }, responseHeadersVariable: 'replyHeaders',
    };
    expect(httpSourcePropertiesSchema.parse(all)).toEqual({ ...all, port: 8080 });
  });

  it('accepts a bearer token guard', () => {
    const auth = { type: 'TOKEN', token: 't' };
    expect(httpSourcePropertiesSchema.parse({ port: 8080, auth }).auth).toEqual(auth);
  });

  it('asks for Digest with MD5 in the realm GalvaniGraph unless told otherwise', () => {
    const auth = { type: 'DIGEST', username: 'u', password: 'p' };
    expect(httpSourcePropertiesSchema.parse({ port: 8080, auth }).auth).toEqual({ ...auth, realm: 'GalvaniGraph', algorithm: 'MD5' });
    const chosen = { ...auth, realm: 'Lab #1 [north]', algorithm: 'SHA-256' };
    expect(httpSourcePropertiesSchema.parse({ port: 8080, auth: chosen }).auth).toEqual(chosen);
  });

  it.each(QUEUE_CHARSETS)('accepts bodyCharset %s', (bodyCharset) => {
    expect(httpSourcePropertiesSchema.parse({ port: 8080, bodyCharset }).bodyCharset).toBe(bodyCharset);
  });

  it('rejects a missing port', () => {
    expect(httpSourcePropertiesSchema.safeParse({}).success).toBe(false);
  });

  it.each([
    ['path', 'api'],
    ['matchSubpaths', 'yes'],
    ['method', 'TRACE'],
    ['method', []],
    ['method', ['GET', 'TRACE']],
    ['responseStatusCode', 99],
    ['responseStatusCode', 600],
    ['responseStatusCode', 'created'],
    ['responseStatusCode', '${status'],
    ['responseStatusCode', '${}'],
    ['binaryContentTypes', 'image/('],
    ['responseBinary', 'yes'],
    ['readForms', 'yes'],
    ['responseHeaders', { 'X Y': 'a' }],
    ['responseHeaders', { 'X-A': 'a\r\nX-B: b' }],
    ['responseHeaders', { 'X-A': '\u2192' }],
    ['responseHeaders', { 'Content-Length': '5' }],
    ['responseHeaders', { 'transfer-encoding': 'chunked' }],
    ['responseHeadersVariable', 7],
    ['errorStatusCode', '5xx'],
    ['maxBodyBytes', 0],
    ['bodyCharset', 'shift_jis'],
    ['bodyCharset', ''],
    ['auth', { type: 'NTLM', username: 'u', password: 'p' }],
    ['auth', { type: 'DIGEST', username: 'u' }],
    ['auth', { type: 'DIGEST', username: 'u', password: '' }],
    ['auth', { type: 'DIGEST', username: 'u', password: 'p', realm: 'a "lab"' }],
    ['auth', { type: 'DIGEST', username: 'u', password: 'p', realm: 'a\\b' }],
    ['auth', { type: 'DIGEST', username: 'u', password: 'p', realm: 'Zürich' }],
    ['auth', { type: 'DIGEST', username: 'u', password: 'p', realm: '' }],
    ['auth', { type: 'DIGEST', username: 'u', password: 'p', algorithm: 'SHA-512-256' }],
    ['auth', { type: 'TOKEN', secret: 't' }],
    // Missing credentials would let a request with empty ones in (#207).
    ['auth', { type: 'BASIC' }],
    ['auth', { type: 'BASIC', username: 'svc' }],
    ['auth', { type: 'BASIC', username: 'svc', password: '' }],
    ['auth', { type: 'BASIC', password: 'p' }],
    ['auth', { type: 'TOKEN' }],
    ['auth', { type: 'TOKEN', token: '' }],
    ['auth', { type: 'TOKEN', token: 't', username: 'svc' }],
    ['scheme', 'https'],
    ['tls', { serverCertId: 'srv', cert: 'PEM' }],
  ])('rejects %s = %j', (key, value) => {
    expect(httpSourcePropertiesSchema.safeParse({ port: 8080, [key]: value }).success).toBe(false);
  });

  it('rejects a key it does not know, naming it', () => {
    const result = httpSourcePropertiesSchema.safeParse({ port: 8080, responseStatus: 202 });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues[0]?.message).toContain('responseStatus');
  });

  it('reads a method in any case, as the connector does', () => {
    expect(httpSourcePropertiesSchema.parse({ port: 8080, method: ' put ' }).method).toBe('PUT');
  });

  it('takes several methods, HEAD and OPTIONS among them, and a status that a message fills (#342)', () => {
    const parsed = httpSourcePropertiesSchema.parse({ port: 8080, method: ['get', 'HEAD', 'OPTIONS'], responseStatusCode: '${status}' });
    expect(parsed.method).toEqual(['GET', 'HEAD', 'OPTIONS']);
    expect(parsed.responseStatusCode).toBe('${status}');
    expect(httpSourcePropertiesSchema.parse({ port: 8080, responseStatusCode: '202' }).responseStatusCode).toBe(202);
  });

  it('leaves out the row of response headers that nobody has named yet, and reads header text', () => {
    expect(httpSourcePropertiesSchema.parse({ port: 8080, responseHeaders: { '': '', 'X-A': 'a' } }).responseHeaders).toEqual({ 'X-A': 'a' });
    expect(httpSourcePropertiesSchema.parse({ port: 8080, responseHeaders: 'X-A: a' }).responseHeaders).toEqual({ 'X-A': 'a' });
  });

  it('accepts tls switched off as false or null', () => {
    expect(httpSourcePropertiesSchema.parse({ port: 8080, tls: false }).tls).toBeNull();
    expect(httpSourcePropertiesSchema.parse({ port: 8080, tls: null }).tls).toBeNull();
  });

  // What the HTTP source form saved from 58ab3ae to 349a666; edits keep these keys. No connector read them.
  it('deploys a channel the 2026-02 to 2026-07 editor saved, dropping its unread keys', () => {
    const saved = {
      host: '0.0.0.0', port: 8080, contextPath: '/', methods: ['POST'], responseStatusCode: 200,
      responseContentType: 'text/plain', charset: 'UTF-8',
    };
    expect(httpSourcePropertiesSchema.parse(saved)).toEqual({ ...SOURCE_DEFAULTS, port: 8080 });
  });

  // No connector read the old charset, so a channel saved with it must not start reading bodies another way.
  it('does not take the old charset as bodyCharset', () => {
    expect(httpSourcePropertiesSchema.parse({ port: 8080, charset: 'latin1' })).toEqual({ ...SOURCE_DEFAULTS, port: 8080 });
    expect(httpSourcePropertiesSchema.parse({ port: 8080, charset: 'base64', bodyCharset: 'latin1' }).bodyCharset).toBe('latin1');
  });
});

describe('httpDestinationPropertiesSchema', () => {
  it('needs a url and fills the defaults', () => {
    expect(httpDestinationPropertiesSchema.parse({ url: 'http://lis/orders' })).toEqual({
      url: 'http://lis/orders',
      method: 'POST',
      headers: {},
      contentType: 'text/plain',
      responseTimeout: 30_000,
      maxResponseBytes: 52_428_800,
    });
  });

  it('accepts every key the connector reads', () => {
    const all = {
      url: 'https://lis/${accession}', method: 'PATCH', headers: { 'X-Site': '${site}' }, parameters: { a: 'b' },
      auth: { type: 'BASIC', username: 'u', password: 'p' }, contentType: 'application/json', responseTimeout: 5000, maxResponseBytes: 268_435_456,
      scheme: 'HTTPS', tls: { caCertId: 'ca', clientCertId: 'client', rejectUnauthorized: false }, template: '${message.encodedData}',
      acceptedStatusCodes: [404, 409], binary: true, responseBinaryContentTypes: 'application/pdf',
    };
    expect(httpDestinationPropertiesSchema.parse(all)).toEqual(all);
  });

  it('takes the parts of a form (CONN-HTTP-14)', () => {
    const form = {
      url: 'http://lis', method: 'PUT', headers: { 'X-Site': 'east' }, binary: false,
      formParts: [{ name: 'mrn', content: '${mrn}' }, { name: 'report', filename: 'a.pdf', contentType: 'application/pdf', base64: true, content: '${msg}' }],
    };
    expect(httpDestinationPropertiesSchema.parse(form)).toMatchObject(form);
  });

  it.each([
    ['a GET', { method: 'get' }, 'method', 'a GET sends no body, so it cannot send formParts'],
    ['binary', { binary: true }, 'binary', 'cannot be on with formParts: set base64 on the part instead'],
    ['a Content-Type header', { headers: { 'content-type ': 'multipart/form-data' } }, 'headers', 'cannot set Content-Type with formParts: the form names its own'],
  ])('refuses the parts of a form with %s, and takes it without them', (_what, settings, key, message) => {
    const url = 'http://lis';
    const refused = httpDestinationPropertiesSchema.safeParse({ url, ...settings, formParts: [{ name: 'a', content: 'b' }] });
    expect(refused.error?.issues.map((issue) => [issue.path, issue.message])).toEqual([[[key], message]]);
    expect(httpDestinationPropertiesSchema.safeParse({ url, ...settings, formParts: [] }).success).toBe(true);
  });

  it.each([
    [{}],
    [{ url: ' ' }],
    [{ url: 'http://lis', method: 'TRACE' }],
    [{ url: 'http://lis', headers: { 'X-Count': 1 } }],
    [{ url: 'http://lis', parameters: 'a=b' }],
    [{ url: 'http://lis', basicAuth: { username: 'u' } }],
    [{ url: 'http://lis', basicAuth: 'u:p' }],
    [{ url: 'http://lis', headers: { '': 'Bearer x' } }],
    [{ url: 'http://lis', parameters: { ' ': 'x' } }],
    [{ url: 'http://lis', basicAuth: { username: 'u', password: 'p' }, auth: { type: 'BASIC', username: 'v', password: 'q' } }],
    [{ url: 'http://lis', auth: { type: 'BASIC', username: '', password: 'p' } }],
    [{ url: 'http://lis', auth: { type: 'BASIC', username: 'u' } }],
    [{ url: 'http://lis', auth: { type: 'DIGEST', username: '', password: 'p' } }],
    [{ url: 'http://lis', auth: { type: 'OAUTH2', endpoint: 'https://login/token', clientId: 'hub' } }],
    [{ url: 'http://lis', auth: { type: 'OAUTH2', endpoint: 'https://login/token', clientId: '', clientSecret: 's' } }],
    [{ url: 'http://lis', auth: { type: 'OAUTH2', endpoint: 'https://login/token', clientId: 'hub', clientSecret: '' } }],
    [{ url: 'http://lis', auth: { type: 'OAUTH2', endpoint: 'https://login/token', clientId: 'hub', clientSecret: 's', clientAuth: 'JWT' } }],
    [{ url: 'http://lis', auth: { type: 'DIGEST', username: 'u' } }],
    [{ url: 'http://lis', auth: { type: 'DIGEST', username: 'u', password: 'p', realm: 'x' } }],
    [{ url: 'http://lis', auth: { username: 'u', password: 'p' } }],
    [{ url: 'http://lis', responseTimeout: 0 }],
    [{ url: 'http://lis', maxResponseBytes: 0 }],
    [{ url: 'http://lis', maxResponseBytes: 268_435_457 }],
    [{ url: 'http://lis', responseTimeout: 2_147_483_648 }],
    [{ url: 'http://lis', scheme: 'FTP' }],
    [{ url: 'http://lis', tls: { caCertId: 'ca', serverCertId: 'srv' } }],
    [{ url: 'http://lis', tls: { ca: '-----BEGIN CERTIFICATE-----' } }],
    [{ url: 'http://lis', timeout: 5 }],
    [{ url: 'http://lis', acceptedStatusCodes: [302] }],
    [{ url: 'http://lis', responseBinaryContentTypes: 'image/[' }],
    [{ url: 'http://lis', binary: 'yes' }],
    [{ url: 'http://lis', acceptedStatusCodes: [200] }],
    [{ url: 'http://lis', acceptedStatusCodes: [600] }],
    [{ url: 'http://lis', acceptedStatusCodes: '404, 4xx' }],
    [{ url: 'http://lis', acceptedStatusCodes: 404 }],
    [{ url: 'http://lis', formParts: [{ name: '', content: 'a' }] }],
    [{ url: 'http://lis', formParts: [{ name: ' ', content: 'a' }] }],
    [{ url: 'http://lis', formParts: [{ name: 'a' }] }],
    [{ url: 'http://lis', formParts: [{ name: 'a', content: 'b', mimeType: 'text/plain' }] }],
  ])('rejects %j', (props) => {
    expect(httpDestinationPropertiesSchema.safeParse(props).success).toBe(false);
  });

  it.each([
    ['404', [404]],
    [' 404, 409,', [404, 409]],
    ['404 409', [404, 409]],
    [' ', []],
  ])('reads the accepted statuses a person types: %j', (typed, codes) => {
    expect(httpDestinationPropertiesSchema.parse({ url: 'http://lis', acceptedStatusCodes: typed }).acceptedStatusCodes).toEqual(codes);
  });

  it.each([
    [{ username: 'u', password: 'p' }, { type: 'BASIC', username: 'u', password: 'p' }],
    [{ username: 'u', password: '' }, { type: 'BASIC', username: 'u', password: '' }],
    [{ username: '', password: 'p' }, undefined],
    [undefined, undefined],
  ])('reads the credentials that were saved as basicAuth: %j', (basicAuth, auth) => {
    const { auth: read, ...others } = httpDestinationPropertiesSchema.parse({ url: 'http://lis', basicAuth });
    expect(read).toEqual(auth);
    expect(others).not.toHaveProperty('basicAuth');
  });

  it.each([
    ['https://login.example.org/token?tenant=a', true], ['http://localhost:8080/token', true], ['http://127.0.0.1/token', true], ['http://[::1]:8080/token', true],
    ['http://login.example.org/token', false], ['http://127.0.0.1.example.org/token', false], ['http://localhost.example.org/token', false],
    ['https://hub:s@login.example.org/token', false], ['ftp://localhost/token', false], ['login.example.org/token', false], ['', false],
  ])('sends a client secret to the OAuth2 server at %j: %j', (endpoint, isTaken) => {
    const auth = { type: 'OAUTH2', endpoint, clientId: 'hub', clientSecret: 's' };
    const read = httpDestinationPropertiesSchema.safeParse({ url: 'http://lis', auth });
    expect(read.success ? read.data.auth : null).toEqual(isTaken ? { ...auth, clientAuth: 'HEADER' } : null);
  });

  it('leaves out the header and the parameter that the editor added and nobody named', () => {
    const { headers, parameters } = httpDestinationPropertiesSchema.parse({ url: 'http://lis', headers: { '': '', 'X-A': '1' }, parameters: { '': '', site: 'n' } });
    expect({ headers, parameters }).toEqual({ headers: { 'X-A': '1' }, parameters: { site: 'n' } });
  });

  // ea01d81 to 349a666: the form saved headers as text and a charset nothing read.
  it('deploys a channel the 2026-03 to 2026-07 editor saved, its header text read as the editor shows it', () => {
    const saved = { url: 'http://lis', method: 'POST', headers: 'X-Site: east\nX-Empty:', contentType: 'text/plain', charset: 'UTF-8', responseTimeout: 30000 };
    expect(httpDestinationPropertiesSchema.parse(saved).headers).toEqual({ 'X-Site': 'east', 'X-Empty': '' });
    expect(httpDestinationPropertiesSchema.parse({ ...saved, headers: '' })).toEqual(httpDestinationPropertiesSchema.parse({ url: 'http://lis' }));
  });

  // 85a4575 to 6437e13: the form saved an inline-PEM tls bag, empty unless pasted into.
  it('drops the empty PEM fields the 2026-07-14 editor saved in tls', () => {
    const saved = { url: 'https://lis', tls: { ca: '', cert: '', key: '', rejectUnauthorized: true } };
    expect(httpDestinationPropertiesSchema.parse(saved).tls).toEqual({ caCertId: '', clientCertId: '', rejectUnauthorized: true });
  });
});

describe('parseHeaderLines', () => {
  it('reads Name: value lines and skips lines with no name', () => {
    expect(parseHeaderLines('A: 1\r\n: 2\nnocolon\n B : x:y ')).toEqual({ A: '1', B: 'x:y' });
  });
});
