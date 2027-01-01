// DNS is mocked (external boundary), and for the tests that send, the address policy is narrowed to
// 10.0.0.0/8, so that a server on loopback can be reached. The policy itself is tested in the engine package.

import { createHmac, randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_WEBHOOK_BODY, type WebhookActionInput } from '@galvanigraph/core-models';
import type { AlertDelivery } from '@galvanigraph/engine';
import { startPartner, type HttpPartner } from '../../../../connectors/src/__fixtures__/http-partner.js';

const resolved = vi.hoisted(() => ({ addresses: ['127.0.0.1'] }));
const policy = vi.hoisted(() => ({ narrow: true }));
const settings = vi.hoisted(() => ({ CONTENT_ENCRYPTION_KEY: 'ab'.repeat(32) as string | undefined, FRONTEND_URL: 'https://engine.example.org', LOG_LEVEL: 'silent', NODE_ENV: 'test' }));

vi.mock('../../config/index.js', () => ({ config: settings }));
vi.mock('node:dns', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:dns')>()),
  lookup: (_host: string, _options: unknown, done: (error: null, addresses: readonly unknown[]) => void) => { done(null, resolved.addresses.map((address) => ({ address, family: 4 }))); },
}));
vi.mock('@galvanigraph/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@galvanigraph/engine')>();
  return {
    ...actual,
    isReservedAddress: (address: string) => (policy.narrow ? address.startsWith('10.') : actual.isReservedAddress(address)),
    isReservedHostname: (host: string) => (policy.narrow ? false : actual.isReservedHostname(host)),
  };
});

const { UndeliverableError } = await import('@galvanigraph/engine');
const { sendWebhook, webhookToStore } = await import('../alert-webhook.js');

const SIGNING_SECRET = `whsec_${randomBytes(32).toString('base64')}`;
const PHI = 'MRN-8675309 "refused"\nPID|1';

function inputOf(changes: Partial<WebhookActionInput> = {}): WebhookActionInput {
  return { type: 'WEBHOOK', url: 'https://hooks.example.org/services/T0/SECRET', method: 'POST', headers: [], includeErrorText: false, whenCleared: false, body: DEFAULT_WEBHOOK_BODY, ...changes };
}

let partner: HttpPartner | undefined;

beforeEach(() => {
  policy.narrow = true;
  resolved.addresses = ['127.0.0.1'];
  settings.CONTENT_ENCRYPTION_KEY = 'ab'.repeat(32);
});
afterEach(async () => {
  await partner?.close();
  partner = undefined;
});
afterAll(() => { vi.restoreAllMocks(); });

function deliveryOf(input: WebhookActionInput): AlertDelivery {
  const { properties, sealed } = webhookToStore(input, null);
  return {
    id: 'delivery-1', cleared: false, alert: { id: 'alert-1', name: 'Lab "feed"' }, channelId: 'ch-1', subject: PHI, body: PHI,
    action: { id: 'act-1', actionType: 'WEBHOOK', recipients: [], properties, sealed },
    values: {
      alertName: 'Lab "feed"', channelName: 'ADT', channelId: 'ch-1', errorType: 'SOURCE_FILTER', summary: 'Error in the source filter',
      errorMessage: PHI, timestamp: '2026-12-23T10:00:00.000Z',
    },
  };
}

/** By name, so that the address of the server is looked up. */
const nameOf = (url: string): string => url.replace('127.0.0.1', 'hooks.example.org');

async function sendTo(answer: Parameters<typeof startPartner>[0], changes: Partial<WebhookActionInput> = {}): Promise<HttpPartner> {
  partner = await startPartner(answer);
  await sendWebhook(deliveryOf(inputOf({ url: `${nameOf(partner.url)}/services/SECRET`, ...changes })), AbortSignal.timeout(10_000));
  return partner;
}

