// A multipart form as one JSON message (D-649, #861). Anyone who reaches the source can send one.

import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import type { DispatchResult, RawMessage } from '../../base.js';
import type { Result } from '@galvanigraph/core-util';
import { freePort } from '../../__fixtures__/free-port.js';
import { makeMockLogger } from '../../__fixtures__/mock-logger.js';
import { MAX_MIME_HEADER_BYTES, MAX_MIME_PARTS } from '../../mime-header.js';
import { HttpReceiver, type HttpReceiverConfig } from '../http-receiver.js';

const EVERY_BYTE = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte));
const TYPE = 'multipart/form-data; boundary=b';
const ENDS_EARLY = 'The form ends before its last boundary';

let receiver: HttpReceiver | undefined;

afterEach(async () => {
  await receiver?.onStop();
  receiver = undefined;
});

interface Received {
  readonly status: number;
  readonly answer: string;
  readonly content: string | undefined;
  readonly log: string;
}

async function received(request: RequestInit, config: Partial<HttpReceiverConfig> = {}): Promise<Received> {
  const { logger, errors, warnings } = makeMockLogger();
  const port = await freePort();
  receiver = new HttpReceiver({
    host: '127.0.0.1', port, path: '/', method: 'POST', responseContentType: 'text/plain', responseStatusCode: 200, errorStatusCode: 500,
    maxBodyBytes: 5_000_000, bodyCharset: 'utf-8', readForms: true, ...config,
  }, logger);
  const raws: RawMessage[] = [];
  receiver.setDispatcher(async (raw) => {
    raws.push(raw);
    return { ok: true, value: { messageId: 9, response: 'ok' }, error: null } as Result<DispatchResult>;
  });
  expect((await receiver.onDeploy()).ok).toBe(true);
  expect((await receiver.onStart()).ok).toBe(true);
  const answer = await fetch(`http://127.0.0.1:${String(port)}/`, { method: 'POST', ...request });
  return { status: answer.status, answer: await answer.text(), content: raws[0]?.content, log: JSON.stringify([errors, warnings]) };
}

const bytes = (...pieces: ReadonlyArray<string | Buffer>): Buffer => Buffer.concat(pieces.map((piece) => Buffer.from(piece as string)));
/** Each part is its header lines, and its content. */
const form = (...parts: ReadonlyArray<readonly [string, string | Buffer]>): Buffer =>
  bytes(...parts.flatMap(([header, content]) => ['--b\r\n', header, '\r\n\r\n', content, '\r\n']), '--b--\r\n');
const sent = (body: Buffer, contentType = TYPE): RequestInit => ({ body: new Uint8Array(body), headers: { 'Content-Type': contentType } });
const field = (name: string): string => `Content-Disposition: form-data; name="${name}"`;
const file = (type: string): string => `${field('f')}; filename="a.bin"\r\nContent-Type: ${type}`;

async function partsOf(body: Buffer, config?: Partial<HttpReceiverConfig>): Promise<unknown> {
  const { status, content } = await received(sent(body), config);
  expect(status).toBe(200);
  return (JSON.parse(content!) as { parts: unknown }).parts;
}

