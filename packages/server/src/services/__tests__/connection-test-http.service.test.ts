// Test Connection against a real server. DNS is mocked (external boundary), and the address policy is narrowed
// to 10.0.0.0/8, so that a server on loopback can be reached. The policy itself is tested in the engine package.

import type { ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPartner, type HttpPartner } from '../../../../connectors/src/__fixtures__/http-partner.js';
import { TEST_CERT_PEM, TEST_KEY_PEM } from '../../../../connectors/src/__fixtures__/tls-certs.js';

const CA = '00000000-0000-4000-8000-0000000000ca';
const CLIENT = '00000000-0000-4000-8000-0000000000c1';

const names = vi.hoisted(() => ({ checked: '127.0.0.1', connected: '127.0.0.1' }));
const policy = vi.hoisted(() => ({ narrow: true }));

vi.mock('../certificate.service.js', () => ({
  CertificateService: {
    getMaterialById: (id: string) => Promise.resolve({ ok: true, value: { certificatePem: TEST_CERT_PEM, privateKeyPem: id === CLIENT ? TEST_KEY_PEM : null }, error: null }),
  },
}));
vi.mock('node:dns/promises', () => ({ lookup: () => Promise.resolve([{ address: names.checked, family: 4 }]) }));
vi.mock('node:dns', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:dns')>()),
  lookup: (_host: string, _options: unknown, done: (error: null, addresses: readonly unknown[]) => void) => { done(null, [{ address: names.connected, family: 4 }]); },
}));
vi.mock('@galvanigraph/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@galvanigraph/engine')>();
  return {
    ...actual,
    isReservedAddress: (address: string) => (policy.narrow ? address.startsWith('10.') : actual.isReservedAddress(address)),
    isReservedHostname: (host: string) => (policy.narrow ? host.startsWith('10.') : actual.isReservedHostname(host)),
  };
});

const { ConnectionTestService } = await import('../connection-test.service.js');

let partner: HttpPartner | undefined;
beforeEach(() => {
  policy.narrow = true;
  Object.assign(names, { checked: '127.0.0.1', connected: '127.0.0.1' });
});
afterEach(async () => {
  await partner?.close();
  partner = undefined;
});

/** By the name in its certificate, so that the address of the server is looked up. */
async function start(...options: Parameters<typeof startPartner>): Promise<{ readonly url: string; readonly port: number; readonly partner: HttpPartner }> {
  partner = await startPartner(...options);
  const url = partner.url.replace('127.0.0.1', 'localhost');
  return { url, port: Number(new URL(url).port), partner };
}

const test = async (type: string, properties: Readonly<Record<string, unknown>>): Promise<{ readonly success: boolean; readonly message: string }> => {
  const { value, error } = await ConnectionTestService.testConnection(type, 'DESTINATION', properties);
  if (value === null) throw error;
  return value;
};

describe('an HTTP destination', () => {
  it('is asked for its headers only, and says with what status it answered', async () => {
    const { url, partner: { requests } } = await start();

    expect(await test('HTTP', { url: `${url}/api` })).toMatchObject({ success: true, message: 'HTTP 200 OK' });
    expect(requests).toMatchObject([{ method: 'HEAD', url: '/api' }]);
  });

  it('signs in with the user name and password of the URL, as the destination does', async () => {
    const { url, partner: { requests } } = await start();

    await test('HTTP', { url: url.replace('//', '//lab:p%40ss@') });

    expect(requests[0]?.headers.authorization).toBe(`Basic ${Buffer.from('lab:p@ss').toString('base64')}`);
  });

  it('is tested with a path that is filled per message', async () => {
    const { url } = await start();

    expect(await test('HTTP', { url: `${url}/\${patientId}` })).toMatchObject({ success: true });
  });

  it.each([400, 500])('has answered when its status is %i', async (status) => {
    const { url } = await start({ status });

    expect(await test('HTTP', { url })).toMatchObject({ success: true, message: expect.stringContaining(`HTTP ${String(status)} `) as unknown });
  });

  it('fails when nothing listens there', async () => {
    const { url, partner: stopped } = await start();
    await stopped.close();
    partner = undefined;

    const result = await test('HTTP', { url });

    expect(result.success).toBe(false);
    expect(result.message).toMatch(/^HTTP request failed: .*ECONNREFUSED/);
  });
});