describe('sending a webhook', () => {
  it('MON-DLV-03: sends the filled body as JSON, with the method and the headers of the action', async () => {
    const { requests } = await sendTo({}, { method: 'PUT', headers: [{ name: 'Authorization', value: 'Bearer abc' }] });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: 'PUT', url: '/services/SECRET', headers: { 'content-type': 'application/json', authorization: 'Bearer abc', 'webhook-id': 'delivery-1' } });
    expect(requests[0]?.headers['webhook-signature']).toBeUndefined();
    expect(JSON.parse(requests[0]?.body ?? '')).toEqual({
      alert: 'Lab "feed"', channel: 'ADT', channelId: 'ch-1', event: 'trigger', errorType: 'SOURCE_FILTER', summary: 'Error in the source filter',
      time: '2026-12-23T10:00:00.000Z', link: 'https://engine.example.org/channels/ch-1/messages',
    });
  });

  it('MON-DLV-10: says of the same incident that it began, and then that it is over', async () => {
    partner = await startPartner({});
    const delivery = deliveryOf(inputOf({ url: nameOf(partner.url), whenCleared: true, body: '{"event":"${event}","incident":"${dedupKey}"}' }));
    await sendWebhook(delivery, AbortSignal.timeout(10_000));
    await sendWebhook({ ...delivery, cleared: true }, AbortSignal.timeout(10_000));

    expect(partner.requests.map(({ body }) => JSON.parse(body) as unknown)).toEqual([{ event: 'trigger', incident: 'alert-1:ch-1' }, { event: 'resolve', incident: 'alert-1:ch-1' }]);
  });

  it('SEC-CRT-02: leads to the certificates for an alert on one, and gives each time that one is told of an incident of its own', async () => {
    partner = await startPartner({});
    const delivery = deliveryOf(inputOf({ url: nameOf(partner.url), body: '{"link":"${link}","incident":"${dedupKey}"}' }));
    await sendWebhook({ ...delivery, channelId: null, certificateId: 'cert-1', occasion: 'cert-1:ab12:7' }, AbortSignal.timeout(10_000));

    expect(JSON.parse(partner.requests[0]?.body ?? '')).toEqual({ link: 'https://engine.example.org/certificates', incident: 'alert-1:cert-1:ab12:7' });
  });

  it('sends for an action that was saved before it could say that an alert is over', async () => {
    partner = await startPartner({});
    const delivery = deliveryOf(inputOf({ url: nameOf(partner.url) }));
    const { whenCleared: _later, ...properties } = delivery.action.properties ?? {};
    await sendWebhook({ ...delivery, action: { ...delivery.action, properties } }, AbortSignal.timeout(10_000));

    expect(partner.requests).toHaveLength(1);
  });

  it('MON-DLV-09: sends the error text only when it is turned on', async () => {
    const { requests } = await sendTo({});
    expect(JSON.stringify(requests)).not.toContain('8675309');
    await partner?.close();

    const { requests: withText } = await sendTo({}, { includeErrorText: true, body: '{"error":"${errorMessage}"}' });
    expect(JSON.parse(withText[0]?.body ?? '')).toEqual({ error: PHI });
  });

  it('signs as the published example of the Standard Webhooks scheme does', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_614_265_330_000);
    partner = await startPartner({});
    const input = inputOf({ url: nameOf(partner.url), signingSecret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', body: '{"test": 2432232314}' });
    await sendWebhook({ ...deliveryOf(input), id: 'msg_p5jXN8AQM9LWM0D4loKWxJek' }, AbortSignal.timeout(10_000));
    vi.mocked(Date.now).mockRestore();

    expect(partner.requests[0]?.headers).toMatchObject({ 'webhook-timestamp': '1614265330', 'webhook-signature': 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=' });
  });

  it('signs the id, the time and the body by the Standard Webhooks scheme', async () => {
    const { requests } = await sendTo({}, { signingSecret: SIGNING_SECRET });

    const { headers, body } = requests[0]!;
    const signed = `${String(headers['webhook-id'])}.${String(headers['webhook-timestamp'])}.${body}`;
    const expected = createHmac('sha256', Buffer.from(SIGNING_SECRET.slice(6), 'base64')).update(signed).digest('base64');
    expect(headers['webhook-signature']).toBe(`v1,${expected}`);
    expect(Math.abs(Number(headers['webhook-timestamp']) - Date.now() / 1_000)).toBeLessThan(60);
  });

  it('puts the key and one text for the same alert and channel into a body that asks for them', async () => {
    const { requests } = await sendTo({}, { key: 'routing"key', body: '{"routing_key":"${key}","dedup_key":"${dedupKey}"}' });

    expect(JSON.parse(requests[0]?.body ?? '')).toEqual({ routing_key: 'routing"key', dedup_key: 'alert-1:ch-1' });
  });

  it.each([400, 401, 404, 410])('MON-DLV-06: is refused for good by HTTP %i', async (status) => {
    await expect(sendTo({ status, body: 'no_team' })).rejects.toSatisfy((error: Error) =>
      error instanceof UndeliverableError && error.message.startsWith(`HTTP ${String(status)} from hooks.example.org`));
  });

  it.each([408, 425, 429, 500, 503])('can be tried again after HTTP %i', async (status) => {
    await expect(sendTo({ status })).rejects.toSatisfy((error: Error) => !(error instanceof UndeliverableError) && error.message.startsWith(`HTTP ${String(status)} from`));
  });

  it('can be tried again when nothing listens there, and when the time is up', async () => {
    const closed = await startPartner();
    await closed.close();
    await expect(sendWebhook(deliveryOf(inputOf({ url: nameOf(closed.url) })), AbortSignal.timeout(10_000))).rejects.toSatisfy((error: unknown) => !(error instanceof UndeliverableError));

    partner = await startPartner(() => undefined);
    await expect(sendWebhook(deliveryOf(inputOf({ url: nameOf(partner.url) })), AbortSignal.timeout(100))).rejects.toSatisfy((error: unknown) => !(error instanceof UndeliverableError));
  });

  it('follows no redirect', async () => {
    await expect(sendTo({ status: 302, headers: { location: 'https://elsewhere.example.org/?token=SECRET' } })).rejects.toThrow(
      /^HTTP 302: hooks\.example\.org:\d+ redirects, which a webhook does not follow\. Set the URL to the final address$/,
    );
    expect(partner?.requests).toHaveLength(1);
  });

  it('counts as delivered when the receiver took it and only its answer is too large', async () => {
    await expect(sendTo({ body: 'x'.repeat(100_000) })).resolves.toBeDefined();
  });

  it('names no secret, no part of the URL but the host and nothing of the answer when it fails', async () => {
    const failed = await sendTo({ status: 403, body: 'ANSWER' }, { headers: [{ name: 'X-Api-Key', value: 'HEADER' }], key: 'KEY', body: '{"k":"${key}"}' }).catch((error: unknown) => error as Error);

    expect(`${String(failed)} ${JSON.stringify(failed)}`).not.toMatch(/SECRET|HEADER|KEY|ANSWER/);
  });

  it('does not connect to a name that leads to a reserved address, even if others of its addresses are not', async () => {
    partner = await startPartner();
    const delivery = deliveryOf(inputOf({ url: nameOf(partner.url) }));
    policy.narrow = false;
    resolved.addresses = ['93.184.216.34', '127.0.0.1'];

    await expect(sendWebhook(delivery, AbortSignal.timeout(10_000))).rejects.toSatisfy((error: Error) => error instanceof UndeliverableError && error.message.includes('hooks.example.org has a loopback or reserved address'));
    expect(partner.requests).toEqual([]);
  });

  it('cannot be sent when the server has another encryption key now, and says what to do', async () => {
    const delivery = deliveryOf(inputOf());
    settings.CONTENT_ENCRYPTION_KEY = 'cd'.repeat(32);

    await expect(sendWebhook(delivery, AbortSignal.timeout(10_000))).rejects.toSatisfy((error: Error) => error instanceof UndeliverableError && error.message.includes('enter its URL and secrets again'));
  });
});

