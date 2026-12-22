// D-301 for the HTTP settings of #455: each is carried, or the preview names it, and what would
// change a message holds the channel.

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/db.js', () => ({ db: {} }));
vi.mock('../../lib/event-emitter.js', () => ({ emitEvent: vi.fn() }));

import type { MirthConvertResult } from '../mirth-import.service.js';
import { validateConnectorProperties } from '../connector-validation.service.js';
import {
  CHANNEL_READER, NO_QUEUE, convertChannel, destinationSettings as sent, expectHeld, expectWarned, sourceSettings as answered, xml,
} from '../../../test/mirth-channel.js';

/** Mirth's defaults for a new HTTP Sender and HTTP Listener, which a test changes by name. */
const SENDER: Readonly<Record<string, string>> = {
  host: 'http://partner.example/in', useProxyServer: 'false', proxyAddress: '', proxyPort: '', method: 'post', headers: '', parameters: '',
  useHeadersVariable: 'false', headersVariable: '', useParametersVariable: 'false', parametersVariable: '',
  responseXmlBody: 'false', responseParseMultipart: 'true', responseIncludeMetadata: 'false', multipart: 'false',
  useAuthentication: 'false', content: '${message.encodedData}', contentType: 'text/plain', dataTypeBinary: 'false', charset: 'UTF-8', socketTimeout: '30000',
};
const LISTENER: Readonly<Record<string, string>> = {
  xmlBody: 'false', parseMultipart: 'true', includeMetadata: 'false', binaryMimeTypes: '', responseContentType: 'text/plain', responseDataTypeBinary: 'false',
  responseStatusCode: '', responseHeaders: '', responseHeadersVariable: '', useResponseHeadersVariable: 'false', charset: 'UTF-8', contextPath: '', timeout: '30000', staticResources: '',
};

const table = (...rows: ReadonlyArray<readonly [string, string]>): string =>
  rows.map(([name, value]) => `<entry><string>${name}</string><list><string>${value}</string></list></entry>`).join('');

function sender(changed: Readonly<Record<string, string>> = {}, enabled = true): MirthConvertResult {
  return convertChannel(CHANNEL_READER, {
    transport: 'HTTP Sender', className: 'http.HttpDispatcherProperties', enabled, properties: NO_QUEUE + xml({ ...SENDER, ...changed }),
  });
}

const httpListener = (settings: Readonly<Record<string, string>>, responseVariable: string): MirthConvertResult => convertChannel({
  transport: 'HTTP Listener', className: 'http.HttpReceiverProperties',
  properties: '<listenerConnectorProperties version="4.5.0"><host>0.0.0.0</host><port>8081</port></listenerConnectorProperties>'
    + `<sourceConnectorProperties version="4.5.0"><responseVariable>${responseVariable}</responseVariable></sourceConnectorProperties>${xml(settings)}`,
});

function listener(changed: Readonly<Record<string, string>> = {}, responseVariable = 'Auto-generate (After source transformer)'): MirthConvertResult {
  return httpListener({ ...LISTENER, ...changed }, responseVariable);
}

