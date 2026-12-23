// What an HTTP partner answers, and what a caller is answered, through a whole channel (#342).

import { afterEach, describe, expect, it } from 'vitest';
import { CONTENT_TYPE, DEFAULT_MAX_BODY_BYTES } from '@galvanigraph/core-models';
import { freePort } from '../../__fixtures__/free-port.js';
import { startPartner, type HttpPartner, type PartnerAnswer } from '../../__fixtures__/http-partner.js';
import { HttpDispatcher, type HttpDispatcherConfig } from '../../http/http-dispatcher.js';
import { HttpReceiver, type HttpReceiverConfig } from '../../http/http-receiver.js';
import { deployChannel, type ChannelSpec, type DeployedChannel } from './support/e2e-harness.js';

const CHANNEL = '00000000-0000-0000-0000-connhttp0342';

let channel: DeployedChannel | undefined;
let partner: HttpPartner | undefined;

afterEach(async () => {
  await channel?.teardown();
  await partner?.close();
  channel = undefined;
  partner = undefined;
});

function sender(url: string, config: Partial<HttpDispatcherConfig> = {}): HttpDispatcher {
  return new HttpDispatcher({ url, method: 'POST', headers: {}, contentType: 'text/plain', responseTimeout: 5_000, maxResponseBytes: 100_000, ...config });
}

/** Deploys a channel with an HTTP source, and gives the address it takes requests at. */
async function listen(spec: Omit<ChannelSpec, 'channelId' | 'dataType' | 'source'>, config: Partial<HttpReceiverConfig> = {}): Promise<string> {
  const port = await freePort();
  const source = new HttpReceiver({
    host: '127.0.0.1', port, path: '/in', method: 'POST', responseContentType: 'text/plain', responseStatusCode: 200, errorStatusCode: 500,
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES, bodyCharset: 'utf-8', ...config,
  });
  channel = await deployChannel({ channelId: CHANNEL, dataType: 'RAW', source, ...spec });
  return `http://127.0.0.1:${String(port)}/in`;
}

describe('an HTTP destination', () => {
  const ANSWER: PartnerAnswer = { status: 409, headers: { Location: '/orders/7', 'X-Warning': ['late', 'partial'] }, body: 'duplicate' };
  const SCRIPT = "const { statusCode, headers } = $r('Orders'); return statusCode + ' ' + headers.location + ' ' + headers['x-warning'].join('+') + ' ' + msg;";

  it.each(['NEVER', 'ALWAYS'] as const)('CONN-HTTP-07: counts an accepted status as sent and tells the response transformer of it (queue %s)', async (queueMode) => {
    partner = await startPartner(ANSWER);
    const url = await listen({
      destinations: [{ metaDataId: 1, name: 'Orders', connector: sender(partner.url, { acceptedStatusCodes: [409] }), responseTransformer: SCRIPT, queueMode }],
    });

    expect((await fetch(url, { method: 'POST', body: 'order 7' })).status).toBe(200);

    await expect.poll(() => channel?.store.contentOf(1, 1, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe('409 /orders/7 late+partial duplicate');
    expect(channel?.store.connectorMessages.find((c) => c.metaDataId === 1)?.status).toBe('SENT');
    expect(partner.requests.map((r) => r.body)).toEqual(['order 7']);
  });
});