describe('an HTTPS destination', () => {
  const secure = { secure: true, requestCert: true };

  it('is tested with the certificates it deploys with', async () => {
    const { url } = await start((res) => {
      const shown = (res.req.socket as TLSSocket).getPeerX509Certificate();
      res.writeHead(shown === undefined ? 403 : 200).end();
    }, secure);

    expect(await test('HTTP', { url, scheme: 'HTTPS', tls: { caCertId: CA, clientCertId: CLIENT } })).toMatchObject({ success: true, message: 'HTTPS 200 OK' });
  });

  it('shows its certificate only with the mode HTTPS, as a send does', async () => {
    let shown: unknown;
    const { url } = await start((res) => {
      shown = (res.req.socket as TLSSocket).getPeerX509Certificate();
      res.end();
    }, secure);

    expect(await test('HTTP', { url, tls: { clientCertId: CLIENT, rejectUnauthorized: false } })).toMatchObject({ success: true });
    expect(shown).toBeUndefined();
  });

  it.each([
    [undefined, false],
    [true, false],
    [false, true],
  ])('checks the server certificate as it is set to: %s', async (rejectUnauthorized, success) => {
    const { url } = await start({}, secure);

    const result = await test('HTTP', { url, scheme: 'HTTPS', tls: { ...(rejectUnauthorized === undefined ? {} : { rejectUnauthorized }) } });

    expect(result.success).toBe(success);
    if (!success) expect(result.message).toMatch(/^HTTPS request failed: .*self-signed certificate/);
  });
});

describe('an HTTP destination whose every send fails', () => {
  const oauth2 = { type: 'OAUTH2', endpoint: 'https://login.example.org/token', clientId: 'lab', clientSecret: 'secret' };

  it('fails when the mode is HTTPS and the URL is not', async () => {
    const { url, partner: { requests } } = await start();

    expect(await test('HTTP', { url, scheme: 'HTTPS' })).toMatchObject({
      success: false, message: 'HTTPS request failed: The mode is HTTPS, so the URL must start with https://',
    });
    expect(requests).toEqual([]);
  });

  it('fails when only the CA of its OAuth2 server vouches for the partner', async () => {
    const { url, partner: { requests } } = await start({}, { secure: true });

    const result = await test('HTTP', { url, auth: oauth2, tls: { caCertId: CA } });

    expect(result.success).toBe(false);
    expect(result.message).toMatch(/^HTTP request failed: .*self-signed certificate/);
    expect(requests).toEqual([]);
  });

  it.each([
    ['its path', { path: '/${patientId' }],
    ['a name that is empty', { path: '/${}' }],
    ['a parameter', { path: '/', parameters: { id: '${patientId' } }],
  ])('fails when no message can fill %s', async (_what, { path, ...settings }) => {
    const { url, partner: { requests } } = await start();

    expect(await test('HTTP', { url: `${url}${path}`, ...settings })).toMatchObject({ success: false, message: expect.stringContaining('nothing was sent') as unknown });
    expect(requests).toEqual([]);
  });
});

it('an HTTP destination with a sign-in of its own is not asked with the login in its URL, which no send uses', async () => {
  const { url, partner: { requests } } = await start();

  expect(await test('HTTP', { url: url.replace('//', '//old:login@'), auth: { type: 'BASIC', username: 'lab', password: 'secret' } })).toMatchObject({ success: true });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.headers.authorization).toBeUndefined();
});

describe.each(['HTTP', 'FHIR'])('%s: a server that does not answer', (type) => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('fails once the time of a test is over', async () => {
    const { url, port, partner: { requests } } = await start(() => undefined);
    const after = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => after(200));

    const result = await test(type, serverAt(type, url, port));

    expect(result).toMatchObject({ success: false, message: `${type} request failed: The operation was aborted due to timeout` });
    expect(requests).toHaveLength(1);
    expect(timeout.mock.calls).toEqual([[10_000]]);
  });
});

describe.each(['HTTP', 'FHIR'])('%s: a server that answers with a status and its headers', (type) => {
  it.each<[string, (res: ServerResponse) => void]>([
    ['and sends no body', () => undefined],
    ['and stops in the middle of its body', (res) => { res.write('{'); }],
    ['and breaks off its body', (res) => { res.write('{', () => { res.destroy(); }); }],
  ])('has answered, %s', async (_what, then) => {
    const { url, port } = await start((res) => {
      res.writeHead(200, { 'Content-Length': 100 }).flushHeaders();
      then(res);
    });

    expect(await test(type, serverAt(type, url, port))).toMatchObject({ success: true });
  });
});