describe('an HTTP Sender', () => {
  it('with Mirth\'s defaults says in its Content-Type that it sends UTF-8, as Mirth does, and warns about nothing', () => {
    const result = sender();
    expect(result).toMatchObject({ warnings: [], holds: {} });
    expect(sent(result)).toEqual({ url: 'http://partner.example/in', method: 'POST', headers: {}, parameters: {}, contentType: 'text/plain; charset=UTF-8', responseTimeout: 30000 });
  });

  it.each([
    ['headers', { useHeadersVariable: 'true', headersVariable: 'hdrs', headers: table(['X-Old', 'unused']) }, 'takes its headers from the map variable "hdrs"'],
    ['query parameters', { useParametersVariable: 'true', parametersVariable: 'args', parameters: table(['old', 'unused']) }, 'takes its query parameters from the map variable "args"'],
  ])('that takes its %s from a map variable holds the channel, and sends none of those Mirth ignores then', (_what, changed, text) => {
    const result = sender(changed);
    expectHeld(result, text);
    expect(sent(result)).toMatchObject({ headers: {}, parameters: {} });
  });

  it.each([
    ['a multipart form', { multipart: 'true' }, 'as a file of a multipart form'],
    ['content it decodes from base64', { dataTypeBinary: 'true' }, 'decodes its content from base64'],
    ['its parameters as a form', { contentType: 'application/x-www-form-urlencoded', parameters: table(['id', '1']) }, 'sends its parameters as the body'],
    ['another charset', { charset: 'windows-1252' }, 'writes windows-1252'],
    ['the charset its Content-Type names', { contentType: 'text/xml; charset=ISO-8859-1' }, 'writes ISO-8859-1'],
    ['no charset, which is ISO-8859-1 in Mirth', { charset: 'NONE' }, 'writes ISO-8859-1'],
  ])('that sends %s holds the channel', (_what, changed, text) => {
    expectHeld(sender(changed), text);
  });

  it('never names a charset it does not write', () => {
    expect(sent(sender({ contentType: 'text/xml; charset="ISO-8859-1"; x=1' }))['contentType']).toBe('text/xml; x=1; charset=UTF-8');
    expect(sent(sender({ contentType: 'text/xml; charset=utf-8', charset: 'windows-1252' }))['contentType']).toBe('text/xml; charset=UTF-8');
    expect(sent(sender({ contentType: 'application/json; ' }))['contentType']).toBe('application/json; charset=UTF-8');
    expect(sent(sender({ contentType: 'text/xml; charset=utf-8;' }))['contentType']).toBe('text/xml; charset=UTF-8');
  });

  it('leaves the Content-Type of binary content, and one a message fills, as written', () => {
    expect(sent(sender({ contentType: 'application/pdf', dataTypeBinary: 'true' }))['contentType']).toBe('application/pdf');
    expect(sent(sender({ contentType: '${type}' }))['contentType']).toBe('${type}');
  });

  it.each(['get', 'delete'])('that sends no body with a %s is not held for how it would write one', (method) => {
    expect(sender({ method, multipart: 'true', dataTypeBinary: 'true', charset: 'windows-1252' })).toMatchObject({ warnings: [], holds: {} });
  });

  it('sends no body with a DELETE, as in Mirth: with no template the message would go', () => {
    expect(sent(sender({ method: 'delete' }))['template']).toBe('');
  });

  it('that compresses its content holds the channel', () => {
    expectHeld(sender({ headers: table(['Content-Encoding', 'gzip']) }), 'compresses its content with gzip');
    expect(sender({ method: 'get', headers: table(['Content-Encoding', 'gzip']) }).holds).toEqual({});
  });

  it('sends the Content-Type of its setting, not of its header table, as in Mirth', () => {
    const settings = sent(sender({ headers: table(['content-type', 'text/xml'], ['X-Key', 'k']) }));
    expect(settings['headers']).toEqual({ 'X-Key': 'k' });
    expect(settings['contentType']).toBe('text/plain; charset=UTF-8');
  });

  it('keeps the headers and parameters of an export before Mirth 3.2, which has no lists of values', () => {
    const row = '<entry><string>X-Key</string><string>k</string></entry>';
    expect(sent(sender({ headers: row, parameters: row }))).toMatchObject({ headers: { 'X-Key': 'k' }, parameters: { 'X-Key': 'k' } });
  });

  it('that is disabled in Mirth warns and holds nothing', () => {
    expectWarned(sender({ multipart: 'true' }, false), 'as a file of a multipart form');
  });

  it.each([
    ['a proxy', { useProxyServer: 'true', proxyAddress: 'proxy.example' }, 'through a proxy'],
    ['an XML form of the answer', { responseXmlBody: 'true' }, 'wraps the answer in XML for scripts'],
    ['an XML form of the answer and what came with it', { responseXmlBody: 'true', responseIncludeMetadata: 'true' }, 'wraps the answer in XML, with its status and headers, for scripts'],
    ['an XML form of the answer in an export of Mirth 3.0', { includeHeadersInResponse: 'true' }, 'wraps the answer in XML, with its status and headers, for scripts'],
    ['the server\'s default charset', { charset: 'DEFAULT_ENCODING' }, 'default charset'],
    ['no limit on the wait for an answer', { socketTimeout: '0' }, 'waits for an answer without a limit in Mirth; GalvaniGraph gives up on a send after 5 minutes'],
    ['a wait longer than any send may take', { socketTimeout: '600000' }, 'waits up to 600000 ms for an answer in Mirth; GalvaniGraph gives up on a send after 5 minutes'],
    ['a wait written in a way the deploy does not fill', { socketTimeout: '$wait' }, 'waits "$wait" for an answer'],
  ])('with %s warns', (_what, changed, text) => {
    expectWarned(sender(changed), text);
  });

  it('never names the proxy, whose address can hold a login', () => {
    expect(sender({ useProxyServer: 'true', proxyAddress: 'user:secret@proxy' }).warnings.join()).not.toContain('secret');
  });

  it('carries how long it waits for an answer', () => {
    const result = sender({ socketTimeout: '5000' });
    expect(result.warnings).toEqual([]);
    expect(sent(result)['responseTimeout']).toBe(5000);
    expect(validateConnectorProperties('HTTP', 'destination', sent(result)).ok).toBe(true);
    expect(sent(sender({ socketTimeout: '600000' }))['responseTimeout']).toBe(300000);
  });

  it('keeps a wait that the configuration map fills', () => {
    const result = sender({ socketTimeout: '${wait}' });
    expect(sent(result)['responseTimeout']).toBe('${wait}');
    expectWarned(result, '${wait} (responseTimeout)');
  });
});

