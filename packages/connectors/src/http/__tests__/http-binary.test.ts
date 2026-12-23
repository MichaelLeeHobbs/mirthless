// Bodies that are no text, kept as base64 in the message and sent as the bytes they were (D-585, #342).

import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import type { DispatchResult, RawMessage } from '../../base.js';
import type { Result } from '@galvanigraph/core-util';
import { freePort } from '../../__fixtures__/free-port.js';
import { startPartner, type HttpPartner, type PartnerAnswer } from '../../__fixtures__/http-partner.js';
import { makeMockLogger, type MockLogger } from '../../__fixtures__/mock-logger.js';
import { HttpDispatcher, type HttpDispatcherConfig } from '../http-dispatcher.js';
import { HttpReceiver, type HttpReceiverConfig } from '../http-receiver.js';

const EVERY_BYTE = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte));
/** Mirth's default. */
const MIRTH_TYPES = 'application/.*(?<!json|xml)$|image/.*|video/.*|audio/.*';

let receiver: HttpReceiver | undefined;
let partner: HttpPartner | undefined;

afterEach(async () => {
  await receiver?.onStop();
  await partner?.close();
  receiver = undefined;
  partner = undefined;
});

interface Exchanged {
  readonly status: number;
  readonly body: Buffer;
  readonly content: string | undefined;
  readonly errors: MockLogger['errors'];
}

/** What one request puts in the message, and what its sender gets when the channel answers with `response`. */
async function exchanged(config: Partial<HttpReceiverConfig>, request: RequestInit, response: string | undefined = 'ok', made: Partial<DispatchResult> = {}): Promise<Exchanged> {
  const { logger, errors } = makeMockLogger();
  const port = await freePort();
  receiver = new HttpReceiver({
    host: '127.0.0.1', port, path: '/', method: 'POST', responseContentType: 'application/pdf', responseStatusCode: 200, errorStatusCode: 500,
    maxBodyBytes: 1_000, bodyCharset: 'utf-8', ...config,
  }, logger);
  const raws: RawMessage[] = [];
  receiver.setDispatcher(async (raw) => {
    raws.push(raw);
    return { ok: true, value: { messageId: 9, response, ...made }, error: null } as Result<DispatchResult>;
  });
  expect((await receiver.onDeploy()).ok).toBe(true);
  expect((await receiver.onStart()).ok).toBe(true);
  const answer = await fetch(`http://127.0.0.1:${String(port)}/`, { method: 'POST', ...request });
  return { status: answer.status, body: Buffer.from(await answer.arrayBuffer()), content: raws[0]?.content, errors };
}

const typed = (type: string, body: Buffer | string = EVERY_BYTE, headers: Record<string, string> = {}): RequestInit =>
  ({ body: typeof body === 'string' ? body : new Uint8Array(body), headers: { 'Content-Type': type, ...headers } });

describe('CONN-HTTP-11: an HTTP source with binaryContentTypes', () => {
  it.each(['application/pdf', 'image/png', 'IMAGE/PNG', 'application/dicom; charset=utf-8'])('keeps each byte of a body of type %s as base64', async (type) => {
    expect(await exchanged({ binaryContentTypes: MIRTH_TYPES }, typed(type))).toMatchObject({ status: 200, content: EVERY_BYTE.toString('base64') });
  });

  it.each(['application/json', 'application/fhir+xml', 'text/plain', 'text/plain; x=image/png'])('reads a body of type %s as text', async (type) => {
    expect((await exchanged({ binaryContentTypes: MIRTH_TYPES }, typed(type, 'Mü'))).content).toBe('Mü');
  });

  it('takes a pattern for the whole type, and a body without a type for text/plain', async () => {
    expect((await exchanged({ binaryContentTypes: 'image/x|image/p' }, typed('image/png', 'a'))).content).toBe('a');
    await receiver?.onStop();
    expect((await exchanged({ binaryContentTypes: 'text/plain' }, { body: new Uint8Array(EVERY_BYTE) })).content).toBe(EVERY_BYTE.toString('base64'));
  });

  it('decompresses the body first, and counts its bytes and not its base64 toward the limit', async () => {
    const whole = Buffer.alloc(1_000, 0xff);
    expect((await exchanged({ binaryContentTypes: 'image/.*' }, typed('image/png', gzipSync(whole), { 'Content-Encoding': 'gzip' }))).content).toBe(whole.toString('base64'));
  });

  it('refuses a binary body of a type that the pattern does not have', async () => {
    const { status, body, content } = await exchanged({ binaryContentTypes: 'image/.*' }, typed('application/pdf'));
    expect({ status, content }).toEqual({ status: 415, content: undefined });
    expect(body.toString()).toContain('binaryContentTypes');
  });
});

