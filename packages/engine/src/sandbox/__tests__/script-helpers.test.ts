import { describe, it, expect } from 'vitest';
import { VmSandboxExecutor } from '../sandbox-executor.js';
import { createSandboxContext } from '../sandbox-context.js';
import { MessageText } from '../script-input.js';
import { DEFAULT_MAX_BODY_BYTES } from '@galvanigraph/core-models';
import { REAL_CLOCK } from '../run-clock.js';
import { MAX_HELPER_CHARS, helperOp } from '../script-helpers.js';

const ORU = [
  'MSH|^~\\&|LAB|HOSP|EHR|HOSP|20260105083000||ORU^R01|42|P|2.5.1',
  'PID|1||1001^^^HOSP^MR~SSN-1^^^USA^SS||DOE^JANE||19800203',
  'ORC|RE|A1',
  'OBR|1|A1||CBC',
  'OBX|1|NM|WBC^White cells||7.1',
  'NTE|1||first \\T\\ last',
  'OBX|2|NM|HGB^Hemoglobin||13.2',
  'ORC|RE|A2',
  'OBR|2|A2||GLU',
  'OBX|1|NM|GLU^Glucose||99',
].join('\r');

async function execute(code: string): Promise<{ value: unknown; error: string | undefined; message: string }> {
  const result = await new VmSandboxExecutor().execute({ code }, createSandboxContext(new MessageText(ORU, 'HL7V2'), ORU), { timeout: 10_000 });
  return result.ok
    ? { value: result.value.returnValue, error: undefined, message: String(result.value.msg) }
    : { value: undefined, error: result.error.message, message: '' };
}

const run = async (code: string): Promise<unknown> => {
  const { value, error } = await execute(code);
  if (error !== undefined) throw new Error(error);
  return value;
};
const lines = async (code: string): Promise<string[]> => {
  const { error, message } = await execute(code);
  if (error !== undefined) throw new Error(error);
  return message.split('\r');
};
const failure = async (code: string): Promise<string | undefined> => (await execute(code)).error;

