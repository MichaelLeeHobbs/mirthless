// What the server asks a proxy for, by a proxy on loopback. DNS is mocked (external boundary), and the address policy is
// narrowed to 10.0.0.0/8. The policy itself is tested in the engine package.

import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_WEBHOOK_BODY } from '@galvanigraph/core-models';

const ADDRESSES: Readonly<Record<string, string>> = vi.hoisted(() => ({
  'public.example.test': '192.0.2.7', 'inside.example.test': '10.0.0.1', 'near.direct.test': '127.0.0.1', 'inside.direct.test': '10.0.0.1',
}));
const UNKNOWN = 'unknown.example.test';
const settings = vi.hoisted(() => ({
  CONTENT_ENCRYPTION_KEY: 'ab'.repeat(32), FRONTEND_URL: 'https://engine.example.org', LOG_LEVEL: 'silent', NODE_ENV: 'production',
  FILE_CONNECTOR_ROOTS: '', PROXY_ALLOW_UNRESOLVED_NAMES: false,
}));
const dns = vi.hoisted(() => ({ hangs: false }));

vi.mock('../../config/index.js', () => ({ config: settings }));
vi.mock('../db.js', () => ({ db: {} }));
vi.mock('node:dns/promises', () => ({
  lookup: (host: string) => (ADDRESSES[host] === undefined ? Promise.reject(new Error('ENOTFOUND')) : Promise.resolve([{ address: ADDRESSES[host], family: 4 }])),
}));
vi.mock('node:dns', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:dns')>()),
  lookup: (host: string, _options: unknown, done: (error: Error | null, addresses?: readonly unknown[]) => void) => {
    if (dns.hangs) return;
    const address = host.includes(':') ? host : ADDRESSES[host];
    if (address === undefined) done(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND', syscall: 'getaddrinfo' }));
    else done(null, [{ address, family: 4 }]);
  },
}));
vi.mock('@galvanigraph/engine', async (importOriginal) => {
  const refused = (host: string): boolean => host.startsWith('10.');
  return { ...(await importOriginal<typeof import('@galvanigraph/engine')>()), isReservedAddress: refused, isReservedHostname: refused, isBlockedAddress: refused, isBlockedHostname: refused };
});

/** The hosts that the proxy was asked for. */
let asked: string[] = [];
let direct = 0;
const proxy = http.createServer((req: IncomingMessage, res: ServerResponse) => {
  asked.push(new URL(req.url ?? '').hostname);
  res.end('{}');
});
proxy.on('connect', (req: IncomingMessage, socket) => {
  asked.push((req.url ?? '').split(':')[0] ?? '');
  socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
});
const partner = http.createServer((_req, res) => {
  direct += 1;
  res.end('{}');
});
const portOf = async (server: http.Server): Promise<number> => {
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return (server.address() as AddressInfo).port;
};

// As NODE_USE_ENV_PROXY sets them when Node starts.
const agents = { http: http.globalAgent, https: https.globalAgent };
const proxyUrl = `http://localhost:${String(await portOf(proxy))}`;
const partnerPort = await portOf(partner);
const proxyEnv = { http_proxy: proxyUrl, HTTPS_PROXY: proxyUrl, no_proxy: '.direct.test' };
http.globalAgent = new http.Agent({ proxyEnv });
https.globalAgent = new https.Agent({ proxyEnv });
syncBuiltinESMExports();

const { UndeliverableError } = await import('@galvanigraph/engine');
const { safeHttpFetch } = await import('../safe-http-fetch.js');
const { sendWebhook, webhookToStore } = await import('../alert-webhook.js');
const { issuerNameOf } = await import('../oidc.js');
const { ConnectionTestService } = await import('../../services/connection-test.service.js');

beforeEach(() => {
  asked = [];
  direct = 0;
  dns.hangs = false;
  settings.PROXY_ALLOW_UNRESOLVED_NAMES = false;
});
afterAll(() => {
  http.globalAgent = agents.http;
  https.globalAgent = agents.https;
  syncBuiltinESMExports();
  for (const server of [proxy, partner]) {
    server.close();
    server.closeAllConnections();
  }
});

async function webhook(url: string, signal = AbortSignal.timeout(5_000)): Promise<void> {
  const { properties, sealed } = webhookToStore({ type: 'WEBHOOK', url, method: 'POST', headers: [], includeErrorText: false, whenCleared: false, body: DEFAULT_WEBHOOK_BODY }, null);
  await sendWebhook({
    id: 'd-1', cleared: false, alert: { id: 'a-1', name: 'Lab' }, channelId: 'ch-1', subject: '', body: '',
    action: { id: 'act-1', actionType: 'WEBHOOK', recipients: [], properties, sealed },
    values: { alertName: 'Lab', channelName: 'ADT', channelId: 'ch-1', errorType: '', summary: '', errorMessage: '', timestamp: '' },
  }, signal);
}