describe('CONN-HTTP-11: an HTTP source with responseBinary', () => {
  it('answers with the bytes that its response is the base64 of', async () => {
    const { status, body, errors } = await exchanged({ responseBinary: true }, typed('text/plain', 'a'), EVERY_BYTE.toString('base64'));
    expect({ status, body, errors }).toEqual({ status: 200, body: EVERY_BYTE, errors: [] });
  });

  it('answers nothing for an empty response', async () => {
    expect(await exchanged({ responseBinary: true }, typed('text/plain', 'a'), '')).toMatchObject({ status: 200, body: Buffer.alloc(0) });
  });

  it('answers the error status, and says so in the log, when its response is no base64', async () => {
    const { status, body, errors } = await exchanged({ responseBinary: true, errorStatusCode: 503 }, typed('text/plain', 'a'), 'SMITH, no report');
    expect({ status, body }).toEqual({ status: 503, body: Buffer.alloc(0) });
    expect(JSON.stringify(errors)).toContain('responseBinary');
    expect(JSON.stringify(errors)).not.toContain('SMITH');
  });
});

async function sent(config: Partial<HttpDispatcherConfig>, content: string, answer: PartnerAnswer = {}): ReturnType<HttpDispatcher['send']> {
  partner = await startPartner(answer);
  const dispatcher = new HttpDispatcher({
    url: partner.url, method: 'POST', headers: {}, contentType: 'application/pdf', responseTimeout: 5_000, maxResponseBytes: 1_000, ...config,
  }, makeMockLogger().logger);
  await dispatcher.onStart();
  return dispatcher.send({ channelId: 'c', messageId: 1, metaDataId: 1, content, dataType: 'RAW' }, new AbortController().signal);
}

describe('CONN-HTTP-12: an HTTP destination with binary', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('sends the bytes that its content is the base64 of, with a %s', async (method) => {
    expect(await sent({ binary: true, method }, EVERY_BYTE.toString('base64'))).toMatchObject({ ok: true, value: { status: 'SENT' } });
    expect(partner?.requests).toMatchObject([{ bytes: EVERY_BYTE, headers: { 'content-length': '256', 'content-type': 'application/pdf' } }]);
  });

  it('sends nothing, and lets no queue try again, when its content is no base64', async () => {
    const result = await sent({ binary: true }, 'MSH|^~\\&|');
    expect(result).toMatchObject({ ok: true, value: { status: 'ERROR', final: true, errorMessage: 'The content is not base64: it holds the character U+007C' } });
    expect(partner?.requests).toEqual([]);
  });

  it('does not read the content of a GET, which sends none', async () => {
    expect(await sent({ binary: true, method: 'GET' }, 'MSH|')).toMatchObject({ ok: true, value: { status: 'SENT' } });
  });
});

describe('CONN-HTTP-12: an HTTP destination with responseBinaryContentTypes', () => {
  const TYPES = { responseBinaryContentTypes: MIRTH_TYPES };
  const PDF = { 'Content-Type': 'application/pdf' };

  it.each([200, 422])('stores each byte of a binary answer of status %i as base64, once it is decompressed', async (status) => {
    const result = await sent(TYPES, 'query', { status, headers: { ...PDF, 'Content-Encoding': 'gzip' }, body: gzipSync(EVERY_BYTE) });
    expect(result).toMatchObject({ ok: true, value: { status: status === 200 ? 'SENT' : 'ERROR', content: EVERY_BYTE.toString('base64') } });
    expect(result.ok && result.value).not.toHaveProperty('charsetError');
  });

  it('reads any other answer as text', async () => {
    expect(await sent(TYPES, 'query', { headers: { 'Content-Type': 'application/json' }, body: '"Mü"' })).toMatchObject({ value: { content: '"Mü"' } });
  });

  it('keeps a binary answer in a coding it does not know as it came, and flags it without a word on replaced characters', async () => {
    const result = await sent(TYPES, 'query', { headers: { ...PDF, 'Content-Encoding': 'exi' }, body: EVERY_BYTE });
    expect(result).toMatchObject({ value: { status: 'SENT', content: EVERY_BYTE.toString('base64'), charsetError: 'The answer could not be read as it was sent: it is compressed (exi) and was not decompressed. It is kept as it came, in base64.' } });
  });

  it('counts the bytes and not the base64 toward maxResponseBytes', async () => {
    const whole = Buffer.alloc(1_000, 0xff);
    expect(await sent(TYPES, 'query', { headers: PDF, body: whole })).toMatchObject({ value: { status: 'SENT', content: whole.toString('base64') } });
  });
});
