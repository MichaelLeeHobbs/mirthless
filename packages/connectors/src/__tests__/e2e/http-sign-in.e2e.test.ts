// Two channels, one of which signs in to the other over a real socket (D-652, D-653).

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { CONTENT_TYPE } from '@galvanigraph/core-models';
import { startPartner } from '../../__fixtures__/http-partner.js';
import { freePort } from '../../__fixtures__/free-port.js';
import { HttpDispatcher, HttpReceiver, type HttpAuthConfig, type HttpDispatcherConfig } from '../../index.js';
import { deployChannel, teardownAll, type DeployedChannel } from './support/e2e-harness.js';

/** Below the limit of a test, so a miss names the wait. */
const DELIVERY_WAIT = { timeout: 10_000, interval: 10 } as const;

const deployed: DeployedChannel[] = [];

afterEach(async () => {
  await teardownAll(deployed.splice(0));
});

const source = (port: number, auth?: HttpAuthConfig): HttpReceiver => new HttpReceiver({
  host: '127.0.0.1', port, path: '/in', method: 'POST', responseContentType: 'text/plain', responseStatusCode: 200,
  errorStatusCode: 500, maxBodyBytes: 1_000_000, bodyCharset: 'utf-8', auth,
});

/** A channel that sends what it gets to a second one, which asks for a sign-in. */
async function deployPair(asked: HttpAuthConfig, auth: HttpDispatcherConfig['auth']): Promise<{ url: string; first: DeployedChannel; second: DeployedChannel }> {
  const [inPort, outPort] = [await freePort(), await freePort()];
  const second = await deployChannel({
    channelId: '00000000-0000-0000-0000-signin000002', dataType: 'RAW', destinations: [], source: source(outPort, asked),
  });
  deployed.push(second);
  const first = await deployChannel({
    channelId: '00000000-0000-0000-0000-signin000001', dataType: 'RAW', source: source(inPort),
    destinations: [{
      metaDataId: 1, name: 'Second',
      connector: new HttpDispatcher({
        url: `http://127.0.0.1:${String(outPort)}/in?site=\${site}`, method: 'POST', headers: {}, contentType: 'text/plain', responseTimeout: 5_000,
        maxResponseBytes: 100_000, auth,
      }),
    }],
    transformer: "$c('site', 'a b'); return String(msg);",
  });
  deployed.push(first);
  return { url: `http://127.0.0.1:${String(inPort)}/in`, first, second };
}

const received = (channel: DeployedChannel): unknown[] => channel.store.contents.filter(({ contentType }) => contentType === CONTENT_TYPE.RAW).map(({ content }) => content);
const sentStatus = (channel: DeployedChannel): unknown[] => channel.store.connectorMessages.filter(({ metaDataId }) => metaDataId === 1).map(({ status }) => status);

const digest = (algorithm: 'MD5' | 'SHA-256'): HttpAuthConfig => ({ type: 'DIGEST', username: 'lab', password: 's3cret', realm: 'LIS', algorithm });

describe('Digest sign-in between an HTTP destination and an HTTP source', () => {
  it.each(['MD5', 'SHA-256'] as const)('delivers each message once with %s', async (algorithm) => {
    const { url, first, second } = await deployPair(digest(algorithm), { type: 'DIGEST', username: 'lab', password: 's3cret' });
    for (const body of ['one', 'zwölf', 'three']) expect((await fetch(url, { method: 'POST', body })).status).toBe(200);

    await vi.waitFor(() => { expect(sentStatus(first)).toEqual(['SENT', 'SENT', 'SENT']); }, DELIVERY_WAIT);
    expect(received(second)).toEqual(['one', 'zwölf', 'three']);
  });

  it('delivers nothing with another password', async () => {
    const { url, first, second } = await deployPair(digest('MD5'), { type: 'DIGEST', username: 'lab', password: 'wrong' });
    await fetch(url, { method: 'POST', body: 'one' });

    await vi.waitFor(() => { expect(sentStatus(first)).toEqual(['ERROR']); }, DELIVERY_WAIT);
    expect(second.store.messageCount()).toBe(0);
  });
});

describe('OAuth2 sign-in of an HTTP destination to an HTTP source that takes a bearer token', () => {
  it('sends nothing without a token, and delivers each message once with one', async () => {
    let isUp = false;
    const issuer = await startPartner((res) => {
      if (isUp) res.end('{"access_token":"t0ken","token_type":"Bearer","expires_in":3600}');
      else res.writeHead(503).end();
    });
    onTestFinished(() => issuer.close());
    const { url, first, second } = await deployPair(
      { type: 'TOKEN', token: 't0ken' },
      { type: 'OAUTH2', endpoint: `${issuer.url}/token`, clientId: 'hub', clientSecret: 's3cret', clientAuth: 'HEADER' },
    );
    await fetch(url, { method: 'POST', body: 'one' });
    await vi.waitFor(() => { expect(sentStatus(first)).toEqual(['ERROR']); }, DELIVERY_WAIT);
    expect(second.store.messageCount()).toBe(0);

    isUp = true;
    for (const body of ['two', 'three']) await fetch(url, { method: 'POST', body });
    await vi.waitFor(() => { expect(sentStatus(first)).toEqual(['ERROR', 'SENT', 'SENT']); }, DELIVERY_WAIT);
    expect(received(second)).toEqual(['two', 'three']);
    expect(issuer.requests).toHaveLength(2);
  });
});