describe('SCR-API-05: Dates in a script', () => {
  it.each([
    ["Dates.convert('20260105', 'yyyyMMdd', 'MM/dd/yyyy')", '01/05/2026'],
    ["Dates.convert('20260105143000', 'yyyyMMdd', 'MM/dd/yyyy', { ignoreRest: true })", '01/05/2026'],
    ["Dates.convert('202601051430', 'yyyyMMddHHmm', 'yyyyMMddHHmmZ', { zone: 'America/Chicago', toZone: 'America/New_York' })", '202601051530-0500'],
    ["Dates.convert('202601051430', 'yyyyMMddHHmm', 'yyyyMMddHHmmZ', { zone: 'America/Chicago' })", '202601051430-0600'],
    ["Dates.format(new Date(Date.UTC(2026, 0, 5, 14)), \"yyyy-MM-dd'T'HH:mm\", { zone: 'UTC' })", '2026-01-05T14:00'],
    ["Dates.parse('2026', 'yyyy', { zone: 'UTC' }) instanceof Date", true],
    ["Dates.formatHL7(Dates.parseHL7('202601051430-0600'), { zone: 'UTC' })", '202601052030+0000'],
    ["Dates.formatHL7(Dates.parseHL7('19800203'), { zone: 'Asia/Tokyo' })", '19800203'],
    ["Dates.formatHL7(new Date(0), { zone: 'UTC' })", '19700101000000+0000'],
    ["Dates.format(Dates.add(new Date(0), { months: 1, days: -1 }, { zone: 'UTC' }), 'yyyyMMdd', { zone: 'UTC' })", '19700131'],
  ])('%s', async (code, expected) => {
    expect(await run(`return ${code};`)).toBe(expected);
  });

  it('writes a timestamp whose date a script moved, with the precision it had', async () => {
    expect(await run("var t = Dates.parseHL7('202601051430', { zone: 'UTC' }); t.date = Dates.add(t.date, { days: 1 }); return Dates.formatHL7(t);")).toBe('202601061430');
  });

  it('gives what an HL7 timestamp says', async () => {
    expect(await run("return Dates.parseHL7('202601051430-0600');")).toEqual({ date: '2026-01-05T20:30:00.000Z', precision: 'minute', offset: '-0600', zone: '-06:00' });
  });

  it('gives an age on a day, and today', async () => {
    expect(await run("return Dates.age(msg.get('PID.7'), { at: new Date(Date.UTC(2026, 1, 3)), zone: 'UTC' });")).toEqual({ years: 46, months: 0, days: 0 });
    expect(await run("return Dates.age(Dates.now('yyyyMMdd'));")).toEqual({ years: 0, months: 0, days: 0 });
  });

  it('writes the time now, for HL7 without a pattern', async () => {
    expect(await run('return Dates.now();')).toMatch(/^20\d{12}$/);
    expect(await run("return Dates.now('yyyy', { zone: 'UTC' }) === String(new Date().getUTCFullYear());")).toBe(true);
  });

  it.each([
    ["Dates.parse('x', 'yyyy')", 'Dates.parse: The text does not have yyyy at character 1'],
    ["Dates.parse(msg.get('PID.30'), 'yyyy')", 'Dates.parse: The text to read a date from is empty'],
    ["Dates.format('20260105', 'yyyy')", 'Dates.format takes a Date, such as Dates.parse gives'],
    ["Dates.format(new Date('x'), 'yyyy')", 'Dates.format: the Date is not valid'],
    ["Dates.now('yyyy', { timezone: 'UTC' })", 'Dates.now: there is no option timezone; it has zone'],
    ["Dates.now('yyyy', { zone: $cfg('site.zone') })", 'Dates.now: options.zone is undefined, which is no value for it'],
    ["Dates.now('yyyy', 'UTC')", 'Dates.now: the options are an object with zone'],
    ["Dates.now('yyyy', { zone: 5 })", 'Dates.now: the option zone is not text'],
    ['Dates.add(new Date(0))', 'Dates.add takes what to add, such as { days: 1 }'],
    ['Dates.add(new Date(0), { day: 1 })', 'Dates.add: there is no option day; it has years, months, weeks, days, hours, minutes, seconds'],
    ['Dates.add(new Date(0), { days: 1.5 })', 'Dates.add: the option days is not a whole number'],
    ['Dates.add(new Date(0), { days: NaN })', 'Dates.add: amounts.days is NaN, which is no value for it'],
    ["Dates.age('19800203', new Date(0))", 'Dates.age: the options are an object with at, zone'],
    ["Dates.age('19800203', 0)", 'Dates.age: the options are an object with at, zone'],
    ["Dates.parse('yyyyMMdd', '19800203')", 'Dates.parse: The text does not have the fixed text of the pattern at character 1'],
    ["Dates.age('19800203', { on: new Date() })", 'Dates.age: there is no option on; it has at, zone'],
    ["Dates.age('19800203', { zone: undefined })", 'Dates.age: the option zone is not text'],
    ["Dates.formatHL7(new Date(0), { precision: 'seconds' })", 'Dates.formatHL7: the precision is one of year, month, day, hour, minute, second, tenth, hundredth, millisecond'],
    ["Dates.formatHL7('2026')", 'Dates.formatHL7 takes a Date, such as Dates.parse gives'],
  ])('SCR-API-14: refuses %s', async (code, message) => {
    expect(await failure(`return ${code};`)).toBe(message);
  });
});

