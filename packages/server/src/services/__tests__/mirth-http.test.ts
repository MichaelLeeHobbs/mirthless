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

const BINARY_TYPES = 'application/.*(?<!json|xml)$|image/.*|video/.*|audio/.*';

/** Mirth's defaults for a new HTTP Sender and HTTP Listener, which a test changes by name. */
const SENDER: Readonly<Record<string, string>> = {
  host: 'http://partner.example/in', useProxyServer: 'false', proxyAddress: '', proxyPort: '', method: 'post', headers: '', parameters: '',
  useHeadersVariable: 'false', headersVariable: '', useParametersVariable: 'false', parametersVariable: '',
  responseXmlBody: 'false', responseParseMultipart: 'true', responseIncludeMetadata: 'false', multipart: 'false',
  useAuthentication: 'false', content: '${message.encodedData}', contentType: 'text/plain', dataTypeBinary: 'false', charset: 'UTF-8', socketTimeout: '30000',
  responseBinaryMimeTypes: BINARY_TYPES.replace('<', '&lt;'), responseBinaryMimeTypesRegex: 'true',
};
const LISTENER: Readonly<Record<string, string>> = {
  xmlBody: 'false', parseMultipart: 'true', includeMetadata: 'false', binaryMimeTypes: BINARY_TYPES.replace('<', '&lt;'), binaryMimeTypesRegex: 'true', responseContentType: 'text/plain', responseDataTypeBinary: 'false',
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
    expect(sent(result)).toEqual({ url: 'http://partner.example/in', method: 'POST', headers: {}, parameters: {}, contentType: 'text/plain; charset=UTF-8', responseTimeout: 30000, responseBinaryContentTypes: BINARY_TYPES });
    expect(validateConnectorProperties('HTTP', 'destination', sent(result)).ok).toBe(true);
  });

  it('that decodes its content from base64 does so here, and says what becomes of content that is none', () => {
    const result = sender({ contentType: 'application/pdf', dataTypeBinary: 'true' });
    expect(result.holds).toEqual({});
    expectWarned(result, 'makes such a message an ERROR');
    expect(sent(result)).toMatchObject({ binary: true, contentType: 'application/pdf' });
    expect(validateConnectorProperties('HTTP', 'destination', sent(result)).ok).toBe(true);
  });

  it.each([
    ['the start of each', 'application/pdf, image/ ,', 'false', '(?:application/pdf|image/).*'],
    ['a start with a character of patterns', 'application/a+b', 'false', '(?:application/a\\+b).*'],
    ['a pattern', 'image/\\w+', 'true', 'image/\\w+'],
    ['none', '', 'true', undefined],
  ])('keeps answers of its binary types as base64: %s', (_what, responseBinaryMimeTypes, responseBinaryMimeTypesRegex, pattern) => {
    const result = sender({ responseBinaryMimeTypes, responseBinaryMimeTypesRegex });
    expect(result.warnings).toEqual([]);
    expect(sent(result)['responseBinaryContentTypes']).toBe(pattern);
  });

  it.each([['image/\\p{Alpha}+', 'means something else in Java'], ['${types}', 'filled in Mirth'], ['$types', 'filled in Mirth'], ['$!{types}', 'filled in Mirth'], ['image/(', 'does not compile here']])('says that it reads binary answers as text when the pattern cannot be carried: %s', (responseBinaryMimeTypes, why) => {
    const result = sender({ responseBinaryMimeTypes });
    expectWarned(result, 'reads them as text until responseBinaryContentTypes is set');
    expectWarned(result, why);
    expect(sent(result)).not.toHaveProperty('responseBinaryContentTypes');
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
    ['its parameters as a form', { contentType: 'application/x-www-form-urlencoded', parameters: table(['id', '1']) }, 'sends its parameters as the body'],
    ['another charset', { charset: 'windows-1252' }, 'writes windows-1252'],
    ['the charset its Content-Type names', { contentType: 'text/xml; charset=ISO-8859-1' }, 'writes ISO-8859-1'],
    ['no charset, which is ISO-8859-1 in Mirth', { charset: 'NONE' }, 'writes ISO-8859-1'],
  ])('that sends %s holds the channel', (_what, changed, text) => {
    expectHeld(sender(changed), text);
  });

  it('sends its content as the one file of a multipart form, as in Mirth (D-650)', () => {
    const text = sender({ multipart: 'true', contentType: 'text/xml' });
    expect(text).toMatchObject({ warnings: [], holds: {} });
    expect(sent(text)['formParts']).toEqual([{ name: 'file', filename: '${channelId}-${messageId}-${metaDataId}.tmp', contentType: 'text/xml; charset=UTF-8', content: '${msg}' }]);

    const pdf = sender({ multipart: 'true', contentType: 'application/pdf', dataTypeBinary: 'true' });
    expectWarned(pdf, 'decodes its content from base64');
    expect(sent(pdf)['formParts']).toEqual([{ name: 'file', filename: '${channelId}-${messageId}-${metaDataId}.tmp', contentType: 'application/pdf', base64: true, content: '${msg}' }]);
    expect(sent(pdf)).not.toHaveProperty('binary');
    expect(validateConnectorProperties('HTTP', 'destination', sent(pdf)).ok).toBe(true);
  });

  it('says what a form does otherwise with a content type that a message fills', () => {
    const filled = sender({ multipart: 'true', contentType: '${type}' });
    expectWarned(filled, 'a multipart form with a content type that a message fills. Mirth adds its charset to one without');
    for (const clear of [{ contentType: '${type}; charset=utf-8' }, { contentType: '${type}', dataTypeBinary: 'true' }, { contentType: 'text/xml' }]) {
      expect(sender({ multipart: 'true', ...clear }).warnings.join()).not.toContain('that a message fills');
    }
    expectWarned(sender({ multipart: 'true', contentType: '$mime' }), '$mime (formParts), which GalvaniGraph cannot fill');
  });

  it('says that a form names its own Content-Type, and not that of the headers', () => {
    const headers = table(['content-type', 'text/plain'], ['X-Site', 'a']);
    const form = sender({ multipart: 'true', headers });
    expectWarned(form, 'without the Content-Type of its headers');
    expect(sent(form)['headers']).toEqual({ 'X-Site': 'a' });
    expect(sender({ headers }).warnings).toEqual([]);
  });

  it('says that a sign-in without a user name does not deploy', () => {
    const login = { useAuthentication: 'true', authenticationType: 'Basic', password: 's3cret' };
    expectWarned(sender({ ...login, username: '' }), 'signs in without a user name');
    expect(sender({ ...login, username: 'lab' }).warnings).toEqual([]);
    expect(sender({ ...login, useAuthentication: 'false', username: '' }).warnings).toEqual([]);
  });

  it('names no charset for a form that Mirth writes in the default of its server', () => {
    const form = sender({ multipart: 'true', charset: 'NONE' });
    expectWarned(form, "wrote the Mirth server's default charset");
    expect(form.holds).toEqual({});
  });

  it.each(['put', 'patch'])('sends no form with a %s, which Mirth does with a POST only', (method) => {
    expect(sent(sender({ method, multipart: 'true' }))).not.toHaveProperty('formParts');
  });

  it('never names a charset it does not write', () => {
    expect(sent(sender({ contentType: 'text/xml; charset="ISO-8859-1"; x=1' }))['contentType']).toBe('text/xml; x=1; charset=UTF-8');
    expect(sent(sender({ contentType: 'text/xml; charset=utf-8', charset: 'windows-1252' }))['contentType']).toBe('text/xml; charset=UTF-8');
    expect(sent(sender({ contentType: 'application/json; ' }))['contentType']).toBe('application/json; charset=UTF-8');
    expect(sent(sender({ contentType: 'text/xml; charset=utf-8;' }))['contentType']).toBe('text/xml; charset=UTF-8');
  });

  it('leaves a Content-Type that a message fills as written', () => {
    expect(sent(sender({ contentType: '${type}' }))['contentType']).toBe('${type}');
  });

  it.each(['get', 'delete'])('that sends no body with a %s is not held for how it would write one', (method) => {
    const result = sender({ method, multipart: 'true', dataTypeBinary: 'true', charset: 'windows-1252' });
    expect(result).toMatchObject({ warnings: [], holds: {} });
    expect(sent(result)).not.toHaveProperty('binary');
    expect(sent(result)).not.toHaveProperty('formParts');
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
    expectWarned(sender({ charset: 'windows-1252' }, false), 'writes windows-1252');
  });

  it.each([
    ['a proxy', { useProxyServer: 'true', proxyAddress: 'proxy.example' }, 'through a proxy'],
    ['an XML form of the answer', { responseXmlBody: 'true' }, 'wraps the answer in XML for scripts'],
    ['an XML form of the answer and what came with it', { responseXmlBody: 'true', responseIncludeMetadata: 'true' }, 'wraps the answer in XML, with its status and headers, for scripts'],
    ['an XML form of the answer in an export of Mirth 3.0', { includeHeadersInResponse: 'true' }, 'wraps the answer in XML, with its status and headers, for scripts'],
    ['the server\'s default charset', { charset: 'DEFAULT_ENCODING' }, 'default charset'],
    ['no limit on the wait for an answer', { socketTimeout: '0' }, 'waits for an answer without a limit in Mirth; GalvaniGraph gives up after 5 minutes unless responseTimeout is set higher'],
    ['a wait longer than a timer can run', { socketTimeout: '2147483648' }, 'waits up to 2147483648 ms for an answer in Mirth; GalvaniGraph gives up after 5 minutes'],
    ['a wait written in a way the deploy does not fill', { socketTimeout: '$wait' }, 'waits "$wait" for an answer'],
  ])('with %s warns', (_what, changed, text) => {
    expectWarned(sender(changed), text);
  });

  it('never names the proxy, whose address can hold a login', () => {
    expect(sender({ useProxyServer: 'true', proxyAddress: 'user:secret@proxy' }).warnings.join()).not.toContain('secret');
  });

  it.each([5_000, 600_000, 2_147_483_647])('carries how long it waits for an answer: %i ms', (wait) => {
    const result = sender({ socketTimeout: String(wait) });
    expect(result.warnings).toEqual([]);
    expect(sent(result)['responseTimeout']).toBe(wait);
    expect(validateConnectorProperties('HTTP', 'destination', sent(result)).ok).toBe(true);
  });

  it('keeps a wait that the configuration map fills', () => {
    const result = sender({ socketTimeout: '${wait}' });
    expect(sent(result)['responseTimeout']).toBe('${wait}');
    expectWarned(result, '${wait} (responseTimeout)');
  });
});