describe('a FHIR destination', () => {
  it.each([
    ['/r4', '/r4/metadata'],
    ['/r4/', '/r4/metadata'],
    ['/r4//', '/r4//metadata'],
  ])('is asked for the metadata where its sends go, under %s', async (path, asked) => {
    const { url, partner: { requests } } = await start({ body: '{}' });

    expect(await test('FHIR', { baseUrl: `${url}${path}` })).toMatchObject({ success: true, message: 'FHIR server responded: 200' });
    expect(requests).toMatchObject([{ method: 'GET', url: asked, headers: { accept: 'application/fhir+json' } }]);
  });

  it('fails with a login in its base URL, which no send takes, and does not repeat it', async () => {
    const { url, partner: { requests } } = await start();

    const result = await test('FHIR', { baseUrl: url.replace('//', '//lab:p%40ss@') });

    expect(result.success).toBe(false);
    expect(result.message).toContain('The base URL holds a user name or password');
    expect(result.message).not.toMatch(/lab|p%40ss|p@ss/);
    expect(requests).toEqual([]);
  });

  it.each(['/${tenant', '/${tenant}?a=b'])('fails with a base URL that no send can use: %s', async (path) => {
    const { url, partner: { requests } } = await start();

    expect(await test('FHIR', { baseUrl: `${url}${path}` })).toMatchObject({ success: false, message: expect.stringContaining('nothing was sent') as unknown });
    expect(requests).toEqual([]);
  });

  it('has answered when its metadata is larger than what is read of it', async () => {
    const { url } = await start({ body: 'x'.repeat(1_000_000) });

    expect(await test('FHIR', { baseUrl: url })).toMatchObject({ success: true });
  });

  it('fails with any other status', async () => {
    const { url } = await start({ status: 404 });

    expect(await test('FHIR', { baseUrl: url })).toMatchObject({ success: false, message: 'FHIR server returned 404' });
  });

  it('fails when nothing listens there', async () => {
    const { url, partner: stopped } = await start();
    await stopped.close();
    partner = undefined;

    expect((await test('FHIR', { baseUrl: url })).message).toMatch(/^FHIR request failed: .*ECONNREFUSED/);
  });
});

/** The settings that name the server. */
const serverAt = (type: string, url: string, port: number): Readonly<Record<string, unknown>> => ({
  HTTP: { url },
  FHIR: { baseUrl: url },
  TCP_MLLP: { host: 'localhost', port },
})[type] ?? {};

it.each(['HTTP', 'FHIR'])('%s: fails on a redirect, which the destination does not follow', async (type) => {
  const { url, port, partner: { requests } } = await start({ status: 302, headers: { location: 'http://elsewhere.example.org/' } });

  const result = await test(type, serverAt(type, url, port));

  expect(result.success).toBe(false);
  expect(result.message).toContain('HTTP 302: the server redirected to http://elsewhere.example.org/');
  expect(requests).toHaveLength(1);
});

describe('the address a test connects to', () => {
  const types = ['HTTP', 'FHIR', 'TCP_MLLP'];

  it.each(types)('%s: is one that was looked up', async (type) => {
    const { url, port } = await start();

    expect(await test(type, serverAt(type, url, port))).toMatchObject({ success: true });
  });

  it.each(types)('%s: is the one that was checked', async (type) => {
    const { url, port, partner: { requests } } = await start();
    names.connected = '10.0.0.1';

    const result = await test(type, serverAt(type, url, port));

    expect(result.success).toBe(false);
    expect(result.message).toContain('localhost has a loopback or reserved address');
    expect(requests).toEqual([]);
  });

  it('is judged by the policy of Test Connection', async () => {
    const { port, partner: { requests } } = await start();
    policy.narrow = false;
    names.checked = '93.184.216.34';

    expect((await test('HTTP', { url: `http://lis.example.org:${String(port)}/` })).message).toContain('lis.example.org has a loopback or reserved address');
    expect(requests).toEqual([]);
  });
});