describe('SCR-API-06: Base64 and Hex in a script', () => {
  // RFC 4648, section 10.
  it.each([['', '', ''], ['f', 'Zg==', '66'], ['fo', 'Zm8=', '666f'], ['foo', 'Zm9v', '666f6f'], ['foob', 'Zm9vYg==', '666f6f62'], ['fooba', 'Zm9vYmE=', '666f6f6261'], ['foobar', 'Zm9vYmFy', '666f6f626172']])('encodes and decodes %j', async (plain, base64, hex) => {
    expect(await run(`return [Base64.encode(${JSON.stringify(plain)}), Hex.encode(${JSON.stringify(plain)}), Base64.decode('${base64}'), Hex.decode('${hex}')];`)).toEqual([base64, hex, plain, plain]);
  });

  it('writes text as UTF-8 and reads it back', async () => {
    expect(await run("return [Hex.encode('é😀'), Hex.decode('c3a9f09f9880'), Base64.decode(Base64.encode('é😀'))];")).toEqual(['c3a9f09f9880', 'é😀', 'é😀']);
  });

  it('gives and takes bytes, every one of them and more than a call takes arguments', async () => {
    expect(await run(`
      var all = new Uint8Array(300000); for (var i = 0; i < all.length; i += 1) { all[i] = i % 256; }
      var same = function (b) { return b instanceof Uint8Array && b.length === all.length && b.every(function (v, i) { return v === all[i]; }); };
      return [same(Base64.decodeBytes(Base64.encode(all))), same(Hex.decodeBytes(Hex.encode(all)))];`)).toEqual([true, true]);
  });

  it('reads Windows-1252 when told to', async () => {
    expect(await run("return [Base64.decode('k0HplA==', { charset: 'windows-1252' }), Hex.decode('80', { charset: 'windows-1252' })];")).toEqual(['“Aé”', '€']);
  });

  it('encodes an HL7 message and a segment as their text', async () => {
    expect(await run("return Base64.decode(Base64.encode(msg)) === msg.toString() && Hex.decode(Hex.encode(msg.segments('ORC')[0])) === 'ORC|RE|A1';")).toBe(true);
  });

  it.each([
    ["Base64.decode('a b')", 'Base64.decode: The content is not base64: it holds the character U+0020'],
    ["Hex.decode('abc')", 'Hex.decode: the text is not hexadecimal'],
    ["Hex.decodeBytes('zz')", 'Hex.decodeBytes: the text is not hexadecimal'],
    ["Hex.decode('e9')", "Hex.decode: the bytes are not UTF-8 text; give { charset: 'windows-1252' }, or use decodeBytes for data that is not text"],
    ["Hex.decode('e9', { charset: 'latin1' })", 'Hex.decode: the charset is utf-8 or windows-1252'],
    ['Base64.encode(undefined)', 'Base64.encode: the data is undefined'],
    ['Base64.encode(NaN)', 'Base64.encode takes text or a Uint8Array; use JSON.stringify for an object'],
    ['Base64.encode(function () { return 1; })', 'Base64.encode takes text or a Uint8Array; use JSON.stringify for an object'],
    ['Hash.sha256(new Uint16Array([1, 2]))', 'Hash.sha256 takes text or a Uint8Array; use JSON.stringify for an object'],
    ['Hash.sha256(new Uint8ClampedArray([1, 2]))', 'Hash.sha256 takes text or a Uint8Array; use JSON.stringify for an object'],
    ["Base64.decode(msg.getRaw('ZZZ.5'))", 'Base64.decode: the data is undefined'],
    ["Base64.decode(msg.repetitions('ZZZ.5'))", 'Base64.decode takes text, and this is a list'],
    ['Base64.decodeBytes(null)', 'Base64.decodeBytes: the data is null'],
    ['Hex.decode(undefined)', 'Hex.decode: the data is undefined'],
    ['Hex.decodeBytes(undefined)', 'Hex.decodeBytes: the data is undefined'],
    ['Base64.encode({ a: 1 })', 'Base64.encode takes text or a Uint8Array; use JSON.stringify for an object'],
    ['Hex.encode([1, 2])', 'Hex.encode takes text or a Uint8Array; use JSON.stringify for an object'],
    ["Hex.encode('\\ud83d')", 'Hex.encode: the text holds half of a character (U+D83D), which a script leaves when it cuts text in the middle of an emoji'],
  ])('SCR-API-14: refuses %s', async (code, message) => {
    expect(await failure(`return ${code};`)).toBe(message);
  });

  it('has the functions of JavaScript for URL text', async () => {
    expect(await run("return [encodeURIComponent('é & b'), decodeURIComponent('%C3%A9%20%26%20b')];")).toEqual(['%C3%A9%20%26%20b', 'é & b']);
  });

  it('takes the largest message a source takes by default as base64 in lines', () => {
    const base64 = Math.ceil(DEFAULT_MAX_BODY_BYTES / 3) * 4;
    expect(MAX_HELPER_CHARS).toBeGreaterThanOrEqual(base64 + 2 * Math.ceil(base64 / 76));
  });

  it('refuses more data than its limit', () => {
    const tooMuch = 'a'.repeat(MAX_HELPER_CHARS + 1);
    for (const args of [['help.base64', 'text', tooMuch], ['help.unbase64', tooMuch, '{}'], ['help.hexBytes', tooMuch], ['help.sha256', 'bytes', tooMuch]] as const) {
      expect(() => helperOp(args[0], args.slice(1), REAL_CLOCK)).toThrow('a helper takes up to 75497472');
    }
  });
});

