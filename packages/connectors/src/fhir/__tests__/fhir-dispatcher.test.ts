import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { ConnectorMessage } from '../../base.js';
import {
  FhirDispatcher,
  buildFhirUrl,
  buildHeaders,
  extractResourceId,
  resourceTypeOf,
  type FhirDispatcherConfig,
} from '../fhir-dispatcher.js';
import { startPartner, type HttpPartner, type PartnerAnswer } from '../../__fixtures__/http-partner.js';
import { makeMockLogger } from '../../__fixtures__/mock-logger.js';

function makeConfig(overrides?: Partial<FhirDispatcherConfig>): FhirDispatcherConfig {
  return {
    baseUrl: `${partner.url}/r4`,
    resourceType: 'Patient',
    method: 'POST',
    authType: 'NONE',
    authConfig: {},
    format: 'json',
    timeout: 30_000,
    maxResponseBytes: 1_000,
    headers: {},
    ...overrides,
  };
}

function makeMessage(overrides?: Partial<ConnectorMessage>): ConnectorMessage {
  return {
    channelId: 'ch-1',
    messageId: 1,
    metaDataId: 1,
    content: '{"resourceType":"Patient","name":[{"family":"Doe"}]}',
    dataType: 'FHIR',
    ...overrides,
  };
}

function makeSignal(aborted = false): AbortSignal {
  if (aborted) return AbortSignal.abort();
  return new AbortController().signal;
}

let partner: HttpPartner;

/** The server that `makeConfig` names, which answers each request with this. */
async function answers(answer: PartnerAnswer): Promise<void> {
  await partner.close();
  partner = await startPartner(answer);
}

beforeEach(async () => { partner = await startPartner({ status: 201, body: '{}' }); });

afterEach(async () => { await partner.close(); });

describe('buildFhirUrl', () => {
  it('builds URL with resource type', () => {
    expect(buildFhirUrl('https://fhir.example.com/r4', 'Patient')).toBe('https://fhir.example.com/r4/Patient');
  });

  it('strips trailing slash from base URL', () => {
    expect(buildFhirUrl('https://fhir.example.com/r4/', 'Observation')).toBe('https://fhir.example.com/r4/Observation');
  });

  it('appends the resource id for instance-level operations', () => {
    expect(buildFhirUrl('https://fhir.example.com/r4', 'Patient', 'p1')).toBe('https://fhir.example.com/r4/Patient/p1');
  });

  it('rejects a resource id that would rewrite the request path', () => {
    expect(() => buildFhirUrl('https://fhir.example.com/r4', 'Patient', '../../admin')).toThrow(/Invalid FHIR resource id/);
    expect(() => buildFhirUrl('https://fhir.example.com/r4', 'Patient', 'p1?evil=1')).toThrow(/Invalid FHIR resource id/);
    expect(() => buildFhirUrl('https://fhir.example.com/r4', 'Patient', 'a/b')).toThrow(/Invalid FHIR resource id/);
  });

  it('does not quote the id it rejects', () => {
    expect(() => buildFhirUrl('https://fhir.example.com/r4', 'Patient', 'DOE JOHN')).toThrow(/^Invalid FHIR resource id$/);
  });

  it.each(['.', '..'])('rejects "%s", which a URL reads as a step of the path', (id) => {
    expect(() => buildFhirUrl('https://fhir.example.com/r4', 'Patient', id)).toThrow(/Invalid FHIR resource id/);
  });

  it.each(['a.b', '1.2.840', '...', '-'])('keeps "%s" as the last step of the path', (id) => {
    expect(new URL(buildFhirUrl('https://fhir.example.com/r4', 'Patient', id)).pathname).toBe(`/r4/Patient/${id}`);
  });
});