describe('storing a webhook', () => {
  const FULL = inputOf({ headers: [{ name: 'Authorization', value: 'Bearer abc' }], key: 'routing-key', signingSecret: SIGNING_SECRET });
  const { url: _url, ...withoutUrl } = FULL;
  const LEFT_OUT: WebhookActionInput = { ...withoutUrl, headers: [{ name: 'authorization' }], key: undefined, signingSecret: undefined };

  it('keeps what may be read apart from what is encrypted', () => {
    const { properties, sealed } = webhookToStore(FULL, null);

    expect(properties).toEqual({
      method: 'POST', host: 'hooks.example.org', headerNames: ['Authorization'], hasKey: true, hasSigningSecret: true, includeErrorText: false, whenCleared: false, body: DEFAULT_WEBHOOK_BODY,
    });
    expect(sealed).not.toMatch(/SECRET|Bearer|routing-key|whsec_/);
  });

  it('keeps each secret that an update leaves out, and the same encrypted text when none changed', () => {
    const stored = webhookToStore(FULL, null);
    const again = webhookToStore({ ...LEFT_OUT, headers: [{ name: 'Authorization' }], method: 'PUT' }, stored);

    expect(again.sealed).toBe(stored.sealed);
    expect(again.properties).toEqual({ ...stored.properties, method: 'PUT' });
  });

  it('forgets the key and the signing secret when they are set to none', () => {
    const { properties } = webhookToStore({ ...LEFT_OUT, key: null, signingSecret: null }, webhookToStore(FULL, null));

    expect(properties).toMatchObject({ hasKey: false, hasSigningSecret: false });
  });

  it('asks again for the key and the signing secret when the encryption key of the server changed, rather than dropping them', () => {
    const stored = webhookToStore(FULL, null);
    settings.CONTENT_ENCRYPTION_KEY = 'cd'.repeat(32);
    const given = { ...FULL, key: 'k', signingSecret: SIGNING_SECRET };

    expect(() => webhookToStore({ ...given, key: undefined }, stored)).toThrow(/Enter the key again, or remove it/);
    expect(() => webhookToStore({ ...given, signingSecret: undefined }, stored)).toThrow(/Enter the signing secret again, or remove it/);
    expect(webhookToStore({ ...given, signingSecret: null }, stored).properties.hasSigningSecret).toBe(false);
  });

  it('takes another path on the same server with the stored secrets', () => {
    const { properties } = webhookToStore({ ...LEFT_OUT, url: 'https://hooks.example.org/other' }, webhookToStore(FULL, null));

    expect(properties).toMatchObject({ hasKey: true, hasSigningSecret: true });
  });

  it.each([
    ['another host', 'https://evil.example.org/'],
    ['another port', 'https://hooks.example.org:8443/'],
    ['no encryption', 'http://hooks.example.org/'],
  ])('wants the secrets again for %s, so that a stored one is not sent there', (_what, url) => {
    const stored = webhookToStore(FULL, null);
    const given = { ...FULL, url };

    expect(() => webhookToStore({ ...LEFT_OUT, url }, stored)).toThrow(/Enter the value of the header authorization again/);
    expect(() => webhookToStore({ ...given, key: undefined }, stored)).toThrow(/Enter the key again, or remove it/);
    expect(() => webhookToStore({ ...given, signingSecret: undefined }, stored)).toThrow(/Enter the signing secret again, or remove it/);
    expect(webhookToStore(given, stored).properties.hasKey).toBe(true);
  });

  it.each([
    ['no URL', { url: undefined }, 'Enter the URL of the webhook'],
    ['a text that is no URL', { url: 'https://hooks.example.org:99999/' }, 'The webhook URL cannot be read'],
    ['another scheme', { url: 'file:///etc/passwd' }, 'must begin with https:// or http://'],
    ['a password in the URL', { url: 'https://me:secret@hooks.example.org/' }, 'cannot hold a user name or a password'],
    ['a header without a value', { headers: [{ name: 'X-Token' }] }, 'Enter the value of the header X-Token'],
    ['a body that is not JSON', { body: '{"a": ${summary}}' }, 'The body is not JSON'],
    ['the error text while it is off', { body: '{"a":"${errorMessage}"}' }, 'Include the error text'],
    ['the key without one', { body: '{"a":"${key}"}' }, 'enter the key'],
  ] satisfies readonly (readonly [string, Partial<Record<keyof WebhookActionInput, unknown>>, string])[])('refuses %s', (_what, changes, message) => {
    expect(() => webhookToStore({ ...inputOf(), ...changes } as WebhookActionInput, null)).toThrow(message);
  });

  it.each(['http://localhost:3000/', 'http://127.0.0.1/', 'http://169.254.169.254/latest', 'http://[::1]/'])('refuses %s', (url) => {
    policy.narrow = false;
    expect(() => webhookToStore(inputOf({ url }), null)).toThrow(/loopback or reserved address/);
  });

  it('takes an address in a private network, where on-call tools run', () => {
    policy.narrow = false;
    expect(webhookToStore(inputOf({ url: 'http://192.168.10.5:8080/alerts' }), null).properties.host).toBe('192.168.10.5:8080');
  });

  it('is refused without an encryption key, rather than stored as text', () => {
    settings.CONTENT_ENCRYPTION_KEY = undefined;
    expect(() => webhookToStore(inputOf(), null)).toThrow('CONTENT_ENCRYPTION_KEY must be configured');
  });
});
