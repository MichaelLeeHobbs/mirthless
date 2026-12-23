// What an HTTP destination sends as a multipart form (D-650, #861).

import { afterEach, describe, expect, it } from 'vitest';
import { startPartner, type HttpPartner, type ReceivedRequest } from '../../__fixtures__/http-partner.js';
import { makeMockLogger } from '../../__fixtures__/mock-logger.js';
import type { ConnectorMessage } from '../../base.js';
import type { FormPartConfig } from '../form-parts.js';
import { HttpDispatcher, type HttpDispatcherConfig } from '../http-dispatcher.js';

const EVERY_BYTE = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte));

let partner: HttpPartner | undefined;

afterEach(async () => {
  await partner?.close();
  partner = undefined;
});

const messageOf = (content: string, variables: Record<string, unknown> = {}): ConnectorMessage =>
  ({ channelId: 'c', messageId: 7, metaDataId: 1, content, dataType: 'RAW', variables });

async function dispatcherFor(config: Partial<HttpDispatcherConfig>): Promise<HttpDispatcher> {
  partner = await startPartner();
  const dispatcher = new HttpDispatcher({
    url: partner.url, method: 'POST', headers: {}, contentType: 'application/json', responseTimeout: 5_000, maxResponseBytes: 1_000, ...config,
  }, makeMockLogger().logger);
  await dispatcher.onStart();
  return dispatcher;
}

async function sent(formParts: readonly FormPartConfig[], message = messageOf('MSG'), config: Partial<HttpDispatcherConfig> = {}): ReturnType<HttpDispatcher['send']> {
  return (await dispatcherFor({ formParts, ...config })).send(message, new AbortController().signal);
}

function received(): ReceivedRequest {
  const [request] = partner?.requests ?? [];
  if (request === undefined) throw new Error('The partner got nothing');
  return request;
}

/** Each part as it is on the wire, by the boundary that the request names. */
function partsOnTheWire(): readonly string[] {
  const { headers, bytes } = received();
  const boundary = /^multipart\/form-data; boundary=([\w-]{1,70})$/.exec(headers['content-type'] ?? '')?.[1] ?? '';
  const pieces = `\r\n${bytes.toString('latin1')}`.split(`\r\n--${boundary}`);
  expect([boundary === '', pieces[0], pieces.at(-1)]).toEqual([false, '', '--\r\n']);
  return pieces.slice(1, -1).map((piece) => Buffer.from(piece, 'latin1').toString());
}

