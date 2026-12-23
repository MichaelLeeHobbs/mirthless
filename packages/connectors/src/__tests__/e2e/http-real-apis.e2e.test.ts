// What an HTTP partner answers, and what a caller is answered, through a whole channel (#342).

import * as http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { CONTENT_TYPE, DEFAULT_MAX_BODY_BYTES } from '@galvanigraph/core-models';
import { freePort } from '../../__fixtures__/free-port.js';
import { startPartner, type HttpPartner, type PartnerAnswer } from '../../__fixtures__/http-partner.js';
import { HttpDispatcher, type HttpDispatcherConfig } from '../../http/http-dispatcher.js';
import { HttpReceiver, type HttpReceiverConfig } from '../../http/http-receiver.js';
import { CaptureDestination, deployChannel, type ChannelSpec, type DeployedChannel } from './support/e2e-harness.js';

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

describe('an HTTP source', () => {
  const REPLY: Partial<HttpReceiverConfig> = { responseStatusCode: '${status}', responseHeaders: { 'X-Order': '${order}' }, responseHeadersVariable: 'replyHeaders' };

  it('CONN-HTTP-09: answers with the status, the headers and the body that scripts made', async () => {
    const url = await listen({
      transformer: 'channelMap.order = msg;',
      destinations: [],
      postprocessor: "channelMap.status = 201; channelMap.replyHeaders = { Location: '/orders/' + channelMap.order, 'Set-Cookie': ['a=1', 'b=2'] }; return 'created';",
    }, REPLY);

    const answer = await fetch(url, { method: 'POST', body: '7' });
    expect(answer.status).toBe(201);
    expect(Object.fromEntries(answer.headers)).toMatchObject({ 'x-order': '7', location: '/orders/7' });
    expect(answer.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    expect(await answer.text()).toBe('created');
  });

  it('CONN-HTTP-09: tells a caller why its message failed, and never of a success', async () => {
    const url = await listen({ filter: 'channelMap.status = msg; return true;', transformer: "throw new Error('no such order');", destinations: [] }, REPLY);

    expect((await fetch(url, { method: 'POST', body: '404' })).status).toBe(404);
    expect((await fetch(url, { method: 'POST', body: '200' })).status).toBe(500);
  });

  it('CONN-HTTP-09: answers the error status when the script that sets one then fails, because its maps go with it', async () => {
    const url = await listen({ transformer: "channelMap.status = '404'; throw new Error('no such order');", destinations: [] }, REPLY);

    expect((await fetch(url, { method: 'POST', body: '7' })).status).toBe(500);
  });

  it('CONN-HTTP-09: lets no value from a message start a header of its own', async () => {
    const url = await listen({ transformer: 'channelMap.order = msg;', destinations: [] }, REPLY);

    const answer = await fetch(url, { method: 'POST', body: '7\r\nSet-Cookie: session=stolen' });
    expect(answer.status).toBe(500);
    expect(answer.headers.getSetCookie()).toEqual([]);
    expect(answer.headers.has('x-order')).toBe(false);
  });

  it('CONN-HTTP-10: gives scripts each value of a repeated parameter and header, and reads one that came once the same way', async () => {
    const sink = new CaptureDestination();
    const url = await listen({
      transformer: "const { queryString, headers } = sourceMap; return [queryString.code].flat().join('+') + ' ' + [queryString.patient].flat().join('+') + ' ' + headers['x-route'].join('+') + ' ' + headers['x-site'];",
      destinations: [{ metaDataId: 1, name: 'Orders', connector: sink }],
    });

    // fetch joins a repeated header into one.
    const status = await new Promise((resolve, reject) => {
      const request = http.request(`${url}?code=B&code=A&patient=7`, { method: 'POST', headers: { 'X-Route': ['lab', 'er'], 'X-Site': 'north' } }, (answer) => { answer.resume(); resolve(answer.statusCode); });
      request.on('error', reject).end('x');
    });
    expect(status).toBe(200);
    expect(sink.lastContent()).toBe('B+A 7 lab+er north');
  });

  it('DATA-CHR-03: hands a scanned image on to a partner, and the PDF that it answers back to the caller, each byte unchanged', async () => {
    const image = Buffer.from(Array.from({ length: 512 }, (_, at) => (at * 7) % 256));
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0x00, 0xff, 0x80, 0x0d, 0x0a, 0xc3])]);
    partner = await startPartner({ headers: { 'Content-Type': 'application/pdf' }, body: pdf });
    const url = await listen({
      responseFrom: 'Archive',
      destinations: [{ metaDataId: 1, name: 'Archive', connector: sender(partner.url, { contentType: 'image/png', binary: true, responseBinaryContentTypes: 'application/pdf' }) }],
    }, { binaryContentTypes: 'image/.*', responseBinary: true, responseContentType: 'application/pdf' });

    const answer = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: new Uint8Array(image) });
    expect([answer.status, answer.headers.get('content-type')]).toEqual([200, 'application/pdf']);
    expect(Buffer.from(await answer.arrayBuffer())).toEqual(pdf);
    expect(partner.requests.map((r) => r.bytes)).toEqual([image]);
  });

  it('CONN-HTTP-13: hands the PDF of a form on to a partner, each byte unchanged, at the address that a field of the form names', async () => {
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\r\n'), Buffer.from([0x00, 0xff, 0x80, 0x0d, 0x0a, 0x2d, 0x2d, 0xc3])]);
    partner = await startPartner({ body: 'stored' });
    const url = await listen({
      transformer: "const { parts } = JSON.parse(msg); channelMap.mrn = parts.find((p) => p.name === 'mrn').content; return parts.find((p) => p.filename).content;",
      destinations: [{ metaDataId: 1, name: 'Archive', connector: sender(`${partner.url}/\${mrn}`, { contentType: 'application/pdf', binary: true }) }],
    }, { readForms: true });
    const form = new FormData();
    form.append('mrn', '12345');
    form.append('report', new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }), 'report.pdf');

    expect((await fetch(url, { method: 'POST', body: form })).status).toBe(200);
    expect(partner.requests.map((r) => [r.url, r.bytes])).toEqual([['/12345', pdf]]);
  });

  it('CONN-HTTP-14: sends on the form that it got, with a field of its own and each byte of the file unchanged', async () => {
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\r\n--'), Buffer.from([0x00, 0xff, 0x80, 0x0d, 0x0a, 0x2d, 0x2d, 0xc3])]);
    partner = await startPartner({ body: 'stored' });
    const url = await listen({
      transformer: "const { parts } = JSON.parse(msg); const file = parts.find((p) => p.filename); channelMap.file = file.filename; channelMap.mrn = parts[0].content; return file.content;",
      destinations: [{
        metaDataId: 1, name: 'Archive',
        connector: sender(partner.url, {
          formParts: [{ name: 'patient', content: 'MRN ${mrn}' }, { name: 'document', filename: '${file}', contentType: 'application/pdf', base64: true, content: '${msg}' }],
        }),
      }],
    }, { readForms: true });
    const form = new FormData();
    form.append('mrn', '12345');
    form.append('report', new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }), 'Befund "Müller".pdf');

    expect((await fetch(url, { method: 'POST', body: form })).status).toBe(200);
    const [request] = partner.requests;
    const got = await new Response(new Uint8Array(request?.bytes ?? []), { headers: { 'Content-Type': request?.headers['content-type'] ?? '' } }).formData();
    const file = got.get('document') as File;
    expect([[...got.keys()], got.get('patient'), file.name, file.type]).toEqual([['patient', 'document'], 'MRN 12345', 'Befund "Müller".pdf', 'application/pdf']);
    expect(Buffer.from(await file.arrayBuffer())).toEqual(pdf);
  });

  it('CONN-HTTP-08: takes the methods it is set to, tells the scripts which, and refuses the others', async () => {
    const sink = new CaptureDestination();
    const url = await listen({ transformer: "return sourceMap.method + ' ' + sourceMap.path;", destinations: [{ metaDataId: 1, name: 'Orders', connector: sink }] },
      { method: ['GET', 'DELETE'], matchSubpaths: true });

    expect((await fetch(`${url}/7`)).status).toBe(200);
    expect((await fetch(`${url}/8`, { method: 'DELETE' })).status).toBe(200);
    const refused = await fetch(url, { method: 'POST', body: 'x' });
    expect([refused.status, refused.headers.get('allow')]).toEqual([405, 'GET, DELETE']);
    expect(sink.received.map((m) => m.content)).toEqual(['GET /in/7', 'DELETE /in/8']);
  });
});