describe('SCR-API-06: Hash and newUUID in a script', () => {
  it('computes SHA-256 as FIPS 180-4 does', async () => {
    expect(await run("return [Hash.sha256(''), Hash.sha256('abc'), Hash.sha256(Hex.decodeBytes('616263')), Hash.sha256('abc', 'base64')];")).toEqual([
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      'ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=',
    ]);
  });

  it('computes HMAC-SHA-256 as RFC 4231 does', async () => {
    expect(await run("return [Hash.hmacSha256(Hex.decodeBytes('0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b'), 'Hi There'), Hash.hmacSha256('Jefe', 'what do ya want for nothing?')];")).toEqual([
      'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7',
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    ]);
  });

  it.each([
    ["Hash.sha256('a', 'HEX')", 'Hash.sha256: the encoding is hex or base64'],
    ["Hash.hmacSha256($cfg('no.key'), 'a')", 'Hash.hmacSha256: the data is undefined'],
    ["Hash.hmacSha256('', 'a')", 'Hash.hmacSha256: the key is empty'],
  ])('refuses %s', async (code, message) => {
    expect(await failure(`return ${code};`)).toBe(message);
  });

  it('makes a new UUID each time', async () => {
    const [a, b] = await run('return [newUUID(), newUUID()];') as [string, string];
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(b).not.toBe(a);
  });
});