describe('an HTTP Listener', () => {
  it('with Mirth\'s defaults says in its answer\'s Content-Type that it is UTF-8, and that it takes one method', () => {
    const result = listener();
    expect(result.holds).toEqual({});
    expect(result.warnings).toHaveLength(2);
    expect(answered(result)).toMatchObject({ responseContentType: 'text/plain; charset=UTF-8' });
    expectWarned(result, 'takes only POST');
  });

  it('that gives the channel an XML document of the request holds it', () => {
    expectHeld(listener({ xmlBody: 'true' }), 'an XML document of the request, its multipart parts read');
    expectHeld(listener({ xmlBody: 'true', parseMultipart: 'false', includeMetadata: 'true' }), 'an XML document of the request, with its headers and parameters');
  });

  it('that did so in an export of Mirth 3.0, which had another name for it, holds it', () => {
    const { xmlBody: _xml, parseMultipart: _parts, includeMetadata: _metadata, ...old } = LISTENER;
    const of = (bodyOnly: string): MirthConvertResult => httpListener({ ...old, bodyOnly }, 'None');
    expectHeld(of('false'), 'an XML document of the request, with its headers and parameters in Mirth');
    expect(of('true').holds).toEqual({});
  });

  it('says nothing of the XML settings while they are off', () => {
    expect(listener({ includeMetadata: 'true' }).warnings).toHaveLength(2);
  });

  it('whose answer is decoded from base64 holds the channel, unless it answers nothing', () => {
    expectHeld(listener({ responseDataTypeBinary: 'true', responseContentType: 'application/pdf' }), 'decodes its answer from base64');
    expect(answered(listener({ responseDataTypeBinary: 'true', responseContentType: 'application/pdf' }))['responseContentType']).toBe('application/pdf');
    expect(listener({ responseDataTypeBinary: 'true' }, 'None').holds).toEqual({});
  });

  it('whose status a message fills holds the channel: a caller told of a failure would be told 200', () => {
    const result = listener({ responseStatusCode: '${status}' });
    expectHeld(result, 'answers with the status ${status}');
    expect(answered(result)).not.toHaveProperty('responseStatusCode');
  });

  it('names the headers of its answer, never their values', () => {
    const result = listener({ responseHeaders: table(['X-Key', 'secret'], ['Location', '/x']) });
    expectWarned(result, 'the headers X-Key, Location');
    expect(result.warnings.join()).not.toContain('secret');
  });

  it.each([
    ['answer headers of a map variable', { useResponseHeadersVariable: 'true', responseHeadersVariable: 'hdrs', responseHeaders: table(['X-Old', 'unused']) }, 'the headers in the map variable "hdrs"'],
    ['another charset for its answer', { charset: 'windows-1252' }, 'answers in windows-1252'],
    ['the server\'s default charset for its answer', { charset: 'DEFAULT_ENCODING' }, 'answers in the Mirth server\'s default charset'],
    ['static resources', { staticResources: '<com.mirth.connect.connectors.http.HttpStaticResource><contextPath>/a</contextPath></com.mirth.connect.connectors.http.HttpStaticResource><com.mirth.connect.connectors.http.HttpStaticResource><contextPath>/b</contextPath></com.mirth.connect.connectors.http.HttpStaticResource>' }, 'serves static resources (/a, /b)'],
    ['a time limit of its own', { timeout: '60000' }, 'closes a connection after 60000 ms'],
    ['no time limit', { timeout: '0' }, 'never closes a connection for being without traffic'],
  ])('with %s warns', (_what, changed, text) => {
    expectWarned(listener(changed), text);
  });

  it('never names a charset its answer is not in', () => {
    expect(answered(listener({ charset: 'ISO-8859-1', responseContentType: 'text/xml; charset=ISO-8859-1' }))['responseContentType']).toBe('text/xml; charset=UTF-8');
  });
});