describe('an HTTP Listener', () => {
  it('with Mirth\'s defaults says in its answer\'s Content-Type that it is UTF-8, and takes every method', () => {
    const result = listener();
    expect(result.holds).toEqual({});
    expect(result.warnings).toHaveLength(1);
    expect(answered(result)).toMatchObject({ responseContentType: 'text/plain; charset=UTF-8', method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] });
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
    expect(listener({ includeMetadata: 'true' }).warnings).toHaveLength(1);
  });

  it('whose answer is decoded from base64 has it decoded here, unless it answers nothing', () => {
    const result = listener({ responseDataTypeBinary: 'true', responseContentType: 'application/pdf' });
    expect(result.holds).toEqual({});
    expectWarned(result, 'answers 500 (errorStatusCode) to such a one');
    expect(answered(result)).toMatchObject({ responseBinary: true, responseContentType: 'application/pdf' });
    expect(validateConnectorProperties('HTTP', 'source', answered(result)).ok).toBe(true);
    expect(answered(listener({ responseDataTypeBinary: 'true' }, 'None'))).not.toHaveProperty('responseBinary');
  });

  it('keeps bodies of its binary types as base64, or says that it refuses them', () => {
    expect(answered(listener())).toMatchObject({ binaryContentTypes: BINARY_TYPES });
    expect(answered(listener({ binaryMimeTypes: '' }))).not.toHaveProperty('binaryContentTypes');
    expectWarned(listener({ binaryMimeTypes: 'image/\\p{Alpha}+' }), 'refuses them (415) until binaryContentTypes is set');
  });

  it.each(['true', 'false'])('refuses binary bodies, and says so, when its binary types are filled in Mirth: regular expression %s', (binaryMimeTypesRegex) => {
    const result = listener({ binaryMimeTypes: '$types', binaryMimeTypesRegex });
    expectWarned(result, 'refuses them (415) until binaryContentTypes is set');
    expect(answered(result)).not.toHaveProperty('binaryContentTypes');
  });

  it.each(['${status}', '$status', '$!{status}'])('whose status a message fills has it filled here: %s', (status) => {
    const result = listener({ responseStatusCode: status });
    expect(result.holds).toEqual({});
    expectWarned(result, 'lost here when that script then throws');
    expect(answered(result)).toMatchObject({ responseStatusCode: '${status}' });
    expect(validateConnectorProperties('HTTP', 'source', answered(result)).ok).toBe(true);
  });

  it.each([['$http-status', '${http-status}'], ['${http-status}', '${http-status}'], ['${codes}[0]', '${codes}[0]']])('reads a hyphen as part of a name, as Mirth does: %s', (status, filled) => {
    expect(answered(listener({ responseStatusCode: status }))).toMatchObject({ responseStatusCode: filled });
  });

  it('says that a message that failed never gets a status below 400', () => {
    expectWarned(listener({ responseStatusCode: '${status}' }), 'For a message that failed, one below 400 is answered in Mirth, and GalvaniGraph answers 500');
  });

  it.each(["${maps.get('status')}", '$status.code', '$codes[0]', '#if($failed)500#end'])('whose status Mirth works out holds the channel: a caller told of a failure would be told 200: %s', (status) => {
    const result = listener({ responseStatusCode: status });
    expectHeld(result, `answers with the status ${status}`);
    expect(answered(result)).not.toHaveProperty('responseStatusCode');
  });

  it('with a status of its own says that Mirth gives it for a message that failed too', () => {
    const result = listener({ responseStatusCode: '202' });
    expect(answered(result)).toMatchObject({ responseStatusCode: 202 });
    expectWarned(result, 'answers 202 in Mirth also when the message failed');
  });

  it('with a status of its own says nothing of that when it answers on receipt, before a message can fail', () => {
    const result = listener({ responseStatusCode: '202' }, 'Auto-generate (Before processing)');
    expect(answered(result)).toMatchObject({ responseStatusCode: 202 });
    expect(result.warnings.join()).not.toContain('answers 202');
  });

  it('answers with its headers, and fills them', () => {
    const result = listener({ responseHeaders: table(['X-Key', 'secret'], ['Location', '/orders/$id'], ['X-Cost', '$5']), responseContentType: '${type}' });
    expect(result).toMatchObject({ holds: {}, warnings: [expect.stringContaining('415'), expect.stringContaining('let it say charset=UTF-8')] });
    expect(answered(result)).toMatchObject({ responseHeaders: { 'Content-Type': '${type}', 'X-Key': 'secret', Location: '/orders/${id}', 'X-Cost': '$5' } });
    expect(validateConnectorProperties('HTTP', 'source', answered(result)).ok).toBe(true);
  });

  it.each([['application/${type}', 'false', 2], ['text/${type}; charset=UTF-8', 'false', 1], ['application/${type}', 'true', 1]])('asks for the charset only in a Content-Type that has none: %s, binary %s', (responseContentType, responseDataTypeBinary, warnings) => {
    expect(listener({ responseContentType, responseDataTypeBinary }, 'None').warnings).toHaveLength(warnings);
  });

  it('takes its headers from a map variable, and none of those Mirth ignores then', () => {
    const result = listener({ useResponseHeadersVariable: 'true', responseHeadersVariable: 'hdrs', responseHeaders: table(['X-Old', 'unused']) });
    expect(result.warnings).toHaveLength(1);
    expect(answered(result)).toMatchObject({ responseHeadersVariable: 'hdrs' });
    expect(answered(result)).not.toHaveProperty('responseHeaders');
  });

  it.each([
    ['the server sets itself', table(['Content-Length', '7']), 'Content-Length'],
    ['has a name that a message fills', table(['X-${name}', 'secret']), 'X-${name}'],
    ['Mirth works out', table(['X-Date', "${date.get('yyyy')}secret"]), 'X-Date'],
    ['cannot be joined into one', '<entry><string>Set-Cookie</string><list><string>a=secret</string><string>b=2</string></list></entry>', 'Set-Cookie'],
  ])('leaves out a header that %s and names it, never its value', (_what, responseHeaders, name) => {
    const result = listener({ responseHeaders });
    expectWarned(result, `the header ${name}`);
    expect(result.warnings.join()).not.toContain('secret');
    expect(answered(result)).not.toHaveProperty('responseHeaders');
  });

  it('that answers on receipt leaves out what no script has set by then', () => {
    const changed = { responseStatusCode: '${status}', responseContentType: '${type}', responseHeaders: table(['Location', '${id}'], ['X-Kept', 'yes']) };
    const result = listener(changed, 'Auto-generate (Before processing)');
    expect(result.holds).toEqual({});
    expect(answered(result)).toMatchObject({ responseHeaders: { 'X-Kept': 'yes' } });
    expect(answered(result)).not.toHaveProperty('responseStatusCode');
    expectWarned(result, 'the status ${status}');
    expectWarned(result, 'the header Location');
    const byVariable = listener({ useResponseHeadersVariable: 'true', responseHeadersVariable: 'hdrs' }, 'Auto-generate (Before processing)');
    expectWarned(byVariable, 'the headers in the map variable "hdrs"');
    expect(answered(byVariable)).not.toHaveProperty('responseHeadersVariable');
  });

  it.each([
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
