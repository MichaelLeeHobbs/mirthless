// How an HTTP destination signs in with OAuth2 client credentials (D-653, #861).

import type * as http from 'node:http';
import { getCACertificates, rootCertificates, setDefaultCACertificates, type TLSSocket } from 'node:tls';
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
  vi.unstubAllEnvs();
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

const send = (dispatcher: HttpDispatcher, signal = new AbortController().signal): ReturnType<HttpDispatcher['send']> => dispatcher.send(MESSAGE, signal);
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
    ['refuses', { status: 401, body: '{"error":"invalid_client","error_description":"s3cret"}' }, 'HTTP 401 (invalid_client)'],
    ['refuses with a code that is none', { status: 400, body: '{"error":"a b<c>"}' }, 'HTTP 400'],
    ['fails', { status: 503, body: 'down' }, 'HTTP 503'],
    ['redirects', { status: 302, headers: { Location: 'http://127.0.0.1:1/' } }, 'HTTP 302'],
    ['answers with a page', { body: '<html>s3cret' }, 'its answer has no token'],
    ['answers with no token', { body: '{"token_type":"bearer"}' }, 'its answer has no token'],
    ['answers with one that no header can hold', token('a\r\nX-Evil: 1'), 'its token has characters that a token cannot have'],
    ['answers with one of another kind', token('t', { token_type: 'mac' }), 'its token is not a bearer token'],
    ['hangs up', (res) => { res.destroy(); }, 'socket hang up'],
  ])('sends nothing when the server %s, says so, and asks again for the next message', async (_what, answer, said) => {
    const [issuer, partner] = [await serverThat([answer, token('t1')]), await serverThat([{}])];
    const dispatcher = await dispatcherTo(partner, issuer.url);
    const result = await send(dispatcher);
    expect(result).toMatchObject({ ok: false, error: { message: `The OAuth2 server gave no token: ${said}. The message was not sent.` } });
    expect(JSON.stringify(result)).not.toContain('s3cret');
    expect(partner.requests).toEqual([]);
    expect(await send(dispatcher)).toMatchObject(SENT);
  });

  it.each([
    ['00D!AR8A.x|y:z', {}], ['t1', { token_type: 'BearerToken' }], ['t1', { token_type: undefined }],
  ])('sends the token %j of a server that says %j of it', async (value, more) => {
    const [issuer, partner] = [await serverThat([token(value, more)]), await serverThat([{}])];
    expect(await send(await dispatcherTo(partner, issuer.url))).toMatchObject(SENT);
    expect(tokensAt(partner)).toEqual([`Bearer ${value}`]);
  });

  it('says that the partner got a message whose token it refused, when no other can be had', async () => {
    const [issuer, partner] = [await serverThat([token('t1'), { status: 503 }]), await serverThat([{}, { status: 401 }])];
    const dispatcher = await dispatcherTo(partner, issuer.url);
    await send(dispatcher);
    expect(await send(dispatcher)).toMatchObject({ ok: false, error: {
      message: 'The OAuth2 server gave no token: HTTP 503. The partner had refused the message with the token before (HTTP 401).',
    } });
    expect(partner.requests).toHaveLength(2);
  });

  it('asks once for sends that need a token at the same time', async () => {
    const [issuer, partner] = [await serverThat([token('t1'), token('t2')]), await serverThat([{}])];
    const dispatcher = await dispatcherTo(partner, issuer.url);
    for (const result of await Promise.all([1, 2, 3, 4, 5].map(() => send(dispatcher)))) expect(result).toMatchObject(SENT);
    expect(tokensAt(partner)).toEqual(Array(5).fill('Bearer t1'));
    expect(issuer.requests).toHaveLength(1);
  });

  it('ends a send that is halted while it waits for the server, and another one asks for itself', async () => {
    const [issuer, partner] = [await serverThat([() => undefined, token('t1')]), await serverThat([{}])];
    const dispatcher = await dispatcherTo(partner, issuer.url);
    const halt = new AbortController();
    const halted = send(dispatcher, halt.signal);
    await vi.waitFor(() => { expect(issuer.requests).toHaveLength(1); }, UNIT_WAIT);
    const waiting = send(dispatcher);
    halt.abort();
    expect(await halted).toMatchObject({ ok: false, error: { message: 'The OAuth2 server gave no token: This operation was aborted. The message was not sent.' } });
    expect(await waiting).toMatchObject(SENT);
    expect(issuer.requests).toHaveLength(2);
  });

  it('counts the wait for the server into the time of the send', async () => {
    const [issuer, partner] = [await serverThat([() => undefined]), await serverThat([{}])];
    expect(await send(await dispatcherTo(partner, issuer.url, {}, { responseTimeout: 100 }))).toMatchObject({ ok: false, error: {
      message: 'The OAuth2 server gave no token: The operation was aborted due to timeout. The message was not sent.',
    } });
    expect(partner.requests).toEqual([]);
  });

  it('ends a send that waits for the token of another one when it is halted', async () => {
    let give = (): void => undefined;
    const [issuer, partner] = [await serverThat([(res) => { give = (): void => { res.end(token('t1').body); }; }]), await serverThat([{}])];
    const dispatcher = await dispatcherTo(partner, issuer.url);
    const [first, halt] = [send(dispatcher), new AbortController()];
    await vi.waitFor(() => { expect(issuer.requests).toHaveLength(1); }, UNIT_WAIT);
    const second = send(dispatcher, halt.signal);
    halt.abort();
    expect(await second).toMatchObject({ ok: false, error: { message: 'The OAuth2 server gave no token: This operation was aborted. The message was not sent.' } });
    give();
    expect(await first).toMatchObject(SENT);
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
    const scheme = 'HTTPS';
    const UNVERIFIED = { ok: false, error: { message: expect.stringMatching(/^The OAuth2 server gave no token: self-signed certificate/) as string } };
    const elsewhere = ({ url }: HttpPartner): string => url.replace('127.0.0.1', 'localhost');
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
      expect(await send(await dispatcherTo(partner, issuer.url, {}, { scheme, tls }))).toMatchObject(SENT);
      expect(await send(await dispatcherTo(partner, elsewhere(issuer), {}, { scheme, tls }))).toMatchObject(SENT);
      expect(shown).toEqual([true, false]);
    });

    it('verifies a server on another host also when the partner is not verified', async () => {
      const [issuer, partner] = await issuerAndPartner();
      const unverified = { rejectUnauthorized: false };
      expect(await send(await dispatcherTo(partner, issuer.url, {}, { scheme, tls: unverified }))).toMatchObject(SENT);
      expect(await send(await dispatcherTo(partner, elsewhere(issuer), {}, { scheme, tls: unverified }))).toMatchObject(UNVERIFIED);
      expect(shown).toEqual([false]);
    });

    it('trusts a server with a public certificate while the partner has a CA of its own', async () => {
      const [issuer, partner] = [(await issuerAndPartner())[0], await serverThat([{}])];
      const before = getCACertificates('default');
      try {
        setDefaultCACertificates([TEST_CERT_PEM]);
        expect(await send(await dispatcherTo(partner, elsewhere(issuer), {}, { tls: { ca: rootCertificates[0] } }))).toMatchObject(SENT);
      } finally {
        setDefaultCACertificates(before);
      }
    });

    it('trusts a server by the CA for a partner without TLS, and shows it no certificate', async () => {
      const [issuer, partner] = [(await issuerAndPartner())[0], await serverThat([{}])];
      expect(await send(await dispatcherTo(partner, issuer.url, {}, { tls }))).toMatchObject(SENT);
      expect(shown).toEqual([false]);
    });

    it('gives a partner in no HTTPS mode the public CAs alone', async () => {
      const [issuer, partner] = await issuerAndPartner();
      expect(await send(await dispatcherTo(partner, elsewhere(issuer), {}, { tls }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/^self-signed certificate/) as string } });
    });

    it.each(['http', 'https'])('verifies the server of an %s partner when the environment turns verification off', async (protocol) => {
      const [issuer, secure] = await issuerAndPartner();
      const partner = protocol === 'https' ? secure : await serverThat([{}]);
      vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
      expect(await send(await dispatcherTo(partner, elsewhere(issuer)))).toMatchObject(UNVERIFIED);
      expect(await send(await dispatcherTo(partner, issuer.url, {}, protocol === 'https' ? { scheme } : {}))).toMatchObject(UNVERIFIED);
      expect(issuer.requests).toEqual([]);
    });
  });

  it('sends its token, and no other sign-in that the URL or the headers hold', async () => {
    const [issuer, partner] = [await serverThat([token('t1')]), await serverThat([{}])];
    await send(await dispatcherTo(partner, issuer.url, {}, { url: partner.url.replace('//', '//lab:other@'), headers: { authorization: 'Basic eA==' } }));
    expect(tokensAt(partner)).toEqual(['Bearer t1']);
  });
});