describe('SCR-API-07: segments of an HL7 message in a script', () => {
  it('goes through them as objects that write into the message', async () => {
    expect((await lines("msg.segments('OBX').forEach(function (obx, i) { obx.set('OBX.1', i + 1); obx.setText('OBX.6', 'a&b'); });")).filter((l) => l.startsWith('OBX'))).toEqual([
      'OBX|1|NM|WBC^White cells||7.1|a\\T\\b', 'OBX|2|NM|HGB^Hemoglobin||13.2|a\\T\\b', 'OBX|3|NM|GLU^Glucose||99|a\\T\\b',
    ]);
  });

  it('reads with get, getRaw, getText and name', async () => {
    expect(await run("var n = msg.segments('NTE')[0]; var x = msg.segments('OBX')[0]; return [n.name, n.getText('NTE.3'), x.get('OBX.3'), x.getRaw('OBX.3'), x.get('OBX.20') === undefined, msg.segments().length];")).toEqual(['NTE', 'first & last', 'WBC', 'WBC^White cells', true, 10]);
  });

  it('tells an explicit null from an empty value, in a segment and a repetition', async () => {
    expect(await run(`
      var pid = msg.segments('PID')[0];
      var ssn = pid.repetitions('PID.3')[1];
      pid.setNull('PID.5');
      ssn.setNull('PID.3.1');
      return [pid.isNull('PID.5'), pid.isNull('PID.6'), ssn.isNull('PID.3.1'), ssn.isNull('PID.3'), String(pid)];`)).toEqual([true, false, true, false, 'PID|1||1001^^^HOSP^MR~""^^^USA^SS||""||19800203']);
  });

  it('goes through the repetitions of a field', async () => {
    expect(await run(`
      var mrn = msg.repetitions('PID.3').filter(function (id) { return id.get('PID.3.5') === 'MR'; })[0];
      var second = msg.segments('PID')[0].repetitions('PID.3')[1];
      return [mrn.get('PID.3'), String(second), second.getRaw('PID.3'), msg.repetitions('PID.4').length, msg.repetitions('ZZZ.1').length, msg.repetitions('OBX[2].3').length];`)).toEqual(['1001', 'SSN-1^^^USA^SS', 'SSN-1^^^USA^SS', 0, 0, 1]);
  });

  it('writes a repetition, and leaves one out with filter and join', async () => {
    expect((await lines("msg.repetitions('PID.3')[1].setText('PID.3.1', 'x^y'); msg.repetitions('PID.3')[0].set('PID.3.4', 'H');"))[1]).toBe('PID|1||1001^^^H^MR~x\\S\\y^^^USA^SS||DOE^JANE||19800203');
    expect((await lines("msg.set('PID.3', msg.repetitions('PID.3').filter(function (id) { return id.get('PID.3.5') !== 'SS'; }).join('~'));"))[1]).toBe('PID|1||1001^^^HOSP^MR||DOE^JANE||19800203');
  });

  it('goes through groups, and groups in them', async () => {
    expect(await run(`
      return msg.groups('OBR', { until: 'ORC' }).map(function (order) {
        return order.first.get('OBR.2') + ':' + order.groups('OBX').map(function (r) { return r.first.get('OBX.3') + '(' + r.segments('NTE').length + ')'; }).join() + ':' + order.segments().length;
      });`)).toEqual(['A1:WBC(1),HGB(0):4', 'A2:GLU(0):2']);
    expect(await run("return msg.groups('OBR', { until: ['ORC', 'NTE'] })[0].toString();")).toBe('OBR|1|A1||CBC\rOBX|1|NM|WBC^White cells||7.1');
  });

  it('inserts, copies and removes', async () => {
    expect((await lines(`
      var obx = msg.segments('OBX');
      msg.insertSegment('NTE', { after: obx[1] }).setText('NTE.3', 'x');
      msg.insertSegment(obx[2], { before: obx[2] }).set('OBX.1', '9');
      msg.insertSegment('ZPI|1');
      obx[0].remove();
      msg.segments('NTE')[0].remove();`)).slice(4)).toEqual(['OBX|2|NM|HGB^Hemoglobin||13.2', 'NTE|||x', 'ORC|RE|A2', 'OBR|2|A2||GLU', 'OBX|9|NM|GLU^Glucose||99', 'OBX|1|NM|GLU^Glucose||99', 'ZPI|1']);
  });

  it('copies a segment into a message a script made', async () => {
    expect(await run("var out = parseHL7('MSH|^~\\\\&|A'); out.insertSegment(msg.segments('PID')[0]).delete('PID.3'); return out.toString();")).toBe('MSH|^~\\&|A\rPID|1||||DOE^JANE||19800203');
  });

  it('leaves the sandbox as its text', async () => {
    expect(await run("return { s: msg.segments('ORC')[0], r: msg.repetitions('PID.3')[1], g: msg.groups('ORC', { until: 'OBR' }) };")).toEqual({ s: 'ORC|RE|A1', r: 'SSN-1^^^USA^SS', g: ['ORC|RE|A1', 'ORC|RE|A2'] });
  });

  it.each([
    ["msg.segments('obx')", '"obx" is not the name of a segment'],
    ["msg.segments($c('none'))", '"" is not the name of a segment'],
    ["msg.groups('OBR')[0].segments('obx')", '"obx" is not the name of a segment'],
    ["msg.groups('OBR', { untill: 'ORC' })", 'there is no option untill; it has until'],
    ["msg.repetitions('PID.3.1')", 'The path PID.3.1 does not name a whole field'],
    ["msg.repetitions('PID.3')[0].get('PID.4')", 'The path PID.4 is not one of PID.3'],
    ["msg.repetitions('PID.3')[0].get('PID.30')", 'The path PID.30 is not one of PID.3'],
    ["msg.insertSegment('NTE', { after: msg.segments('ZZZ')[0] })", 'insertSegment: after is not a segment, such as msg.segments("OBX")[0]'],
    ["msg.insertSegment('NTE', msg.segments('OBX')[0])", 'insertSegment: the place is { before: segment } or { after: segment }'],
    ["msg.insertSegment('NTE', null)", 'insertSegment: the place is { before: segment } or { after: segment }'],
    ["msg.insertSegment({ __segment: 99 })", 'This is not a segment of an HL7 message'],
    ["msg.insertSegment('NTE|1\\rNTE|2')", 'insertSegment takes one segment, and the text has a line break'],
  ])('refuses %s', async (code, message) => {
    expect(await failure(`return ${code};`)).toBe(message);
  });
});

describe('notConverted in a script', () => {
  it('stops the script and says what was not converted and why', async () => {
    expect(await failure("var a = notConverted('java.util.UUID.randomUUID()', 'It uses Java'); return a;"))
      .toBe('The import did not convert this piece of the Mirth script: java.util.UUID.randomUUID() (It uses Java)');
  });
});
