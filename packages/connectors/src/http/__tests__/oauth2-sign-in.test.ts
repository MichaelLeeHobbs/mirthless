// How an HTTP destination signs in with OAuth2 client credentials (D-653, #861).

import type * as http from 'node:http';
import type { TLSSocket } from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPartner, type HttpPartner, type PartnerAnswer } from '../../__fixtures__/http-partner.js';
import { makeMockLogger } from '../../__fixtures__/mock-logger.js';
import { TEST_CERT_PEM, TEST_KEY_PEM } from '../../__fixtures__/tls-certs.js';
import type { ConnectorMessage } from '../../base.js';
import { UNIT_WAIT } from '../../../../test-limits.js';
import { HttpDispatcher, type HttpDispatcherConfig } from '../http-dispatcher.js';

const CLIENT = { type: 'OAUTH2', clientId: 'hub', clientSecret: 's3cret', clientAuth: 'HEADER' } as const;

const servers: HttpPartner[] = [];
let now = 0;

beforeEach(() => {
  now = 1_000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** Answers each request with the next of `answers`, and those after them with the last. */
async function serverThat(answers: ReadonlyArray<PartnerAnswer | ((res: http.ServerResponse) => void)>, options = {}): Promise<HttpPartner> {
  let at = 0;
  const server = await startPartner((res) => {
    const answer = answers[Math.min(at, answers.length - 1)] ?? {};
    at += 1;
    if (typeof answer === 'function') answer(res);
    else res.writeHead(answer.status ?? 200, answer.headers).end(answer.body ?? 'ok');
  }, options);
  servers.push(server);
  return server;
}

const token = (value: string, more: Readonly<Record<string, unknown>> = { expires_in: 3_600 }): PartnerAnswer =>
  ({ body: JSON.stringify({ access_token: value, token_type: 'Bearer', ...more }) });

const MESSAGE: ConnectorMessage = { channelId: 'c', messageId: 1, metaDataId: 1, content: 'MSG', dataType: 'RAW' };

async function dispatcherTo(partner: HttpPartner, endpoint: string, auth: Partial<Extract<HttpDispatcherConfig['auth'], { type: 'OAUTH2' }>> = {}, config: Partial<HttpDispatcherConfig> = {}): Promise<HttpDispatcher> {
  const dispatcher = new HttpDispatcher({
    url: `${partner.url}/in`, method: 'POST', headers: {}, contentType: 'text/plain', responseTimeout: 5_000, maxResponseBytes: 100,
    auth: { ...CLIENT, endpoint, ...auth }, ...config,
  }, makeMockLogger().logger);
  await dispatcher.onStart();
  return dispatcher;
}

const send = (dispatcher: HttpDispatcher): ReturnType<HttpDispatcher['send']> => dispatcher.send(MESSAGE, new AbortController().signal);
const tokensAt = ({ requests }: HttpPartner): readonly unknown[] => requests.map(({ headers }) => headers.authorization);
const SENT = { ok: true, value: { status: 'SENT', content: 'ok' } };

describe('CONN-OAU-01: an HTTP destination that signs in with OAuth2', () => {
  it('asks for a token once, and sends each message with it', async () => {
    const [issuer, partner] = [await serverThat([token('t1')]), await serverThat([{}])];
    const dispatcher = await dispatcherTo(partner, `${issuer.url}/oauth2?tenant=a`, { clientId: 'h:ü b', clientSecret: 'a+b', scope: 'lab.write lab.read' });
    for (const _message of [1, 2]) expect(await send(dispatcher)).toMatchObject(SENT);

    expect(tokensAt(partner)).toEqual(['Bearer t1', 'Bearer t1']);
    expect(issuer.requests).toHaveLength(1);
    expect(issuer.requests[0]).toMatchObject({
      method: 'POST', url: '/oauth2?tenant=a', body: 'grant_type=client_credentials&scope=lab.write+lab.read',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', authorization: `Basic ${Buffer.from('h%3A%C3%BC+b:a%2Bb').toString('base64')}` },
    });
  });

  it('names itself in the body where the server wants that', async () => {
    const [issuer, partner] = [await serverThat([token('t1')]), await serverThat([{}])];
    expect(await send(await dispatcherTo(partner, issuer.url, { clientAuth: 'BODY', clientSecret: 'a&b', scope: '' }))).toMatchObject(SENT);
    expect(issuer.requests[0]?.body).toBe('grant_type=client_credentials&client_id=hub&client_secret=a%26b');
    expect(tokensAt(issuer)).toEqual([undefined]);
  });

  it.each<[string, Readonly<Record<string, unknown>>, number]>([
    ['a minute before it ends', { expires_in: 3_600 }, 3_540],
    ['at half its life when it is short', { expires_in: 60 }, 30],
    ['by a life given as text', { expires_in: '100' }, 50],
  ])('asks for another one %s', async (_what, life, seconds) => {
    const [issuer, partner] = [await serverThat([token('t1', life), token('t2', life)]), await serverThat([{}])];
    const dispatcher = await dispatcherTo(partner, issuer.url);
    await send(dispatcher);
    now += seconds * 1_000 - 1;
    await send(dispatcher);
    now += 1;
    await send(dispatcher);
    expect(tokensAt(partner)).toEqual(['Bearer t1', 'Bearer t1', 'Bearer t2']);
  });

  it.each([[{}], [{ expires_in: 'soon' }]])('keeps one with the life %j until the partner refuses it, and sends that message again with another', async (life) => {
    const [issuer, partner] = [await serverThat([token('t1', life), token('t2', life)]), await serverThat([{}, { status: 401 }, {}])];
    const dispatcher = await dispatcherTo(partner, issuer.url);
    await send(dispatcher);
    now += 1e12;
    expect(await send(dispatcher)).toMatchObject(SENT);
    expect(tokensAt(partner)).toEqual(['Bearer t1', 'Bearer t1', 'Bearer t2']);
    expect(partner.requests.map(({ body }) => body)).toEqual(['MSG', 'MSG', 'MSG']);
  });

  it('sends a message once with a new token that the partner refuses', async () => {
    const [issuer, partner] = [await serverThat([token('t1'), token('t2')]), await serverThat([{ status: 401 }])];
    const dispatcher = await dispatcherTo(partner, issuer.url);
    for (const _message of [1, 2]) expect(await send(dispatcher)).toMatchObject({ value: { status: 'ERROR', errorMessage: 'HTTP 401' } });
    expect(tokensAt(partner)).toEqual(['Bearer t1', 'Bearer t2']);
  });

  it.each<[string, PartnerAnswer | ((res: http.ServerResponse) => void), string]>([
    ['refuses', { status: 401, body: '{"error":"invalid_client","error_description":"s3cret"}' }, 'gave no token: HTTP 401 (invalid_client)'],
    ['refuses with a code that is none', { status: 400, body: '{"error":"a b<c>"}' }, 'gave no token: HTTP 400.'],
    ['fails', { status: 503, body: 'down' }, 'gave no token: HTTP 503.'],
    ['redirects', { status: 302, headers: { Location: 'http://127.0.0.1:1/' } }, 'gave no token: HTTP 302.'],
    ['answers with a page', { body: '<html>s3cret' }, 'answered HTTP 200 without a bearer token.'],
    ['answers with no token', { body: '{"token_type":"bearer"}' }, 'answered HTTP 200 without a bearer token.'],
    ['answers with one that no header can hold', token('a\r\nX-Evil: 1'), 'answered HTTP 200 without a bearer token.'],
    ['answers with one of another kind', token('t', { token_type: 'mac' }), 'answered HTTP 200 without a bearer token.'],
    ['hangs up', (res) => { res.destroy(); }, 'gave no token: socket hang up.'],
  ])('sends nothing when the server %s, says so, and asks again for the next message', async (_what, answer, said) => {
    const [issuer, partner] = [await serverThat([answer, token('t1')]), await serverThat([{}])];
    const dispatcher = await dispatcherTo(partner, issuer.url);
    const result = await send(dispatcher);
    expect(result).toMatchObject({ ok: false, error: { message: `The OAuth2 server ${said}${said.endsWith('.') ? '' : '.'} The message was not sent.` } });
    expect(JSON.stringify(result)).not.toContain('s3cret');
    expect(partner.requests).toEqual([]);
    expect(await send(dispatcher)).toMatchObject(SENT);
  });

  it('takes a token longer than the answers of the partner may be', async () => {
    const [issuer, partner] = [await serverThat([token('t'.repeat(4_000))]), await serverThat([{}])];
    expect(await send(await dispatcherTo(partner, issuer.url))).toMatchObject(SENT);
  });

  it('asks once for sends whose token is refused while another one renews it', async () => {
    let refuseLate = (): void => undefined;
    const late = new Promise<void>((resolve) => { refuseLate = resolve; });
    const [issuer, partner] = [await serverThat([token('t1'), token('t2'), token('t3')]), await serverThat([
      {}, (res) => { void late.then(() => res.writeHead(401).end()); }, { status: 401 }, {},
    ])];
    const dispatcher = await dispatcherTo(partner, issuer.url);
    await send(dispatcher);
    const slow = send(dispatcher);
    await vi.waitFor(() => { expect(partner.requests).toHaveLength(2); }, UNIT_WAIT);
    expect(await send(dispatcher)).toMatchObject(SENT);
    refuseLate();
    expect(await slow).toMatchObject(SENT);
    expect(await send(dispatcher)).toMatchObject(SENT);
    expect(tokensAt(partner)).toEqual(['Bearer t1', 'Bearer t1', 'Bearer t1', 'Bearer t2', 'Bearer t2', 'Bearer t2']);
    expect(issuer.requests).toHaveLength(2);
  });

  describe('over TLS', () => {
    const shown: unknown[] = [];
    const tls = { ca: TEST_CERT_PEM, cert: TEST_CERT_PEM, key: TEST_KEY_PEM };
    beforeEach(() => { shown.length = 0; });

    async function issuerAndPartner(): Promise<readonly [HttpPartner, HttpPartner]> {
      const give = (res: http.ServerResponse): void => {
        const certificate = (res.req.socket as TLSSocket).getPeerCertificate();
        shown.push(certificate.subject !== undefined);
        res.end(token('t1').body);
      };
      return [await serverThat([give], { secure: true, requestCert: true }), await serverThat([{}], { secure: true })];
    }

    it('trusts a server on another host by the CA of the partner too, and shows it no certificate', async () => {
      const [issuer, partner] = await issuerAndPartner();
      expect(await send(await dispatcherTo(partner, issuer.url, {}, { tls }))).toMatchObject(SENT);
      expect(await send(await dispatcherTo(partner, issuer.url.replace('127.0.0.1', 'localhost'), {}, { tls }))).toMatchObject(SENT);
      expect(shown).toEqual([true, false]);
    });

    it('verifies a server on another host also when the partner is not verified', async () => {
      const [issuer, partner] = await issuerAndPartner();
      const unverified = { rejectUnauthorized: false };
      expect(await send(await dispatcherTo(partner, issuer.url, {}, { tls: unverified }))).toMatchObject(SENT);
      const refused = await send(await dispatcherTo(partner, issuer.url.replace('127.0.0.1', 'localhost'), {}, { tls: unverified }));
      expect(refused).toMatchObject({ ok: false, error: { message: expect.stringMatching(/^The OAuth2 server gave no token: self-signed certificate/) } });
      expect(shown).toEqual([false]);
    });
  });

  it('sends its token, and no other sign-in that the URL or the headers hold', async () => {
    const [issuer, partner] = [await serverThat([token('t1')]), await serverThat([{}])];
    await send(await dispatcherTo(partner, issuer.url, {}, { url: partner.url.replace('//', '//lab:other@'), headers: { authorization: 'Basic eA==' } }));
    expect(tokensAt(partner)).toEqual(['Bearer t1']);
  });
});
