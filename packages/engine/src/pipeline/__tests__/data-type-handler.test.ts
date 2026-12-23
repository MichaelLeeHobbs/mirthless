import { describe, it, expect } from 'vitest';
import { parseForSandbox, serializeFromSandbox, serializeTransformed, isHl7MessageProxy, isX12MessageProxy, createHl7Proxy } from '../data-type-handler.js';
import { Hl7Message } from '@galvanigraph/core-util';
import { delimitedOptionsSchema, hl7OptionsSchema } from '@galvanigraph/core-models';

describe('DELIMITED serialization', () => {
  const delimited = delimitedOptionsSchema.parse({ columnDelimiter: '|', columnNames: ['mrn', 'name'] });

  it('writes edited rows back with the same settings', () => {
    const rows = parseForSandbox('1|DOE\n', 'DELIMITED', { delimited }) as Array<Record<string, string>>;
    rows[0]!['name'] = 'DOE|JR';
    expect(serializeTransformed(rows, '1|DOE\n', 'DELIMITED', { delimited })).toBe('1|"DOE|JR"\n');
  });

  it('keeps the original text when a script only read the rows', () => {
    const original = '1|DOE\r\n';
    const rows = parseForSandbox(original, 'DELIMITED', { delimited });
    expect(serializeTransformed(rows, original, 'DELIMITED', { delimited })).toBe(original);
  });

  it('writes a single row object a script returned', () => {
    expect(serializeFromSandbox({ mrn: '1', name: 'DOE' }, 'DELIMITED', undefined, { delimited })).toBe('1|DOE\n');
  });
});

const SAMPLE_HL7 = [
  'MSH|^~\\&|SENDING|FACILITY|RECEIVING|FACILITY|20260329||ADT^A01|MSG001|P|2.5',
  'PID|||12345^^^MRN||DOE^JOHN||19800101|M',
].join('\r');

const SAMPLE_JSON = '{"patient":{"name":"John Doe","mrn":"12345"}}';

const SAMPLE_XML = '<patient><name>John Doe</name><mrn>12345</mrn></patient>';

