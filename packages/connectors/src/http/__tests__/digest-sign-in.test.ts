// How an HTTP destination signs in with Digest (D-652, #861).

import type * as http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { startPartner, type HttpPartner } from '../../__fixtures__/http-partner.js';
import { makeMockLogger } from '../../__fixtures__/mock-logger.js';
import type { ConnectorMessage } from '../../base.js';
import { digestResponse, readAuthHeader } from '../digest.js';
import { HttpDispatcher } from '../http-dispatcher.js';

const LOGIN = { username: 'hub', password: 's3cret' };
const CHALLENGE = 'Digest realm="LIS", nonce="n1", qop="auth", opaque="o\\"1", algorithm=MD5';

const partners: HttpPartner[] = [];

afterEach(async () => {
  await Promise.all(partners.splice(0).map((partner) => partner.close()));
});

type Answer = (request: http.IncomingMessage, res: http.ServerResponse) => void;

const refuse = (...challenges: readonly string[]): Answer => (_request, res) => { res.writeHead(401, { 'WWW-Authenticate': [...challenges] }).end('sign in'); };
const take: Answer = (_request, res) => { res.end('ok'); };

/** Answers each request with the next of `answers`, and those after them with the last. */
async function partnerThat(...answers: readonly Answer[]): Promise<HttpPartner> {
  let at = 0;
  const partner = await startPartner((res) => {
    (answers[Math.min(at, answers.length - 1)] ?? take)(res.req, res);
    at += 1;
  });
  partners.push(partner);
  return partner;
}

const messageOf = (content: string, variables: Record<string, unknown> = {}): ConnectorMessage =>
  ({ channelId: 'c', messageId: 1, metaDataId: 1, content, dataType: 'RAW', variables });

async function dispatcherTo(url: string, login = LOGIN, headers: Record<string, string> = {}): Promise<HttpDispatcher> {
  const dispatcher = new HttpDispatcher({
    url, method: 'POST', headers, contentType: 'text/plain', responseTimeout: 5_000, maxResponseBytes: 1_000, auth: { type: 'DIGEST', ...login },
  }, makeMockLogger().logger);
  await dispatcher.onStart();
  return dispatcher;
}

const send = (dispatcher: HttpDispatcher, message = messageOf('MSG')): ReturnType<HttpDispatcher['send']> => dispatcher.send(message, new AbortController().signal);

/** The parameters of each request's `Authorization`; undefined for one without. */
function signatures({ requests }: HttpPartner): ReadonlyArray<Readonly<Record<string, string>> | undefined> {
  return requests.map(({ headers }) => (headers.authorization === undefined ? undefined
    : Object.fromEntries(readAuthHeader(headers.authorization)[0]?.params ?? [])));
}

const SENT = { ok: true, value: { status: 'SENT', content: 'ok' } };