describe('extractResourceId', () => {
  it('reads id from a JSON resource', () => {
    expect(extractResourceId('{"resourceType":"Patient","id":"abc"}', 'json')).toBe('abc');
  });

  it('returns undefined for JSON without an id', () => {
    expect(extractResourceId('{"resourceType":"Patient"}', 'json')).toBeUndefined();
  });

  it('returns undefined for invalid JSON', () => {
    expect(extractResourceId('not json', 'json')).toBeUndefined();
  });

  it('reads id from an XML resource', () => {
    expect(extractResourceId('<Patient><id value="xyz"/></Patient>', 'xml')).toBe('xyz');
  });

  it.each([
    ['in single quotes', "<Patient><id value='xyz'/></Patient>"],
    ['in an element with an end tag', '<Patient><id value="xyz"></id></Patient>'],
    ['with other attributes', '<Patient><id extension-value="no" id="no" value = "xyz" /></Patient>'],
    ['with another attribute that holds one', `<Patient><id id=' value="no"' value="xyz"/></Patient>`],
    ['with another prefix for the same namespace', '<f:Patient xmlns:f="http://hl7.org/fhir" xmlns="http://hl7.org/fhir"><id value="xyz"/></f:Patient>'],
    ['that declares the namespace itself', '<f:Patient xmlns:f="http://hl7.org/fhir"><id xmlns="http://hl7.org/fhir" value="xyz"/></f:Patient>'],
    ['after one of another namespace', '<Patient xmlns="http://hl7.org/fhir"><id xmlns="urn:x" value="no"/><id value="xyz"/></Patient>'],
    ['with the prefix of the resource', '<f:Patient xmlns:f="http://hl7.org/fhir"><f:id value="xyz"/></f:Patient>'],
    ['after a declaration and comments that name another', '<?xml version="1.0"?><!-- <a> --><Patient><!-- <a/> <id value="no"/> --><?a <id value="no"/> ?><id value="xyz"/></Patient>'],
    ['after other elements', '<Patient><meta><versionId value="1"/></meta><active value="true"/><id value="xyz"/></Patient>'],
    ['after a contained resource with its own', '<Patient><contained><Practitioner><id value="no"/></Practitioner></contained><id value="xyz"/></Patient>'],
    ['after an attribute that holds a tag', '<Patient><name value="a > b <id"/><id value="xyz"/></Patient>'],
    ['before a contained resource with its own', '<Patient><id value="xyz"/><contained><Practitioner><id value="no"/></Practitioner></contained></Patient>'],
  ])('reads the id of an XML resource %s', (_what, content) => {
    expect(extractResourceId(content, 'xml')).toBe('xyz');
  });

  it.each([
    ['only a contained resource has one', '<Patient><contained><Practitioner><id value="no"/></Practitioner></contained></Patient>'],
    ['only a comment has one', '<Patient><!-- <a/> <id value="no"/> --></Patient>'],
    ['only character data has one', '<Patient><text><![CDATA[<a/></text><id value="no"/>]]></text></Patient>'],
    ['only another namespace has one', '<f:Patient xmlns:f="http://hl7.org/fhir"><id value="no"/></f:Patient>'],
    ['another element after it has one', '<Patient/><Patient><id value="no"/></Patient>'],
    ['it has no value', '<Patient><id/></Patient>'],
    ['its value is empty', '<Patient><id value=""/></Patient>'],
    ['the tag before it has no end', '<Patient><name value="><id value=no/></Patient>'],
  ])('finds no id in an XML resource when %s', (_what, content) => {
    expect(extractResourceId(content, 'xml')).toBeUndefined();
  });

  it.each(['json', 'xml'] as const)('reads the id of a resource in %s after a byte order mark', (format) => {
    const content = format === 'json' ? '{"resourceType":"Patient","id":"xyz"}' : '<Patient><id value="xyz"/></Patient>';
    expect(extractResourceId(`${String.fromCharCode(0xfeff)}${content}`, format)).toBe('xyz');
  });

  it('reads no id of a contained resource in JSON', () => {
    expect(extractResourceId('{"resourceType":"Patient","contained":[{"resourceType":"Practitioner","id":"no"}]}', 'json')).toBeUndefined();
  });

  it.each([
    ['comments that do not end', `<Patient>${'<!--'.repeat(250_000)}`],
    ['quotes that do not end', `<Patient>${'<a b="'.repeat(200_001)}`],
    ['an id with a very long tag', `<Patient><id${' a'.repeat(500_000)}/></Patient>`],
    ['an id with a very long attribute name', `<Patient><id ${'a'.repeat(1_000_000)}/></Patient>`],
    ['ids of another namespace', `<Patient ${'a="b" '.repeat(1_000)}>${'<id xmlns="x"/>'.repeat(50_000)}</Patient>`],
    ['elements without an id', `<Patient>${'<a/>'.repeat(250_000)}</Patient>`],
  ])('reads %s in one pass', (_what, content) => {
    const started = performance.now();
    expect(extractResourceId(content, 'xml')).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('returns undefined for XML without an id', () => {
    expect(extractResourceId('<Patient><name>Doe</name></Patient>', 'xml')).toBeUndefined();
  });
});

describe('buildHeaders', () => {
  it('sets FHIR JSON content type', () => {
    const headers = buildHeaders(makeConfig({ format: 'json' }));
    expect(headers['Content-Type']).toBe('application/fhir+json');
    expect(headers['Accept']).toBe('application/fhir+json');
  });

  it('sets FHIR XML content type', () => {
    const headers = buildHeaders(makeConfig({ format: 'xml' }));
    expect(headers['Content-Type']).toBe('application/fhir+xml');
    expect(headers['Accept']).toBe('application/fhir+xml');
  });

  it('adds Basic auth header', () => {
    const headers = buildHeaders(makeConfig({
      authType: 'BASIC',
      authConfig: { username: 'user', password: 'pass' },
    }));
    expect(headers['Authorization']).toBe(`Basic ${btoa('user:pass')}`);
  });

  it('adds Bearer auth header', () => {
    const headers = buildHeaders(makeConfig({
      authType: 'BEARER',
      authConfig: { token: 'my-token' },
    }));
    expect(headers['Authorization']).toBe('Bearer my-token');
  });

  it('adds API key header', () => {
    const headers = buildHeaders(makeConfig({
      authType: 'API_KEY',
      authConfig: { headerName: 'X-Api-Key', apiKey: 'secret123' },
    }));
    expect(headers['X-Api-Key']).toBe('secret123');
  });

  it('includes custom headers', () => {
    const headers = buildHeaders(makeConfig({ headers: { 'X-Custom': 'value' } }));
    expect(headers['X-Custom']).toBe('value');
  });

  it('does not add auth header for NONE', () => {
    const headers = buildHeaders(makeConfig({ authType: 'NONE' }));
    expect(headers['Authorization']).toBeUndefined();
  });
});

describe('FhirDispatcher.onDeploy', () => {
  it('succeeds with valid config', async () => {
    const dispatcher = new FhirDispatcher(makeConfig());
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(true);
  });

  it('fails when baseUrl is empty', async () => {
    const dispatcher = new FhirDispatcher(makeConfig({ baseUrl: '' }));
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(false);
  });

  it('fails when baseUrl is invalid', async () => {
    const dispatcher = new FhirDispatcher(makeConfig({ baseUrl: 'not-a-url' }));
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(false);
  });

  it.each(['https://fhir.example.com/r4?tenant=1', 'https://fhir.example.com/r4#x'])('fails when a query or fragment would come before the resource type: %s', async (baseUrl) => {
    expect(await new FhirDispatcher(makeConfig({ baseUrl })).onDeploy()).toMatchObject({ ok: false, error: { message: expect.stringContaining('cannot hold a ? or #') as string } });
  });

  it('does not quote a URL that is not one', async () => {
    const result = await new FhirDispatcher(makeConfig({ baseUrl: 'https://svc:hunter2/@fhir.example.com/r4' })).onDeploy();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).not.toContain('hunter2');
  });

  it('fails when resourceType is empty', async () => {
    const dispatcher = new FhirDispatcher(makeConfig({ resourceType: '' }));
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(false);
  });

  it('fails when basic auth missing credentials', async () => {
    const dispatcher = new FhirDispatcher(makeConfig({
      authType: 'BASIC',
      authConfig: { username: 'user' },
    }));
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(false);
  });

  it('fails when bearer auth missing token', async () => {
    const dispatcher = new FhirDispatcher(makeConfig({
      authType: 'BEARER',
      authConfig: {},
    }));
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(false);
  });

  it('fails when API key auth missing fields', async () => {
    const dispatcher = new FhirDispatcher(makeConfig({
      authType: 'API_KEY',
      authConfig: { headerName: 'X-Key' },
    }));
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(false);
  });
});

describe('FhirDispatcher lifecycle', () => {
  it('starts successfully', async () => {
    const dispatcher = new FhirDispatcher(makeConfig());
    const result = await dispatcher.onStart();
    expect(result.ok).toBe(true);
  });

  it('stops successfully', async () => {
    const dispatcher = new FhirDispatcher(makeConfig());
    await dispatcher.onStart();
    const result = await dispatcher.onStop();
    expect(result.ok).toBe(true);
  });

  it('halts successfully', async () => {
    const dispatcher = new FhirDispatcher(makeConfig());
    await dispatcher.onStart();
    const result = await dispatcher.onHalt();
    expect(result.ok).toBe(true);
  });

  it('undeploys successfully', async () => {
    const dispatcher = new FhirDispatcher(makeConfig());
    const result = await dispatcher.onUndeploy();
    expect(result.ok).toBe(true);
  });
});

describe('FhirDispatcher.send', () => {
  it('sends FHIR resource and returns SENT on success', async () => {
    await answers({ body: '{"id":"123"}', status: 201, statusText: 'Created' });

    const dispatcher = new FhirDispatcher(makeConfig());
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('SENT');
      expect(result.value.content).toBe('{"id":"123"}');
    }
  });

  it('posts to the address of the resource type', async () => {
    await answers({ body: '{}', status: 201, statusText: 'Created' });

    const dispatcher = new FhirDispatcher(makeConfig({
      resourceType: 'Observation',
      method: 'POST',
    }));
    await dispatcher.onStart();
    await dispatcher.send(makeMessage({ content: '{"resourceType":"Observation","status":"final"}' }), makeSignal());

    expect(partner.requests).toMatchObject([{ method: 'POST', url: '/r4/Observation' }]);
  });

  it.each([
    ['a URL that holds a password', { baseUrl: 'https://svc:hunter2@fhir.test.com/r4' }],
    ['a token that holds a line break', { authType: 'BEARER' as const, authConfig: { token: 'hunter2\nline2' } }],
  ])('deploys, and fails each send without quoting %s', async (_what, config) => {
    const dispatcher = new FhirDispatcher(makeConfig(config));
    expect((await dispatcher.onDeploy()).ok).toBe(true);
    await dispatcher.onStart();
    const result = await dispatcher.send(makeMessage(), makeSignal());

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).not.toContain('hunter2');
    expect(partner.requests).toEqual([]);
  });

  describe('what it posts (#414)', () => {
    it.each([
      ['a resource of another type', 'json', '{"resourceType":"Observation","status":"final"}', 'is a FHIR resource of another type than Patient, which this destination sends'],
      ['HL7 v2 text', 'json', 'MSH|^~\\&|A|B|C|D|20260101||ADT^A01|1|P|2.5', 'is not a FHIR resource in JSON'],
      ['JSON that is not a resource', 'json', '{"name":"Doe"}', 'is not a FHIR resource in JSON'],
      ['a JSON array', 'json', '[{"resourceType":"Patient"}]', 'is not a FHIR resource in JSON'],
      ['XML outside the FHIR namespace', 'xml', '<Patient><name/></Patient>', 'is not a FHIR resource in XML'],
      ['XML with text before its root', 'xml', '<![CDATA[x]]><Patient xmlns="http://hl7.org/fhir"/>', 'is not a FHIR resource in XML'],
      ['a JSON resource to an XML destination', 'xml', '{"resourceType":"Patient"}', 'is not a FHIR resource in XML'],
      ['an XML resource of another type', 'xml', '<Observation xmlns="http://hl7.org/fhir"/>', 'is a FHIR resource of another type than Patient, which this destination sends'],
    ] as const)('refuses %s without sending it', async (_what, format, content, why) => {
      const dispatcher = new FhirDispatcher(makeConfig({ format }));
      await dispatcher.onStart();

      const result = await dispatcher.send(makeMessage({ content }), makeSignal());

      // final: no retry can make it one, and a queue would wait behind it for ever.
      expect(result.ok && result.value).toMatchObject({ status: 'ERROR', content: '', errorMessage: expect.stringContaining(why), final: true });
      expect(partner.requests).toEqual([]);
    });

    it.each([
      [422, 'FHIR 422: Unprocessable Entity'],
      [499, 'FHIR 499'],
    ])('CONN-FHIR-06: reports status %i without the words the server put beside it', async (status, errorMessage) => {
      await answers({ body: '{}', status, statusText: 'Bad id Zebra' });
      const dispatcher = new FhirDispatcher(makeConfig());
      await dispatcher.onStart();

      const result = await dispatcher.send(makeMessage(), makeSignal());

      expect(result.ok && result.value).toMatchObject({ status: 'ERROR', errorMessage });
    });

    it.each([
      ['a type', { method: 'POST' }, '{"resourceType":"Zebra"}'],
      ['an XML type', { method: 'POST', format: 'xml' }, '<Zebra xmlns="http://hl7.org/fhir"/>'],
      ['an id', { method: 'PUT' }, '{"resourceType":"Patient","id":"Zebra Doe"}'],
      ['an XML id', { method: 'PUT', format: 'xml' }, '<Patient xmlns="http://hl7.org/fhir"><id value="Zebra Doe"/></Patient>'],
    ] as const)('CONN-FHIR-06: does not quote %s it refuses', async (_what, config, content) => {
      const dispatcher = new FhirDispatcher(makeConfig(config));
      await dispatcher.onStart();

      const result = await dispatcher.send(makeMessage({ content }), makeSignal());

      expect(result.ok && result.value.status).toBe('ERROR');
      expect(JSON.stringify(result)).not.toContain('Zebra');
    });

    it.each([
      ['an attribute whose name ends in xmlns', 'xml', '<Patient data-xmlns="http://hl7.org/fhir"/>'],
      ['a namespace that only looks like FHIR\'s', 'xml', '<Patient xmlns="httpX//hl7.org/fhir"/>'],
      ['a prefix bound to another namespace', 'xml', '<f:Patient xmlns:f="urn:other" xmlns="http://hl7.org/fhir"/>'],
      ['a root start tag that never ends', 'xml', '<Patient xmlns="http://hl7.org/fhir"'],
    ] as const)('refuses %s', (_what, format, content) => {
      expect(resourceTypeOf(content, format)).toBeNull();
    });

    it('reads JSON after a byte order mark', () => {
      expect(resourceTypeOf('﻿{"resourceType":"Patient"}', 'json')).toBe('Patient');
    });

    it.each([
      ['word characters and dots without a closing bracket', `<${'a.'.repeat(500_000)}`],
      ['an XML declaration that never ends', `<?xml ${'<?'.repeat(500_000)}`],
      ['a root element far behind a long comment', `<!--${'-'.repeat(1_000_000)}--><Patient xmlns="http://hl7.org/fhir"/>`],
    ])('reads %s in bounded time, and refuses it', (_what, content) => {
      const started = performance.now();
      expect(resourceTypeOf(content, 'xml')).toBeNull();
      expect(performance.now() - started).toBeLessThan(1_000);
    });

    it('refuses a filled header value that holds a line break, without quoting it', async () => {
      const dispatcher = new FhirDispatcher(makeConfig({ headers: { 'X-Site': '${site}' } }));
      await dispatcher.onStart();

      const result = await dispatcher.send(makeMessage({ variables: { site: 'EAST\r\nX-Evil: 1' } }), makeSignal());

      expect(result.ok).toBe(false);
      expect(!result.ok && result.error.message).not.toContain('X-Evil');
      expect(partner.requests).toEqual([]);
    });

    it.each([
      ['a JSON resource', 'json', '{"resourceType":"Patient","id":"p1"}'],
      ['an XML resource with a declaration and a comment first', 'xml', '\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<!-- from the lab -->\n<Patient xmlns="http://hl7.org/fhir"><id value="p1"/></Patient>'],
      ['an XML resource with a namespace prefix', 'xml', "<f:Patient xmlns:f='http://hl7.org/fhir'/>"],
    ] as const)('posts %s of the type it is set to', async (_what, format, content) => {
      await answers({ body: '{}', status: 201, statusText: 'Created' });
      const dispatcher = new FhirDispatcher(makeConfig({ format }));
      await dispatcher.onStart();

      const result = await dispatcher.send(makeMessage({ content }), makeSignal());

      expect(result.ok && result.value.status).toBe('SENT');
    });

    it('posts a resource of any type to an operation, which takes what it names', async () => {
      await answers({ body: '{}', status: 200, statusText: 'OK' });
      const dispatcher = new FhirDispatcher(makeConfig({ resourceType: '$process-message' }));
      await dispatcher.onStart();

      const result = await dispatcher.send(makeMessage({ content: '{"resourceType":"Bundle","type":"message"}' }), makeSignal());

      expect(result.ok && result.value.status).toBe('SENT');
      expect(partner.requests[0]?.url).toBe('/r4/$process-message');
    });

    it.each([
      ['has no value for', {}, 'The message has no value for ${tenant}, which decides where it goes; nothing was sent'],
      ['fills with more than a path', { base: 'http://127.0.0.1:1/r4?_format=json', tenant: 't1' }, 'The base URL holds a ? or #, so the resource type would not be in its path; nothing was sent'],
    ])('sends nothing, now or later, to a base URL that the message %s', async (_what, variables, errorMessage) => {
      await answers({ body: '{}', status: 201, statusText: 'Created' });
      const dispatcher = new FhirDispatcher(makeConfig({ baseUrl: 'base' in variables ? '${base}' : `${partner.url}/r4/${'${tenant}'}` }));
      await dispatcher.onStart();

      const result = await dispatcher.send(makeMessage({ variables }), makeSignal());

      expect(result.ok && result.value).toEqual({ status: 'ERROR', content: '', errorMessage, final: true });
      expect(partner.requests).toHaveLength(0);
    });

    it('fills ${name} in its base URL and header values from the message, leaving a header name it lacks as written', async () => {
      await answers({ body: '{}', status: 201, statusText: 'Created' });
      const dispatcher = new FhirDispatcher(makeConfig({
        baseUrl: 'http://${host}/r4/${tenant}',
        headers: { 'X-Site': '${site}', 'X-Other': '${missing}' },
      }));
      expect((await dispatcher.onDeploy()).ok).toBe(true);
      await dispatcher.onStart();

      await dispatcher.send(makeMessage({ variables: { host: new URL(partner.url).host, tenant: 't1', site: 'EAST' } }), makeSignal());

      expect(partner.requests).toMatchObject([{ url: '/r4/t1/Patient', headers: { 'x-site': 'EAST', 'x-other': '${missing}' } }]);
      expect(dispatcher.variablesUsed()).toEqual(['host', 'tenant', 'site', 'missing']);
    });
  });

  it('returns ERROR on non-OK response', async () => {
    await answers({ body: '{"issue":[{"severity":"error"}]}', status: 422, statusText: 'Unprocessable Entity' });

    const dispatcher = new FhirDispatcher(makeConfig());
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('ERROR');
      expect(result.value.errorMessage).toContain('422');
    }
  });

  it('reads an answer in the charset it declares (#415)', async () => {
    await answers({ body: Buffer.from([0x4d, 0xfc, 0x6c]), status: 201, headers: { 'Content-Type': 'application/fhir+xml; charset=ISO-8859-1' } });
    const { logger, warnings } = makeMockLogger();
    const dispatcher = new FhirDispatcher(makeConfig(), logger);
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());

    expect(result.value).toMatchObject({ status: 'SENT', content: 'M\u00fcl', statusCode: 201, headers: { 'content-type': 'application/fhir+xml; charset=ISO-8859-1' } });
    expect(warnings).toEqual([]);
  });

  it('CONN-DST-17: flags an answer it cannot read, and logs it without the answer (#415, #722)', async () => {
    await answers({ body: Buffer.from([0x4d, 0xfc, 0x6c]), status: 201 });
    const { logger, warnings } = makeMockLogger();
    const dispatcher = new FhirDispatcher(makeConfig(), logger);
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());

    expect(result.value).toMatchObject({ status: 'SENT', content: 'M\ufffdl', charsetError: 'The answer could not be read as it was sent: it is not valid utf-8. Bytes that could not be read are U+FFFD.' });
    expect(warnings).toEqual([{
      obj: { channelId: 'ch-1', messageId: 1, metaDataId: 1, status: 201, contentType: null, problem: 'it is not valid utf-8' },
      msg: expect.stringContaining('U+FFFD') as string,
    }]);
  });

  it('fails when not started', async () => {
    const dispatcher = new FhirDispatcher(makeConfig());
    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(false);
  });

  it('ends a send to a server that does not answer within its timeout', async () => {
    await partner.close();
    partner = await startPartner(() => undefined);
    const dispatcher = new FhirDispatcher(makeConfig({ timeout: 100 }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), new AbortController().signal);

    expect(result.error?.message).toMatch(/timeout/);
  });

  it('fails when signal is aborted', async () => {
    const dispatcher = new FhirDispatcher(makeConfig());
    await dispatcher.onStart();
    const result = await dispatcher.send(makeMessage(), makeSignal(true));
    expect(result.ok).toBe(false);
  });

  it('sends with Bearer auth headers', async () => {
    await answers({ body: '{}', status: 200, statusText: 'OK' });

    const dispatcher = new FhirDispatcher(makeConfig({
      authType: 'BEARER',
      authConfig: { token: 'my-jwt-token' },
    }));
    await dispatcher.onStart();
    await dispatcher.send(makeMessage(), makeSignal());

    expect(partner.requests[0]?.headers.authorization).toBe('Bearer my-jwt-token');
  });

  it('uses PUT method against the instance URL (id from body) when configured', async () => {
    await answers({ body: '{}', status: 200, statusText: 'OK' });

    const dispatcher = new FhirDispatcher(makeConfig({ method: 'PUT' }));
    await dispatcher.onStart();
    const body = '{"resourceType":"Patient","id":"pat-42","name":[{"family":"Doe"}]}';
    await dispatcher.send(makeMessage({ content: body }), makeSignal());

    expect(partner.requests).toMatchObject([{ method: 'PUT', url: '/r4/Patient/pat-42' }]);
  });

  it.each([
    ['no id', 'json', '{"resourceType":"Patient"}', 'has no usable id'],
    ['an id that is not text', 'json', '{"resourceType":"Patient","id":7}', 'has no usable id'],
    ['only a contained resource\'s id', 'xml', '<Patient xmlns="http://hl7.org/fhir"><contained><Practitioner><id value="p1"/></Practitioner></contained></Patient>', 'has no usable id'],
    ['an id outside the FHIR rules', 'json', '{"resourceType":"Patient","id":"a/b"}', 'is not one a FHIR address can hold'],
    ['an id that is a step of the path', 'json', '{"resourceType":"Patient","id":".."}', 'is not one a FHIR address can hold'],
  ] as const)('refuses a PUT of a resource with %s without sending it, and no queue tries it again', async (_what, format, content, why) => {
    const dispatcher = new FhirDispatcher(makeConfig({ method: 'PUT', format }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage({ content }), makeSignal());

    expect(result.ok && result.value).toMatchObject({ status: 'ERROR', content: '', errorMessage: expect.stringContaining(why), final: true });
    expect(partner.requests).toEqual([]);
  });

  it('posts a resource whatever its id, which a create does not use', async () => {
    await answers({ body: '{}', status: 201 });
    const dispatcher = new FhirDispatcher(makeConfig());
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage({ content: '{"resourceType":"Patient","id":".."}' }), makeSignal());

    expect(result.ok && result.value.status).toBe('SENT');
  });
});