describe('parseForSandbox', () => {
  it('returns string as-is for RAW', () => {
    const result = parseForSandbox('hello world', 'RAW');
    expect(result).toBe('hello world');
  });

  it('parses HL7V2 into Hl7MessageProxy', () => {
    const result = parseForSandbox(SAMPLE_HL7, 'HL7V2');
    expect(isHl7MessageProxy(result)).toBe(true);
  });

  it('HL7V2 proxy supports get(path)', () => {
    const msg = parseForSandbox(SAMPLE_HL7, 'HL7V2');
    expect((msg as { get: (p: string) => string | undefined }).get('PID.3')).toBe('12345');
  });

  it('HL7V2 proxy supports messageType', () => {
    const msg = parseForSandbox(SAMPLE_HL7, 'HL7V2') as { messageType: string };
    expect(msg.messageType).toBe('ADT');
  });

  it('parses JSON into object', () => {
    const result = parseForSandbox(SAMPLE_JSON, 'JSON');
    expect(result).toEqual({ patient: { name: 'John Doe', mrn: '12345' } });
  });

  it('parses XML into object', () => {
    const result = parseForSandbox(SAMPLE_XML, 'XML') as Record<string, unknown>;
    expect(result).toHaveProperty('patient');
    const patient = (result as { patient: { name: string; mrn: string } }).patient;
    expect(patient.name).toBe('John Doe');
    expect(patient.mrn).toBe('12345');
  });

  it('reads HL7V2 hex escapes as code points only when the HL7 settings say the sender writes them (#194)', () => {
    const hl7 = `${SAMPLE_HL7}\rNTE|1||it\\X2019\\s`;
    const getText = (options?: Parameters<typeof parseForSandbox>[2]): string | undefined =>
      (parseForSandbox(hl7, 'HL7V2', options) as { getText: (p: string) => string | undefined }).getText('NTE.3');
    expect(getText({ hl7: hl7OptionsSchema.parse({ hexCodePoints: true }) })).toBe('it’s');
    expect(getText({ hl7: hl7OptionsSchema.parse({}) })).toBe('it \x19s');
    expect(getText()).toBe('it \x19s');
  });

  it('parses DELIMITED into rows named by the given settings, or column<n> without them', () => {
    const delimited = delimitedOptionsSchema.parse({ columnDelimiter: '|', columnNames: ['mrn', 'name'] });
    expect(parseForSandbox('1|DOE\n2|ROE\n', 'DELIMITED', { delimited })).toEqual([{ mrn: '1', name: 'DOE' }, { mrn: '2', name: 'ROE' }]);
    expect(parseForSandbox('1,DOE', 'DELIMITED')).toEqual([{ column1: '1', column2: 'DOE' }]);
  });

  it('parses X12 into a path proxy that serializes back, edits included', () => {
    const isa = 'ISA*00*          *00*          *ZZ*SUBMITTER      *ZZ*RECEIVER       *261110*1200*^*00501*000000020*0*P*:~';
    const text = `${isa}NM1*IL*1*DOE*JANE****MI*MEMBER123~`;
    const msg = parseForSandbox(text, 'X12') as { get(p: string): string | undefined; set(p: string, v: string): void; getSegmentCount(id: string): number };
    expect(isX12MessageProxy(msg)).toBe(true);
    expect(msg.get('NM1.9')).toBe('MEMBER123');
    expect(msg.getSegmentCount('NM1')).toBe(1);
    expect(serializeTransformed(msg, text, 'X12')).toBe(text);
    msg.set('NM1.9', 'M2');
    expect(serializeFromSandbox(msg, 'X12')).toBe(`${isa}NM1*IL*1*DOE*JANE****MI*M2~`);
    (msg as unknown as { delete(p: string): void }).delete('NM1');
    expect(serializeFromSandbox(msg, 'X12')).toBe(isa);
  });

  it('throws on X12 without an ISA segment', () => {
    expect(() => parseForSandbox('ST*270*1~', 'X12')).toThrow(/ISA/);
  });

  it('throws on DELIMITED text with a quote that never closes', () => {
    expect(() => parseForSandbox('1,"DOE', 'DELIMITED')).toThrow(/never closes/);
  });

  it('returns string for unsupported types (HL7V3, FHIR, DICOM)', () => {
    expect(parseForSandbox('data', 'HL7V3')).toBe('data');
    expect(parseForSandbox('data', 'FHIR')).toBe('data');
    expect(parseForSandbox('data', 'DICOM')).toBe('data');
  });

  it('throws on invalid HL7V2', () => {
    expect(() => parseForSandbox('not valid hl7', 'HL7V2')).toThrow();
  });

  it('throws on invalid JSON', () => {
    expect(() => parseForSandbox('not json {{{', 'JSON')).toThrow();
  });

  it('does not throw on lenient XML (fast-xml-parser is permissive)', () => {
    expect(() => parseForSandbox('<<<>>>', 'XML')).not.toThrow();
  });
});

describe('serializeFromSandbox', () => {
  it('passes string through', () => {
    expect(serializeFromSandbox('hello', 'RAW')).toBe('hello');
  });

  it('serializes HL7 proxy via toString()', () => {
    const proxy = createHl7Proxy(Hl7Message.parse(SAMPLE_HL7));
    const result = serializeFromSandbox(proxy, 'HL7V2');
    expect(result).toContain('MSH|');
    expect(result).toContain('PID|');
  });

  it('serializes JS object as JSON', () => {
    const obj = { patient: { name: 'John' } };
    expect(serializeFromSandbox(obj, 'JSON')).toBe('{"patient":{"name":"John"}}');
  });

  it('serializes XML object back to XML', () => {
    const parsed = parseForSandbox(SAMPLE_XML, 'XML');
    const result = serializeFromSandbox(parsed, 'XML');
    expect(result).toContain('<patient>');
    expect(result).toContain('<name>John Doe</name>');
  });

  it('converts null/undefined to empty string', () => {
    expect(serializeFromSandbox(null, 'RAW')).toBe('');
    expect(serializeFromSandbox(undefined, 'RAW')).toBe('');
  });

  it('converts numbers via String()', () => {
    expect(serializeFromSandbox(42, 'RAW')).toBe('42');
  });
});