describe('CONN-HTTP-05: an HTTP destination that signs in with Digest', () => {
  it('answers what the partner asks when it refuses the message, and sends the message with that', async () => {
    const partner = await partnerThat(refuse(CHALLENGE), take);
    const result = await send(await dispatcherTo(`${partner.url}/in?site=a%20b`));

    expect(result).toMatchObject(SENT);
    expect(partner.requests.map(({ body, url }) => [body, url])).toEqual([['MSG', '/in?site=a%20b'], ['MSG', '/in?site=a%20b']]);
    const [first, second] = signatures(partner);
    const clientNonce = second?.['cnonce'] ?? '';
    const response = digestResponse(LOGIN, 'POST', { algorithm: 'MD5', realm: 'LIS', nonce: 'n1', uri: '/in?site=a%20b', qop: 'auth', count: '00000001', clientNonce });
    expect(clientNonce).toMatch(/^[0-9a-f]{32}$/);
    expect([first, second]).toEqual([undefined, {
      username: 'hub', realm: 'LIS', nonce: 'n1', uri: '/in?site=a%20b', algorithm: 'MD5', qop: 'auth', nc: '00000001', cnonce: clientNonce, response, opaque: 'o"1',
    }]);
  });

  it('signs the messages after it at once, each with a count of its own, until the partner wants another nonce', async () => {
    const partner = await partnerThat(refuse(CHALLENGE), take, take, refuse('Digest realm="LIS", nonce="n2", qop="auth", stale=true'), take);
    const dispatcher = await dispatcherTo(partner.url);
    for (const _message of [1, 2, 3]) expect(await send(dispatcher)).toMatchObject(SENT);
    expect(signatures(partner).map((s) => s && [s['nonce'], s['nc']])).toEqual([
      undefined, ['n1', '00000001'], ['n1', '00000002'], ['n1', '00000003'], ['n2', '00000001'],
    ]);
  });

  it('tries a password that is refused after others were taken once more, as the partner may only want another nonce', async () => {
    const partner = await partnerThat(refuse(CHALLENGE), take, refuse(CHALLENGE));
    const dispatcher = await dispatcherTo(partner.url);
    for (const _message of [1, 2, 3]) await send(dispatcher);
    expect(signatures(partner).map((signature) => signature?.['nc'])).toEqual([undefined, '00000001', '00000002', '00000001', undefined, '00000001']);
  });

  it('tries a refused password once for each send', async () => {
    const partner = await partnerThat(refuse(CHALLENGE));
    const dispatcher = await dispatcherTo(partner.url);
    for (const _message of [1, 2]) expect(await send(dispatcher)).toMatchObject({ ok: true, value: { status: 'ERROR', errorMessage: 'HTTP 401' } });
    expect(signatures(partner).map((s) => s?.['nc'])).toEqual([undefined, '00000001', undefined, '00000001']);
  });

  it('sends once to a partner that takes the message without a sign-in', async () => {
    const partner = await partnerThat(take);
    expect(await send(await dispatcherTo(partner.url))).toMatchObject(SENT);
    expect(signatures(partner)).toEqual([undefined]);
  });

  it.each([
    ['the strongest of several', ['Basic realm="x"', 'Digest realm="r", nonce="a", algorithm=MD5, qop="auth"', 'Digest realm="r", nonce="b", algorithm=SHA-256, qop="auth"'], { nonce: 'b', algorithm: 'SHA-256' }],
    ['one it knows beside one it does not', ['Digest realm="r", nonce="a", algorithm=SHA-1', 'Digest realm="r", nonce="b", algorithm=md5-SESS, qop="auth-int, auth"'], { nonce: 'b', algorithm: 'md5-SESS', qop: 'auth' }],
    ['one for the body too, when nothing less is offered', ['Digest realm="r", nonce="a", qop="auth-int"'], { nonce: 'a', qop: 'auth-int', nc: '00000001' }],
  ])('answers %s', async (_what, challenges, chosen) => {
    const partner = await partnerThat(refuse(...challenges), take);
    await send(await dispatcherTo(partner.url));
    const signature = signatures(partner)[1] ?? {};
    expect(signature).toMatchObject(chosen);
    const { algorithm = 'MD5', realm = '', nonce = '', uri = '', qop, nc: count = '', cnonce: clientNonce = '' } = signature;
    expect(signature['response']).toBe(digestResponse(LOGIN, 'POST', { algorithm, realm, nonce, uri, qop: qop as 'auth', count, clientNonce }, 'MSG'));
  });

  // What a Mirth listener sends as it comes, and with no algorithm chosen.
  it.each([
    ['algorithm="MD5,MD5-sess", qop="auth,auth-int"', { algorithm: 'MD5', qop: 'auth' }],
    ['algorithm="MD5-sess,MD5", qop=""', { algorithm: 'MD5-sess', cnonce: expect.stringMatching(/^[0-9a-f]{32}$/) }],
    ['algorithm="", qop="auth"', { qop: 'auth' }],
  ])('answers a partner that lists its algorithms in one challenge: %s', async (terms, chosen) => {
    const partner = await partnerThat(refuse(`Digest realm="My Realm", nonce="a", ${terms}`), take);
    expect(await send(await dispatcherTo(partner.url))).toMatchObject(SENT);
    const { username: _u, realm: _r, nonce: _n, uri: _i, response: _s, nc: _c, ...said } = signatures(partner)[1] ?? {};
    expect(said).toEqual('qop' in chosen ? { ...chosen, cnonce: expect.any(String) } : chosen);
  });

  it('answers a partner of RFC 2069 without what that does not know', async () => {
    const partner = await partnerThat(refuse('Digest realm="r", nonce="a"'), take);
    await send(await dispatcherTo(partner.url));
    expect(Object.keys(signatures(partner)[1] ?? {})).toEqual(['username', 'realm', 'nonce', 'uri', 'response']);
  });

  it.each([
    ['asks for Basic', 'Basic realm="x"'], ['asks for a hash it does not know', 'Digest realm="r", nonce="a", algorithm=SHA-1'],
    ['asks for a protection it does not know', 'Digest realm="r", nonce="a", qop="token"'], ['gives no nonce', 'Digest realm="r"'],
  ])('sends no password to a partner that %s, and says that it was refused', async (_what, challenge) => {
    const partner = await partnerThat(refuse(challenge));
    expect(await send(await dispatcherTo(partner.url))).toMatchObject({ value: { status: 'ERROR', errorMessage: 'HTTP 401' } });
    expect(signatures(partner)).toEqual([undefined]);
  });

  it('sends no other sign-in first, neither that of the URL nor that of the headers', async () => {
    const partner = await partnerThat(refuse(CHALLENGE), take);
    const url = partner.url.replace('//', '//lab:other@');
    expect(await send(await dispatcherTo(url, LOGIN, { authorization: 'Basic eA==', 'X-Site': 'a' }))).toMatchObject(SENT);
    expect(partner.requests.map(({ headers }) => [headers.authorization?.slice(0, 21), headers['x-site']])).toEqual([[undefined, 'a'], ['Digest username="hub",', 'a']].map(([auth, site]) => [auth?.slice(0, 21), site]));
  });

  it('gives a partner nothing of what another one asked', async () => {
    const [one, two] = [await partnerThat(refuse(CHALLENGE), take), await partnerThat(take)];
    const dispatcher = await dispatcherTo('http://127.0.0.1:${port}/in');
    for (const { url } of [one, two]) expect(await send(dispatcher, messageOf('MSG', { port: new URL(url).port }))).toMatchObject(SENT);
    expect(signatures(two)).toEqual([undefined]);
  });

  it('answers a partner that hangs up while it refuses, as one does that will not read a large message', async () => {
    const partner = await partnerThat((_request, res) => {
      res.writeHead(401, { 'WWW-Authenticate': CHALLENGE, 'Content-Length': 100 });
      res.write('part', () => { res.destroy(); });
    }, take);
    expect(await send(await dispatcherTo(partner.url))).toMatchObject(SENT);
  });

  it('signs with a user name in any characters', async () => {
    const partner = await partnerThat(refuse(CHALLENGE), take);
    const login = { username: 'J\u00fcr"g\\', password: 'gr\u00fcn' };
    expect(await send(await dispatcherTo(partner.url, login))).toMatchObject(SENT);
    const { username = '', cnonce: clientNonce = '', response } = signatures(partner)[1] ?? {};
    expect(Buffer.from(username, 'latin1').toString()).toBe(login.username);
    expect(response).toBe(digestResponse(login, 'POST', { algorithm: 'MD5', realm: 'LIS', nonce: 'n1', uri: '/', qop: 'auth', count: '00000001', clientNonce }));
  });
});