// #163
describe('FhirDispatcher redirects', () => {
  let server: http.Server | undefined;
  let requests: Array<{ method: string; url: string }> = [];

  async function startRedirectingServer(status: number, location = '/moved'): Promise<string> {
    requests = [];
    const created = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        requests.push({ method: req.method ?? '', url: req.url ?? '' });
        if (req.url === '/moved') { res.writeHead(200); res.end('{"resourceType":"Bundle"}'); return; }
        res.writeHead(status, { Location: location });
        res.end();
      });
    });
    server = created;
    await new Promise<void>((resolve) => { created.listen(0, '127.0.0.1', resolve); });
    const address = created.address() as AddressInfo;
    return `http://127.0.0.1:${String(address.port)}/fhir`;
  }

  afterEach(async () => {
    const running = server;
    server = undefined;
    if (running) await new Promise<void>((resolve) => { running.close(() => { resolve(); }); });
  });

  it.each([
    ['an answer over maxResponseBytes', {}, 'x'.repeat(11), 'is larger than the limit of 10 bytes'],
    ['an answer that is not valid in its coding', { 'Content-Encoding': 'gzip' }, 'plain', 'is damaged or ends too early'],
  ])('CONN-DST-15: ends in an ERROR that no queue retries for %s, and stores none of it', async (_what, headers, body, why) => {
    await answers({ status: 201, headers, body });
    const dispatcher = new FhirDispatcher(makeConfig({ maxResponseBytes: 10 }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.value).toEqual({ status: 'ERROR', content: '', final: true, answered: true, errorMessage: expect.stringContaining(why) });
    expect(result.ok && result.value.errorMessage).toMatch(/^HTTP 201: the partner received the message/);
  });

  it('CONN-DST-15: leaves a message refused with 503 to the queue when its answer is over maxResponseBytes', async () => {
    await answers({ status: 503, body: '{"resourceType":"OperationOutcome"}' });
    const dispatcher = new FhirDispatcher(makeConfig({ maxResponseBytes: 10 }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.value).toEqual({
      status: 'ERROR',
      content: '',
      answered: true,
      errorMessage: 'FHIR 503: Service Unavailable. The answer is larger than the limit of 10 bytes (maxResponseBytes), and none of it was stored.',
    });
  });

  it('CONN-DST-14: does not count a message as sent when the connection drops in an answer of success (#562)', async () => {
    const created = http.createServer((_req, res) => {
      res.writeHead(201, { 'Content-Length': '100' });
      res.write('{"resourceType"', () => { res.socket?.destroy(); });
    });
    server = created;
    await new Promise<void>((resolve) => { created.listen(0, '127.0.0.1', resolve); });
    const dispatcher = new FhirDispatcher(makeConfig({ baseUrl: `http://127.0.0.1:${String((created.address() as AddressInfo).port)}/fhir` }));
    await dispatcher.onStart();

    expect(await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000))).toMatchObject({ ok: false, error: { message: 'aborted' } });
  });

  it.each([301, 302, 303, 307, 308])('reports a %i redirect as an error naming the target and does not follow it', async (status) => {
    const baseUrl = await startRedirectingServer(status);
    const dispatcher = new FhirDispatcher(makeConfig({ baseUrl }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('ERROR');
    expect(result.value.errorMessage).toContain(String(status));
    expect(result.value.errorMessage).toContain('/moved');
    expect(requests).toEqual([{ method: 'POST', url: '/fhir/Patient' }]);
  });

  it.each([
    ['an update', 'PUT', 'mrn-778', 'https://fhir.example.com/r4/Patient/mrn-778', 'https://fhir.example.com/r4/Patient/{id}'],
    ['a create', 'POST', 'mrn-778', '/fhir/Patient/mrn-778', '/fhir/Patient/{id}'],
    ['an update sent to a sign-in page', 'PUT', 'mrn-778', '/login?return=%2Ffhir%2FPatient%2Fmrn-778', '/login?return=%2Ffhir%2FPatient%2F{id}'],
    ['an update with a one-character id, wherever it stands in the path', 'PUT', '4', 'https://fhir4.example.com/r4/Patient/4', 'https://fhir4.example.com/r{id}/Patient/{id}'],
    ['an update sent to another host by name alone', 'PUT', '4', '//fhir4.example.com/Patient/4', '//fhir4.example.com/Patient/{id}'],
  ] as const)('CONN-FHIR-06: names the target of %s, with the id in its path and query left out', async (_what, method, id, location, named) => {
    const baseUrl = await startRedirectingServer(308, location);
    const dispatcher = new FhirDispatcher(makeConfig({ baseUrl, method }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage({ content: JSON.stringify({ resourceType: 'Patient', id }) }), AbortSignal.timeout(5_000));

    expect(requests).toEqual([{ method, url: method === 'PUT' ? `/fhir/Patient/${id}` : '/fhir/Patient' }]);
    expect(result.ok && result.value.errorMessage).toBe(`HTTP 308: the server redirected to ${named}. Redirects are not followed; set the destination URL to the final address.`);
  });
});