describe('isHl7MessageProxy', () => {
  it('returns true for proxy created by createHl7Proxy', () => {
    const proxy = createHl7Proxy(Hl7Message.parse(SAMPLE_HL7));
    expect(isHl7MessageProxy(proxy)).toBe(true);
  });

  it('returns false for strings', () => {
    expect(isHl7MessageProxy('hello')).toBe(false);
  });

  it('returns false for plain objects', () => {
    expect(isHl7MessageProxy({ get: () => '' })).toBe(false);
  });

  it('returns false for null/undefined', () => {
    expect(isHl7MessageProxy(null)).toBe(false);
    expect(isHl7MessageProxy(undefined)).toBe(false);
  });
});

describe('roundtrip: parse → serialize → parse', () => {
  it('HL7V2 roundtrip preserves field values', () => {
    const proxy1 = parseForSandbox(SAMPLE_HL7, 'HL7V2') as { get: (p: string) => string | undefined; toString: () => string };
    const serialized = serializeFromSandbox(proxy1, 'HL7V2');
    const proxy2 = parseForSandbox(serialized, 'HL7V2') as { get: (p: string) => string | undefined };
    expect(proxy2.get('PID.3')).toBe('12345');
    expect(proxy2.get('PID.5')).toBe('DOE');
  });

  it('JSON roundtrip preserves values', () => {
    const obj = parseForSandbox(SAMPLE_JSON, 'JSON');
    const serialized = serializeFromSandbox(obj, 'JSON');
    const obj2 = parseForSandbox(serialized, 'JSON');
    expect(obj2).toEqual(obj);
  });
});

// A value that looks like a number is still text. Identifiers such as MRNs,
// account numbers and ZIP codes carry leading zeros and exact digits.
describe('XML values are never treated as numbers', () => {
  const xml = (inner: string): string => `<patient>${inner}</patient>`;
  const roundTrip = (inner: string): string =>
    serializeFromSandbox(parseForSandbox(xml(inner), 'XML'), 'XML').replace(/\n\s*/g, '');

  it.each([
    ['leading zeros', '<mrn>000123</mrn>'],
    ['a ZIP code', '<zip>02134</zip>'],
    ['a trailing decimal zero', '<dose>1.0</dose>'],
    ['a long identifier', '<acct>12345678901234567890</acct>'],
    ['hexadecimal-looking text', '<code>0x1F</code>'],
    ['exponent-looking text', '<lot>1e3</lot>'],
    ['a plus sign', '<phone>+15551234567</phone>'],
    ['boolean-looking text', '<flag>true</flag>'],
    ['surrounding spaces', '<name> Smith </name>'],
    ['an empty element', '<middle></middle>'],
  ])('keeps %s exactly', (_name, inner) => {
    expect(roundTrip(inner)).toBe(xml(inner));
  });

  it('gives scripts the text, not a number', () => {
    const parsed = parseForSandbox(xml('<mrn>000123</mrn><n>42</n>'), 'XML') as { patient: Record<string, unknown> };
    expect(parsed.patient['mrn']).toBe('000123');
    expect(parsed.patient['n']).toBe('42');
  });

  it('keeps attribute values as text', () => {
    const parsed = parseForSandbox('<p id="007" ok="true"><a>1</a></p>', 'XML') as { p: Record<string, unknown> };
    expect(parsed.p['@_id']).toBe('007');
    expect(parsed.p['@_ok']).toBe('true');
  });

  it('does not add text nodes for the indentation between elements', () => {
    const parsed = parseForSandbox('<p>\n  <a>1</a>\n  <b>2</b>\n</p>', 'XML');
    expect(parsed).toEqual({ p: { a: '1', b: '2' } });
  });

  it('keeps escaped characters escaped on the way out', () => {
    expect(roundTrip('<t>a &amp; b &lt; c</t>')).toBe(xml('<t>a &amp; b &lt; c</t>'));
  });
});