async function connectionTest(type: string, properties: Readonly<Record<string, unknown>>): Promise<void> {
  const { value, error } = await ConnectionTestService.testConnection(type, 'DESTINATION', properties);
  if (error !== null) throw error;
  if (!value.success) throw new Error(value.message);
}

const CALLERS: readonly (readonly [string, (host: string) => Promise<unknown>])[] = [
  ['httpFetch of a script', (host) => safeHttpFetch(`http://${host}/`, {})],
  ['httpFetch of a script over TLS', (host) => safeHttpFetch(`https://${host}/`, {})],
  ['a webhook', (host) => webhook(`http://${host}/in`)],
  ['a webhook over TLS', (host) => webhook(`https://${host}/in`)],
  ['the sign-in provider', (host) => issuerNameOf(`https://${host}`, 'client')],
  ['a connection test over HTTP', (host) => connectionTest('HTTP', { url: `http://${host}/api` })],
  ['a connection test of a FHIR server', (host) => connectionTest('FHIR', { baseUrl: `https://${host}/fhir` })],
];

const textOf = (attempt: Promise<unknown>): Promise<string> => attempt.then(() => '', (err: unknown) => (err as Error).message);

describe.each(CALLERS)('%s behind a proxy', (_what, call) => {
  it('goes through the proxy when the address of the name is allowed', async () => {
    await textOf(call('public.example.test'));

    expect(asked).toEqual(['public.example.test']);
  });

  it.each([false, true])('is not sent when the name leads to a reserved address, with PROXY_ALLOW_UNRESOLVED_NAMES %s', async (allow) => {
    settings.PROXY_ALLOW_UNRESOLVED_NAMES = allow;

    expect(await textOf(call('inside.example.test'))).toMatch(/inside\.example\.test .*(?:reserved|disallowed) address/);
    expect(asked).toEqual([]);
  });

  it('is not sent when the server cannot look the name up, and says which setting lets it through', async () => {
    const text = await textOf(call(UNKNOWN));

    expect(text).toContain(`cannot look up ${UNKNOWN}`);
    expect(text).toContain('PROXY_ALLOW_UNRESOLVED_NAMES');
    expect(asked).toEqual([]);
  });

  it('goes through the proxy with PROXY_ALLOW_UNRESOLVED_NAMES when the server cannot look the name up', async () => {
    settings.PROXY_ALLOW_UNRESOLVED_NAMES = true;
    await textOf(call(UNKNOWN));

    expect(asked).toEqual([UNKNOWN]);
  });
});

describe('a host in NO_PROXY', () => {
  const call = (host: string): Promise<string> => textOf(safeHttpFetch(`http://${host}:${String(partnerPort)}/`, {}));

  it('is reached without the proxy', async () => {
    expect(await call('near.direct.test')).toBe('');
    expect([asked, direct]).toEqual([[], 1]);
  });

  it('is refused when it leads to a reserved address', async () => {
    expect(await call('inside.direct.test')).toContain('inside.direct.test resolves to a disallowed address');
  });

  it('is not reached when the server cannot look it up, whatever the setting says', async () => {
    settings.PROXY_ALLOW_UNRESOLVED_NAMES = true;

    expect(await call('unknown.direct.test')).toContain('ENOTFOUND');
    expect(asked).toEqual([]);
  });
});

describe('a request behind a proxy', () => {
  it('is given up with its signal while the name is looked up', async () => {
    dns.hangs = true;

    expect(await textOf(webhook('http://public.example.test/in', AbortSignal.timeout(30)))).toContain('timeout');
    expect(asked).toEqual([]);
  });

  it('is not looked up when a script may ask the host whatever its address', async () => {
    await safeHttpFetch(`http://${UNKNOWN}/`, {}, [UNKNOWN]);

    expect(asked).toEqual([UNKNOWN]);
  });

  it('goes to an IPv6 address that is written out', async () => {
    await safeHttpFetch('http://[2001:db8::7]/', {}).catch(() => undefined);

    expect(asked).toEqual(['[2001:db8::7]']);
  });

  it('is tried again later for a webhook whose name could not be looked up, and not for one that is refused', async () => {
    await expect(webhook(`http://${UNKNOWN}/in`)).rejects.not.toBeInstanceOf(UndeliverableError);
    await expect(webhook('http://inside.example.test/in')).rejects.toBeInstanceOf(UndeliverableError);
  });
});