describe('CONN-HTTP-13: an HTTP source with readForms', () => {
  it('makes one message of the fields and files that a browser sends, in their order', async () => {
    const data = new FormData();
    data.append('mrn', '12345');
    data.append('note', 'Mü\r\nline 2');
    data.append('report', new Blob([EVERY_BYTE], { type: 'application/pdf' }), 'Mü "a".pdf');
    data.append('report', new Blob(['MSH|^~\\&|'], { type: 'application/hl7-v2+er7' }), 'a.hl7');

    const { status, content } = await received({ body: data });

    expect(status).toBe(200);
    expect(JSON.parse(content!)).toEqual({
      parts: [
        { name: 'mrn', content: '12345' },
        { name: 'note', content: 'Mü\r\nline 2' },
        { name: 'report', filename: 'Mü %22a%22.pdf', contentType: 'application/pdf', base64: true, content: EVERY_BYTE.toString('base64') },
        { name: 'report', filename: 'a.hl7', contentType: 'application/hl7-v2+er7', content: 'MSH|^~\\&|' },
      ],
    });
  });

  it.each(['text/csv', 'application/json', 'application/fhir+xml', 'x-application/hl7-v2+er7', 'APPLICATION/XML; charset=utf-8'])('reads a part of type %s as text', async (type) => {
    expect(await partsOf(form([file(type), 'Mü']))).toEqual([{ name: 'f', filename: 'a.bin', contentType: type, content: 'Mü' }]);
  });

  it.each(['application/octet-stream', 'image/png', 'application/dicom', 'nonsense'])('keeps the bytes of one of type %s, also when they would be text', async (type) => {
    expect(await partsOf(form([file(type), 'abc']))).toEqual([{ name: 'f', filename: 'a.bin', contentType: type, base64: true, content: 'YWJj' }]);
  });

  it('goes by binaryContentTypes when that is set, for a part without a type as for text/plain', async () => {
    const body = form([field('a'), 'abc'], [file('image/png'), 'abc'], [file('text/csv'), 'abc']);
    expect(await partsOf(body, { binaryContentTypes: 'text/.*' })).toMatchObject([{ base64: true, content: 'YWJj' }, { content: 'abc' }, { base64: true }]);
  });

  it('reads text in the charset of its part, then in bodyCharset, and keeps every part as base64 with that one', async () => {
    const latin = Buffer.from('Mü', 'latin1');
    const body = form([field('a'), latin], [file('text/plain; charset=utf-8'), 'Mü']);
    expect(await partsOf(body, { bodyCharset: 'latin1' })).toMatchObject([{ content: 'Mü' }, { content: 'Mü' }]);
    await receiver?.onStop();
    expect(await partsOf(body, { bodyCharset: 'base64' })).toMatchObject([{ base64: true, content: latin.toString('base64') }, { base64: true }]);
  });

  it('ends a part only at a whole boundary on a line of its own', async () => {
    const content = 'x\r\n--bc\r\n--b x\r\n--b-\r\n--b--x\r\n --b\r\n\n--b\r\n--';
    expect(await partsOf(form([field('a'), content], [field('b'), '']))).toEqual([{ name: 'a', content }, { name: 'b', content: '' }]);
  });

  it('takes what may stand before, between and after the parts', async () => {
    const body = bytes('preamble\r\n--b \t\r\n', field('a'), '\r\n\r\n1\r\n--b--\r\nepilogue\r\n--b\r\n', field('c'), '\r\n\r\n2');
    expect(await partsOf(body)).toEqual([{ name: 'a', content: '1' }]);
    await receiver?.onStop();
    expect(await partsOf(Buffer.from('--b--'))).toEqual([]);
    await receiver?.onStop();
    expect(await partsOf(Buffer.from('--b\r\n\r\n--b--\r\n'))).toEqual([]);
  });

  it.each([
    ['a quoted boundary with a space', 'Multipart/Form-Data; charset=utf-8; boundary="b c"', 'b c'],
    ['a boundary of regular expression characters', 'multipart/form-data; boundary=(b+)*', '(b+)*'],
  ])('takes %s', async (_what, contentType, boundary) => {
    const { content } = await received(sent(bytes(`--${boundary}\r\n`, field('a'), `\r\n\r\n1\r\n--${boundary}--`), contentType));
    expect(JSON.parse(content!)).toEqual({ parts: [{ name: 'a', content: '1' }] });
  });

  it.each([
    ['in a charset (RFC 5987)', "Content-Disposition: form-data; name=f; filename*=UTF-8''M%C3%BC%22.pdf", 'Mü".pdf'],
    ['in ISO-8859-1', Buffer.from('Content-Disposition: form-data; name=f; filename="Mü.pdf"', 'latin1').toString('latin1'), 'Mü.pdf'],
    ['with an escaped quote', 'content-disposition:form-data;name="f";filename="a\\"b\\\\c.pdf"', 'a"b\\c.pdf'],
    ['that is the path of a Windows client', 'Content-Disposition: form-data; name="f"; filename="C:\\temp\\new\\a.pdf"', 'C:\\temp\\new\\a.pdf'],
    ['written both ways, of which the one in a charset counts (RFC 6266)', "Content-Disposition: form-data; name=f; filename=\"=?utf-8?B?TcO8LnBkZg==?=\"; filename*=utf-8''M%C3%BC.pdf", 'Mü.pdf'],
    ['that ends in a letter whose last byte is a blank in ISO-8859-1', Buffer.from('Content-Disposition: form-data; name=f; filename=voilà').toString('latin1'), 'voilà'],
  ])('reads a file name %s', async (_what, header, filename) => {
    const body = bytes('--b\r\n', Buffer.from(header, 'latin1'), '\r\n\r\nabc\r\n--b--');
    expect(await partsOf(body)).toEqual([{ name: 'f', filename, content: 'abc' }]);
  });

  it('decodes a part that came as base64, as mail libraries send files', async () => {
    const encoded = EVERY_BYTE.toString('base64').replace(/.{76}/g, '$&\r\n');
    const [pdf, note] = [`${file('application/pdf')}\r\nContent-Transfer-Encoding: BASE64`, `${field('note')}\r\nContent-Transfer-Encoding: base64`];
    expect(await partsOf(form([pdf, encoded], [note, Buffer.from('Mü').toString('base64')]))).toMatchObject([{ base64: true, content: EVERY_BYTE.toString('base64') }, { content: 'Mü' }]);
  });

  it.each(['7bit', '8BIT', 'binary'])('takes a part whose bytes are as they are: %s', async (encoding) => {
    expect(await partsOf(form([`${field('a')}\r\nContent-Transfer-Encoding: ${encoding}`, 'Mü=C3']))).toEqual([{ name: 'a', content: 'Mü=C3' }]);
  });

  it('leaves out the name of a part that has none, and keeps the part', async () => {
    expect(await partsOf(form(['Content-Type: text/plain', 'abc']))).toEqual([{ contentType: 'text/plain', content: 'abc' }]);
  });

  it('decompresses a form first', async () => {
    const { content } = await received({ body: new Uint8Array(gzipSync(form([field('a'), '1']))), headers: { 'Content-Type': TYPE, 'Content-Encoding': 'gzip' } });
    expect(content).toBe('{"parts":[{"name":"a","content":"1"}]}');
  });

  it.each(['text/plain', 'multipart/mixed; boundary=b', 'multipart/form-datax; boundary=b'])('reads a body of type %s as it does without the setting', async (type) => {
    const body = form([field('a'), '1']);
    expect((await received(sent(body, type))).content).toBe(body.toString());
  });

  it('is off by default: the form is its own text', async () => {
    const body = form([field('a'), '1']);
    expect((await received(sent(body), { readForms: undefined })).content).toBe(body.toString());
  });

  it.each([
    ['is cut short in a part', bytes('--b\r\n', field('a'), '\r\n\r\nJane Doe'), TYPE, ENDS_EARLY],
    ['is cut short after a boundary', bytes('--b\r\n', field('a'), '\r\n\r\nJane Doe\r\n--b'), TYPE, ENDS_EARLY],
    ['has no parts and no end', Buffer.from('Jane Doe'), TYPE, ENDS_EARLY],
    ['is empty', Buffer.alloc(0), TYPE, ENDS_EARLY],
    ['has a part without the empty line after its header', bytes('--b\r\n', field('a'), '\r\nJane Doe\r\n--b--'), TYPE, 'Part 1 of the form has no header, or no empty line after it'],
    ['has such a part with an empty line further on', form([field('a'), 'x'], [`${field('b')}\r\nJane Doe`, 'more']), TYPE, 'Part 2 of the form has no header, or no empty line after it'],
    ['has such a part with line ends of its own', form([`${field('b')}\n\nJane Doe`, 'more']), TYPE, 'Part 1 of the form has no header, or no empty line after it'],
    ['has a part without a header', form(['\r\nJane Doe', 'more']), TYPE, 'Part 1 of the form has no header, or no empty line after it'],
    ['has a part that begins in the middle of a header', form([` Jane Doe\r\n${field('b')}`, 'more']), TYPE, 'Part 1 of the form has no header, or no empty line after it'],
    ['has a part that says it is base64 and is not', form([`${field('b')}\r\nContent-Transfer-Encoding: base64`, 'Jane|Doe']), TYPE, 'Part 1 of the form is not the base64 that its Content-Transfer-Encoding says'],
    ['names no boundary', form([field('a'), 'Jane Doe']), 'multipart/form-data', 'The Content-Type of the form names no boundary, or one of more than 70 characters'],
    ['names a boundary that is too long', form([field('a'), 'Jane Doe']), `multipart/form-data; boundary=${'b'.repeat(71)}`, 'The Content-Type of the form names no boundary, or one of more than 70 characters'],
    ['names another boundary', form([field('a'), 'Jane Doe']), 'multipart/form-data; boundary=c', ENDS_EARLY],
  ])('refuses a form that %s, and stores nothing of it', async (_what, body, contentType, reason) => {
    const { status, answer, content, log } = await received(sent(body, contentType));
    expect([status, content, answer]).toEqual([400, undefined, reason]);
    expect(answer + log).not.toContain('Jane');
  });

  it('refuses a part that is not valid in its charset, and says which one it is and nothing of it', async () => {
    const { status, answer, content, log } = await received(sent(form([field('a'), 'x'], [field('ssn'), Buffer.from('J\xfcrgen', 'latin1')])));
    expect([status, content]).toEqual([415, undefined]);
    expect(answer).toMatch(/^Part 2 of the form is not valid utf-8\./);
    expect(answer + log).not.toMatch(/ssn|rgen/);
  });

  it.each([
    ['in a charset that the server does not know', 'Content-Type: text/plain; charset=klingon; name="Jane Doe.txt"', 'Part 1 of the form declares a character set that the server does not know'],
    ['in an encoding that it does not decode', 'Content-Transfer-Encoding: quoted-printable; x="Jane"', 'Part 1 of the form has a Content-Transfer-Encoding other than base64, 7bit, 8bit and binary'],
  ])('refuses a part %s, and quotes nothing of its header', async (_what, header, reason) => {
    const { status, answer, content, log } = await received(sent(form([`${field('a')}\r\n${header}`, 'x'])));
    expect([status, content, answer]).toEqual([415, undefined, reason]);
    expect(log).not.toMatch(/Jane|klingon/);
  });

  it('takes as many parts as the limit, and refuses one more', async () => {
    const many = (count: number): Buffer => form(...Array.from({ length: count }, () => [field('a'), ''] as const));
    expect(await partsOf(many(MAX_MIME_PARTS))).toHaveLength(MAX_MIME_PARTS);
    await receiver?.onStop();
    expect(await received(sent(many(MAX_MIME_PARTS + 1)))).toMatchObject({ status: 413, content: undefined });
  });

  it('refuses parts whose headers are too long together', async () => {
    const half = 'X'.repeat(MAX_MIME_HEADER_BYTES / 2);
    expect(await received(sent(form([`${field('a')}\r\nX: ${half}`, ''], [`${field('b')}\r\nX: ${half}`, ''])))).toMatchObject({ status: 413, content: undefined });
  });

  it('refuses a form over maxBodyBytes', async () => {
    expect(await received(sent(form([field('a'), 'x'.repeat(1_000)])), { maxBodyBytes: 1_000 })).toMatchObject({ status: 413, content: undefined });
  });

  it('looks for the longest boundary there may be in time that follows the size of the form', async () => {
    const boundary = '-'.repeat(70);
    const content = '-'.repeat(4_900_000);
    const body = bytes(`--${boundary}\r\n`, field('a'), `\r\n\r\n${content}\r\n--${boundary}--`);
    const { status, content: message } = await received(sent(body, `multipart/form-data; boundary=${boundary}`));
    expect([status, message]).toEqual([200, JSON.stringify({ parts: [{ name: 'a', content }] })]);
  });

  // Quadratic work on these would take minutes, past the limit of a test.
  it.each([
    ['lines that begin as a boundary does', '\r\n--bx'.repeat(800_000)],
    ['boundaries with many blanks after them', `\r\n--b${' '.repeat(2_400_000)}x`.repeat(2)],
    ['line ends', '\r\n'.repeat(2_400_000)],
  ])('reads a part of many %s in time that follows its size', async (_what, content) => {
    expect(await partsOf(form([field('a'), content]))).toEqual([{ name: 'a', content }]);
  });
});