describe('JSON numbers that cannot be held exactly', () => {
  it('keeps the digits of an integer beyond the safe range by giving it as text', () => {
    const parsed = parseForSandbox('{"id":12345678901234567890,"n":42}', 'JSON');
    expect(parsed).toEqual({ id: '12345678901234567890', n: 42 });
  });

  it('keeps the digits of a decimal with more precision than a double', () => {
    const parsed = parseForSandbox('{"v":0.1234567890123456789}', 'JSON');
    expect(parsed).toEqual({ v: '0.1234567890123456789' });
  });

  it('keeps a number too large for a double instead of turning it into Infinity', () => {
    expect(parseForSandbox('[1e400]', 'JSON')).toEqual(['1e400']);
  });

  it.each([
    ['0'], ['-0'], ['42'], ['-7'], ['1.5'], ['1.0'], ['1.50'], ['1e3'], ['1E3'], ['1.5e-7'], ['0.1'],
    ['9007199254740991'], ['-9007199254740991'], ['123.456'], ['100'], ['1e21'], ['0.000001'],
  ])('leaves the ordinary number %s a number', (literal) => {
    const parsed = parseForSandbox(`[${literal}]`, 'JSON') as unknown[];
    expect(typeof parsed[0]).toBe('number');
    expect(parsed[0]).toBe(Number(literal));
  });

  it('reads a number with many zeros between two digits in time that follows its length', () => {
    const literal = `1${'0'.repeat(40_000)}1`;
    const start = performance.now();
    expect(parseForSandbox(`[${literal}]`, 'JSON')).toEqual([literal]);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('does not touch strings that look like numbers', () => {
    expect(parseForSandbox('{"mrn":"000123"}', 'JSON')).toEqual({ mrn: '000123' });
  });
});

describe('serializeTransformed', () => {
  it('returns the original text when a script left an XML message unchanged', () => {
    const original = '<doc><text>See <b>bold</b> note</text>\n\n<id>007</id></doc>';
    const untouched = parseForSandbox(original, 'XML');
    expect(serializeTransformed(untouched, original, 'XML')).toBe(original);
  });

  it('returns the original text when a script left a JSON message unchanged', () => {
    const original = '{ "id": 12345678901234567890,\n  "v": 1.0 }';
    expect(serializeTransformed(parseForSandbox(original, 'JSON'), original, 'JSON')).toBe(original);
  });

  it('returns the original text when a script left an HL7 message unchanged', () => {
    const original = 'MSH|^~\\&|A|B|C|D|20260101||ADT^A01|1|P|2.5\rPID|1||000123|||';
    expect(serializeTransformed(parseForSandbox(original, 'HL7V2'), original, 'HL7V2')).toBe(original);
  });

  it('serializes the new value when a script changed the message', () => {
    const original = '{"a":1}';
    const changed = parseForSandbox(original, 'JSON') as Record<string, unknown>;
    changed['b'] = 2;
    expect(serializeTransformed(changed, original, 'JSON')).toBe('{"a":1,"b":2}');
  });

  it('serializes the new value when a script changed an HL7 field', () => {
    const original = 'MSH|^~\\&|A|B|C|D|20260101||ADT^A01|1|P|2.5\rPID|1||000123';
    const msg = parseForSandbox(original, 'HL7V2') as { set: (p: string, v: string) => void };
    msg.set('PID.3', '999');
    expect(serializeTransformed(msg, original, 'HL7V2')).toContain('PID|1||999');
  });

  describe('for a header without the escape character, which is read with it (D-617)', () => {
    const received = 'MSH|^~&|A|B|C|D|20260101||ADT^A01|1|P|2.5\nPID|1||000123';
    const sent = (script: (msg: { get: (p: string) => string | undefined; set: (p: string, v: string) => void }) => void): string => {
      const msg = parseForSandbox(received, 'HL7V2') as { get: (p: string) => string | undefined; set: (p: string, v: string) => void };
      script(msg);
      return serializeTransformed(msg, received, 'HL7V2');
    };

    it('returns the original text when a script only read it', () => {
      expect(sent((msg) => msg.get('MSH.2'))).toBe(received);
    });

    it('sends the header a script gives it, though that is how it was read', () => {
      expect(sent((msg) => { msg.set('MSH.2', '^~\\&'); })).toBe('MSH|^~\\&|A|B|C|D|20260101||ADT^A01|1|P|2.5\rPID|1||000123');
    });
  });

  it('returns the original text when a script wrote the header that is there', () => {
    const original = 'MSH|^~\\&|A|B|C|D|20260101||ADT^A01|1|P|2.5\nPID|1||000123';
    const msg = parseForSandbox(original, 'HL7V2') as { set: (p: string, v: string) => void };
    msg.set('MSH.2', '^~\\&');
    expect(serializeTransformed(msg, original, 'HL7V2')).toBe(original);
  });

  it('serializes a replacement string as given', () => {
    expect(serializeTransformed('replaced', '{"a":1}', 'JSON')).toBe('replaced');
  });

  it('serializes the value when the original cannot be parsed as the data type', () => {
    expect(serializeTransformed({ a: 1 }, 'not json', 'JSON')).toBe('{"a":1}');
  });
});

describe('JSON numbers a script left alone keep their original spelling (L11)', () => {
  const original = '{"id":9007199254740993,"price":1.50,"qty":2,"items":[1e3,{"n":0.10}],"name":"x"}';

  function edit(change: (msg: Record<string, unknown>) => void): string {
    const msg = parseForSandbox(original, 'JSON') as Record<string, unknown>;
    change(msg);
    return serializeFromSandbox(msg, 'JSON', original);
  }

  it('writes an integer past 2^53 back as a number, with every digit', () => {
    const out = edit((msg) => { msg['name'] = 'y'; });
    expect(out).toBe('{"id":9007199254740993,"price":1.50,"qty":2,"items":[1e3,{"n":0.10}],"name":"y"}');
  });

  it('writes a number the script changed the normal way', () => {
    const out = edit((msg) => { msg['price'] = 2.5; msg['qty'] = 3; });
    expect(out).toContain('"price":2.5,"qty":3');
    expect(out).toContain('"id":9007199254740993');
  });

  it('keeps a big integer the script moved as text, so no digit is lost', () => {
    const out = edit((msg) => { msg['copy'] = msg['id']; delete msg['id']; });
    expect(out).toContain('"copy":"9007199254740993"');
    expect(out).not.toContain('"id"');
  });

  it('does not treat a string the script wrote as a number because it looks like one', () => {
    const out = edit((msg) => { msg['qty'] = '2'; });
    expect(out).toContain('"qty":"2"');
  });

  it('handles added keys, arrays that changed length and a replaced object', () => {
    const out = edit((msg) => { (msg['items'] as unknown[]).unshift(7); msg['extra'] = { a: [1.0] }; });
    expect(JSON.parse(out)).toMatchObject({ items: [7, 1000, { n: 0.1 }], extra: { a: [1] } });
  });

  it('keeps a key named __proto__ as data', () => {
    const src = '{"__proto__":{"a":1.0},"b":1}';
    const out = serializeFromSandbox(parseForSandbox(src, 'JSON'), 'JSON', src);
    expect(out).toBe(src);
  });

  it('falls back to plain JSON when there is no original or it is not JSON', () => {
    expect(serializeFromSandbox({ a: 1 }, 'JSON')).toBe('{"a":1}');
    expect(serializeFromSandbox({ a: 1 }, 'JSON', 'not json')).toBe('{"a":1}');
  });
});