describe('CONN-HTTP-14: an HTTP destination with formParts', () => {
  it('sends its parts in order as one form, with the message where a part names it', async () => {
    const result = await sent([
      { name: 'mrn', content: '${mrn}' },
      { name: 'report', filename: 'r-${messageId}.txt', contentType: 'text/plain; charset=UTF-8', content: '${msg}' },
    ], messageOf('Grüße\r\n${mrn}', { mrn: 12345 }));

    expect(result).toMatchObject({ ok: true, value: { status: 'SENT' } });
    expect(partsOnTheWire()).toEqual([
      '\r\nContent-Disposition: form-data; name="mrn"\r\n\r\n12345',
      '\r\nContent-Disposition: form-data; name="report"; filename="r-7.txt"\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nGrüße\r\n${mrn}',
    ]);
  });

  it.each(['PUT', 'PATCH', 'DELETE'])('sends one with a %s too', async (method) => {
    await sent([{ name: 'a', content: 'b' }], messageOf(''), { method });
    expect(received().method).toBe(method);
    expect(partsOnTheWire()).toHaveLength(1);
  });

  it('sends the bytes that the content of a part with base64 stands for', async () => {
    await sent([{ name: 'scan', filename: 'scan.bin', contentType: 'image/png', base64: true, content: '${msg}' }], messageOf(EVERY_BYTE.toString('base64')));
    const { bytes, headers } = received();
    const form = await new Response(new Uint8Array(bytes), { headers: { 'Content-Type': headers['content-type'] ?? '' } }).formData();
    const file = form.get('scan') as File;
    expect([file.name, file.type, Buffer.from(await file.arrayBuffer())]).toEqual(['scan.bin', 'image/png', EVERY_BYTE]);
  });

  it('keeps a name and a file name from the message inside their header, as a browser does', async () => {
    const value = 'a"; filename="x"\r\nX-Evil: 1\r\n\r\nbody é';
    await sent([{ name: '${v}', filename: '${v}', content: 'c' }], messageOf('', { v: value }));
    const written = 'a%22; filename=%22x%22%0D%0AX-Evil: 1%0D%0A%0D%0Abody é';
    expect(partsOnTheWire()).toEqual([`\r\nContent-Disposition: form-data; name="${written}"; filename="${written}"\r\n\r\nc`]);
  });

  it('does not let a backslash at the end of a name take the quote after it for a part of the name', async () => {
    await sent([{ name: '${v}', filename: '${v}', content: 'c' }], messageOf('', { v: 'C:\\new\\' }));
    expect(partsOnTheWire()).toEqual(['\r\nContent-Disposition: form-data; name="C:\\new%5C"; filename="C:\\new%5C"\r\n\r\nc']);
  });

  it.each(['', ' '])('sends nothing, and lets no queue try again, for a name that the message fills with %j', async (name) => {
    const result = await sent([{ name: 'a', content: '1' }, { name: '${name}', content: '2' }], messageOf('', { name }));
    expect(result).toMatchObject({ value: { status: 'ERROR', final: true, errorMessage: 'Form part 2 has no name; nothing was sent' } });
    expect(partner?.requests).toEqual([]);
  });

  it.each(['text/plain\r\nX-Evil: 1', 'text/plain\n', 'text/\u0000', 'text/plän'])('sends nothing, and lets no queue try again, for the content type %j', async (type) => {
    const result = await sent([{ name: 'a', content: '1' }, { name: 'b', contentType: '${type}', content: '2' }], messageOf('', { type }));
    expect(result).toMatchObject({ value: { status: 'ERROR', final: true, errorMessage: 'The content type of form part 2 holds a character that a header cannot; nothing was sent' } });
    expect(partner?.requests).toEqual([]);
  });

  it('names no content type where the setting is blank or the message fills it with nothing', async () => {
    await sent([{ name: 'a', filename: '', contentType: ' ', content: '1' }, { name: 'b', contentType: '${type}', content: '2' }], messageOf('', { type: '' }));
    expect(partsOnTheWire()).toEqual(['\r\nContent-Disposition: form-data; name="a"\r\n\r\n1', '\r\nContent-Disposition: form-data; name="b"\r\n\r\n2']);
  });

  it('says that bytes are bytes where nothing says what they are, since a part without a content type is text', async () => {
    await sent([{ name: 'a', base64: true, content: 'AAE=' }, { name: 'b', contentType: '${type}', base64: true, content: 'AAE=' }], messageOf('', { type: '' }));
    expect(partsOnTheWire()).toEqual(['a', 'b'].map((name) => `\r\nContent-Disposition: form-data; name="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n\u0000\u0001`));
  });

  it('keeps a part a file when the message gives it an empty file name', async () => {
    await sent([{ name: 'a', filename: '${file}', content: '1' }], messageOf('', { file: '' }));
    expect(partsOnTheWire()).toEqual(['\r\nContent-Disposition: form-data; name="a"; filename=""\r\n\r\n1']);
  });

  it('sends nothing, and lets no queue try again, for content that is not base64, and quotes none of it', async () => {
    const result = await sent([{ name: 'a', content: 'x' }, { name: 'scan', base64: true, content: '${msg}' }], messageOf('SMITH|1'));
    expect(result).toMatchObject({ value: { status: 'ERROR', final: true, errorMessage: 'Form part 2: The content is not base64: it holds the character U+007C' } });
    expect(partner?.requests).toEqual([]);
  });

  it('has a boundary of its own for each request, so that no content can hold it', async () => {
    const dispatcher = await dispatcherFor({ formParts: [{ name: 'a', content: 'b' }] });
    for (const id of [1, 2]) await dispatcher.send({ ...messageOf(''), messageId: id }, new AbortController().signal);
    expect(new Set(partner?.requests.map((r) => r.headers['content-type'])).size).toBe(2);
  });

  it('sends the message as the body while it has no parts', async () => {
    await sent([], messageOf('{}'));
    expect(received()).toMatchObject({ body: '{}', headers: { 'content-type': 'application/json' } });
  });

  it('names the variables of its parts, but not what it fills in itself', async () => {
    const dispatcher = await dispatcherFor({
      url: 'http://partner/${site}',
      formParts: [{ name: '${field}', filename: '${file}', contentType: '${type}', content: '${msg} ${messageId} ${channelId} ${metaDataId} ${mrn}' }],
    });
    expect([...dispatcher.variablesUsed()].sort()).toEqual(['field', 'file', 'mrn', 'site', 'type']);
  });
});
