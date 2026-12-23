import { describe, it, expect } from 'vitest';
import { Hl7Message } from '../hl7-message.js';

const ADT_A01 = [
  'MSH|^~\\&|SENDER|SFAC|RECV|RFAC|20260101120000||ADT^A01|MSG001|P|2.5.1',
  'EVN|A01|20260101120000',
  'PID|1||12345^^^MRN||Doe^John^Q||19800101|M',
  'PV1|1|I|ICU^101^A',
].join('\r');

const MINIMAL_MSG = 'MSH|^~\\&';

const MULTI_OBX = [
  'MSH|^~\\&|LAB|LFAC|EMR|EFAC|20260101||ORU^R01|MSG002|P|2.5.1',
  'OBX|1|NM|WBC||7.5|10*3/uL',
  'OBX|2|NM|RBC||4.5|10*6/uL',
  'OBX|3|NM|HGB||14.2|g/dL',
].join('\r');

describe('Hl7Message.parse', () => {
  it('parses a simple ADT^A01 message', () => {
    const msg = Hl7Message.parse(ADT_A01);

    expect(msg.encoding.fieldSep).toBe('|');
    expect(msg.encoding.componentSep).toBe('^');
  });

  it('throws for non-MSH message', () => {
    expect(() => Hl7Message.parse('PID|1||12345')).toThrow('must start with MSH');
  });

  it('throws for an MSH-2 that is not three to five distinct characters', () => {
    expect(() => Hl7Message.parse('MSH|^~|SND|SF|RCV|RF|20260101||ADT^A01|C1|P|2.5\rPID|1||A&B'))
      .toThrow('Invalid MSH-2 encoding characters');
    expect(() => Hl7Message.parse('MSH|^^\\&|SND|SF|RCV|RF|20260101||ADT^A01|C1|P|2.5'))
      .toThrow('Invalid MSH-2 encoding characters');
  });

  it('reads a message whose MSH-2 has no subcomponent character as it did before #187, keeping & literal', () => {
    const raw = 'MSH|^~\\|SND|SF|RCV|RF|20260101||ADT^A01|C1|P|2.3\rPID|1||123^^^MRN~456^^^SSN||SMITH & SONS^ANN';
    const msg = Hl7Message.parse(raw);
    expect(msg.get('MSH.10')).toBe('C1');
    expect(msg.getRaw('MSH.2')).toBe('^~\\');
    expect(msg.get('PID.3[2].4')).toBe('SSN');
    expect(msg.get('PID.5.1')).toBe('SMITH & SONS');
    expect(msg.toString()).toBe(raw);
  });

  it('throws for empty input', () => {
    expect(() => Hl7Message.parse('')).toThrow('non-empty string');
  });

  it('parses minimal message (just MSH)', () => {
    const msg = Hl7Message.parse(MINIMAL_MSG);

    expect(msg.get('MSH.1')).toBe('|');
    expect(msg.get('MSH.2')).toBe('^~\\&');
  });

  it('reads a message with many blank lines between two segments in time that follows its length', () => {
    const start = performance.now();
    const message = Hl7Message.parse(ADT_A01 + '\r'.repeat(40_000) + 'NTE|1||kept');
    expect(message.get('NTE.3')).toBe('kept');
    expect(message.get('PID.5.1')).toBe('Doe');
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe('get', () => {
  it('gets a simple field value', () => {
    const msg = Hl7Message.parse(ADT_A01);

    expect(msg.get('MSH.3')).toBe('SENDER');
    expect(msg.get('MSH.4')).toBe('SFAC');
    expect(msg.get('MSH.5')).toBe('RECV');
  });

  it('gets MSH.1 (field separator)', () => {
    const msg = Hl7Message.parse(ADT_A01);

    expect(msg.get('MSH.1')).toBe('|');
  });

  it('gets MSH.2 (encoding characters)', () => {
    const msg = Hl7Message.parse(ADT_A01);

    expect(msg.get('MSH.2')).toBe('^~\\&');
  });

  it('gets a component value', () => {
    const msg = Hl7Message.parse(ADT_A01);

    expect(msg.get('PID.5.1')).toBe('Doe');
    expect(msg.get('PID.5.2')).toBe('John');
    expect(msg.get('PID.5.3')).toBe('Q');
  });

  it('gets a subcomponent value', () => {
    const msg = Hl7Message.parse(ADT_A01);

    expect(msg.get('PID.3.1.1')).toBe('12345');
    expect(msg.get('PID.3.4.1')).toBe('MRN');
  });

  it('returns undefined for non-existent path', () => {
    const msg = Hl7Message.parse(ADT_A01);

    expect(msg.get('ZZZ.1')).toBeUndefined();
    expect(msg.get('PID.99')).toBeUndefined();
    expect(msg.get('PID.3.99')).toBeUndefined();
  });

  it('gets message type convenience property', () => {
    const msg = Hl7Message.parse(ADT_A01);

    expect(msg.messageType).toBe('ADT');
  });

  it('gets message control ID convenience property', () => {
    const msg = Hl7Message.parse(ADT_A01);

    expect(msg.messageControlId).toBe('MSG001');
  });

  it('gets from specific segment index (OBX[2])', () => {
    const msg = Hl7Message.parse(MULTI_OBX);

    expect(msg.get('OBX[1].3')).toBe('WBC');
    expect(msg.get('OBX[2].3')).toBe('RBC');
    expect(msg.get('OBX[3].3')).toBe('HGB');
  });

  it('gets value from field with empty components', () => {
    const msg = Hl7Message.parse(ADT_A01);

    expect(msg.get('PID.3.2')).toBe('');
    expect(msg.get('PID.3.3')).toBe('');
  });
});

describe('set', () => {
  it('modifies an existing value', () => {
    const msg = Hl7Message.parse(ADT_A01);
    msg.set('PID.5.1', 'Smith');

    expect(msg.get('PID.5.1')).toBe('Smith');
    expect(msg.get('PID.5.2')).toBe('John');
  });

  it('sets a new value on an existing segment', () => {
    const msg = Hl7Message.parse(ADT_A01);
    msg.set('PID.30', 'NEW');

    expect(msg.get('PID.30')).toBe('NEW');
  });

  it('creates intermediate levels as needed', () => {
    const msg = Hl7Message.parse(MINIMAL_MSG);
    msg.set('PID.3.1.1', '12345');

    expect(msg.get('PID.3.1.1')).toBe('12345');
  });

  it('creates a new segment if it does not exist', () => {
    const msg = Hl7Message.parse(MINIMAL_MSG);
    msg.set('ZZ1.1', 'test');

    expect(msg.get('ZZ1.1')).toBe('test');
    expect(msg.getSegmentCount('ZZ1')).toBe(1);
  });
});

describe('a write to a position no message has (#705)', () => {
  it.each([
    ['a field', 'PID.1001', 'field number a script can write to is 1000'],
    ['a field of a segment that is not there', 'ZZZ.200000', 'field number a script can write to is 1000'],
    ['a repetition', 'PID.3[65537]', 'number of a part of a field a script can write to is 65536'],
    ['a component', 'PID.5.65537', 'number of a part of a field a script can write to is 65536'],
    ['a subcomponent', 'PID.5.1.65537', 'number of a part of a field a script can write to is 65536'],
  ])('refuses %s and leaves the message as it was', (_what, path, limit) => {
    const msg = Hl7Message.parse(ADT_A01);
    const before = msg.toString();

    expect(() => { msg.set(path, 'x'); }).toThrow(`Cannot write to "${path}": the highest ${limit}`);
    expect(() => { msg.setText(path, 'x'); }).toThrow(`Cannot write to "${path}": the highest ${limit}`);
    expect(msg.toString()).toBe(before);
  });

  it('still reads and deletes nothing there', () => {
    const msg = Hl7Message.parse(ADT_A01);
    const before = msg.toString();

    msg.delete('PID.200000');
    expect(msg.get('PID.200000')).toBeUndefined();
    expect(msg.toString()).toBe(before);
  });

  it('writes up to the highest field and part', () => {
    const msg = Hl7Message.parse(ADT_A01);

    msg.set('ZZZ.1000', 'last');
    msg.set('OBX.5[1].65536', 'sample');
    const again = Hl7Message.parse(msg.toString());
    expect(again.get('ZZZ.1000')).toBe('last');
    expect(again.get('OBX.5.65536')).toBe('sample');
  });
});

describe('delete', () => {
  it('deletes a field value', () => {
    const msg = Hl7Message.parse(ADT_A01);
    msg.delete('PID.5');

    expect(msg.get('PID.5')).toBeUndefined();
  });

  it('deletes an entire segment', () => {
    const msg = Hl7Message.parse(ADT_A01);
    msg.delete('EVN');

    expect(msg.getSegmentCount('EVN')).toBe(0);
  });

  it('does not throw for non-existent path', () => {
    const msg = Hl7Message.parse(ADT_A01);

    expect(() => msg.delete('ZZZ.1')).not.toThrow();
  });
});

describe('getSegmentString', () => {
  it('returns full segment as string', () => {
    const msg = Hl7Message.parse(ADT_A01);
    const evn = msg.getSegmentString('EVN');

    expect(evn).toBe('EVN|A01|20260101120000');
  });

  it('returns undefined for non-existent segment', () => {
    const msg = Hl7Message.parse(ADT_A01);

    expect(msg.getSegmentString('ZZZ')).toBeUndefined();
  });
});

describe('getSegmentCount', () => {
  it('counts multiple segments of same type', () => {
    const msg = Hl7Message.parse(MULTI_OBX);

    expect(msg.getSegmentCount('OBX')).toBe(3);
  });

  it('returns 0 for non-existent segment type', () => {
    const msg = Hl7Message.parse(ADT_A01);

    expect(msg.getSegmentCount('OBX')).toBe(0);
  });
});

describe('toString', () => {
  it('round-trips a parsed message back to original', () => {
    const msg = Hl7Message.parse(ADT_A01);

    expect(msg.toString()).toBe(ADT_A01);
  });

  it('round-trips minimal message', () => {
    const msg = Hl7Message.parse(MINIMAL_MSG);

    expect(msg.toString()).toBe(MINIMAL_MSG);
  });

  it('round-trips multi-OBX message', () => {
    const msg = Hl7Message.parse(MULTI_OBX);

    expect(msg.toString()).toBe(MULTI_OBX);
  });

  it('preserves custom delimiters', () => {
    const custom = 'MSH#@!$%#SENDER#SFAC#RECV#RFAC#20260101120000##ADT@A01#MSG001#P#2.5.1';
    const msg = Hl7Message.parse(custom);

    expect(msg.toString()).toBe(custom);
  });

  it('includes modifications in output', () => {
    const msg = Hl7Message.parse(ADT_A01);
    msg.set('PID.5.1', 'Smith');

    const output = msg.toString();
    expect(output).toContain('Smith^John^Q');
  });

  it('handles trailing segment delimiter', () => {
    const withTrailing = ADT_A01 + '\r';
    const msg = Hl7Message.parse(withTrailing);

    expect(msg.getSegmentCount('PV1')).toBe(1);
  });
});

describe('field repetitions', () => {
  it('parses and retrieves repetitions', () => {
    const raw = [
      'MSH|^~\\&|SENDER|SFAC|RECV|RFAC|20260101||ADT^A01|MSG001|P|2.5.1',
      'PID|1||ID1~ID2||Doe^John',
    ].join('\r');

    const msg = Hl7Message.parse(raw);

    expect(msg.get('PID.3[1].1.1')).toBe('ID1');
    expect(msg.get('PID.3[2].1.1')).toBe('ID2');
  });
});

describe('a message written back after a change (#415)', () => {
  const received = ['MSH|^~\\&|LAB|||HOSP|20240101||ADT^A01^|1|P|2.5.1|||', 'PID|1||123^^^MRN^^|A&B&&^C|DOE^JOHN^^^^|||~|', 'PV1|', 'NTE', 'OBX|1|NM|&&^^||~~|'].join('\r');

  it('is as received when nothing changed', () => {
    expect(Hl7Message.parse(received).toString()).toBe(received);
  });

  it.each([
    ['PID.5.1', 'ROE', 'DOE^JOHN^^^^', 'ROE^JOHN^^^^'],
    ['PV1.2', 'I', 'PV1|', 'PV1||I'],
    ['PID.3[1].1', '456', '123^^^MRN^^', '456^^^MRN^^'],
  ])('keeps every empty and trailing part but the one set: %s', (path, value, before, after) => {
    const msg = Hl7Message.parse(received);
    msg.set(path, value);
    expect(msg.toString()).toBe(received.replace(before, after));
  });

  it('keeps the empty fields before a deleted last one', () => {
    const msg = Hl7Message.parse('MSH|^~\\&|A\rPID|1|||9');
    msg.delete('PID.4');
    expect(msg.toString()).toBe('MSH|^~\\&|A\rPID|1||');
  });

  it('still says that an empty field has no value', () => {
    const msg = Hl7Message.parse(received);
    expect([msg.get('PID.2'), msg.getRaw('PID.2'), msg.getText('PID.9'), msg.getRaw('PID.9'), msg.getRaw('PID.5')]).toEqual([undefined, undefined, undefined, undefined, 'DOE^JOHN^^^^']);
  });
});

describe('a line that only looks like a header (#344)', () => {
  const header = 'MSH|^~\\&|LAB|HOSP|||20260101||ORU^R01|1|P|2.5';

  it.each([
    ['one with another field separator', 'MSH#^~\\&#OTHER#HOSP'],
    ['one with a longer name', 'MSHX|1|2'],
    ['one without a separator', 'MSH'],
  ])('keeps %s as it is when the message changes', (_name, line) => {
    const message = Hl7Message.parse([header, 'PID|1||A', line, 'PV1|1'].join('\r'));

    message.set('PID.3', 'B');

    expect(message.toString()).toBe([header, 'PID|1||B', line, 'PV1|1'].join('\r'));
  });
});

it.each([['repetitions', '~'], ['components', '^'], ['subcomponents', '&']])('writes a field of 200,000 %s back (#344)', (_name, separator) => {
  const long = `MSH|^~\\&|LAB\rOBX|1|TX|||${`a${separator}`.repeat(200_000)}`;

  expect(Hl7Message.parse(long).toString() === long).toBe(true);
});

describe('delete removes everything at the depth the path names', () => {
  const RAW = [
    'MSH|^~\\&|A|B|C|D|20260101||ADT^A01|1|P|2.5',
    'PID|1||111^^^MRN~222^^^SSN||DOE^JOHN^Q&JR||19800101|M|||1 MAIN ST^APT 2^BOSTON^MA^02134',
  ].join('\r');

  it('removes a whole composite field, not just its first component', () => {
    const msg = Hl7Message.parse(RAW);
    msg.delete('PID.5');

    expect(msg.get('PID.5')).toBeUndefined();
    expect(msg.get('PID.5.2')).toBeUndefined();
    expect(msg.getSegmentString('PID')).toBe('PID|1||111^^^MRN~222^^^SSN||||19800101|M|||1 MAIN ST^APT 2^BOSTON^MA^02134');
  });

  it('removes every repetition of a repeating field', () => {
    const msg = Hl7Message.parse(RAW);
    msg.delete('PID.3');

    expect(msg.toString()).not.toContain('111');
    expect(msg.toString()).not.toContain('222');
  });

  it('removes a whole address', () => {
    const msg = Hl7Message.parse(RAW);
    msg.delete('PID.11');

    expect(msg.getSegmentString('PID')).toBe('PID|1||111^^^MRN~222^^^SSN||DOE^JOHN^Q&JR||19800101|M||');
  });

  it('removes one repetition and leaves the others', () => {
    const msg = Hl7Message.parse(RAW);
    msg.delete('PID.3[2]');

    expect(msg.get('PID.3[1].1')).toBe('111');
    expect(msg.get('PID.3[2].1')).toBeUndefined();
    expect(msg.toString()).not.toContain('SSN');
  });

  it('removes one component, including its subcomponents', () => {
    const msg = Hl7Message.parse(RAW);
    msg.delete('PID.5.3');

    expect(msg.getSegmentString('PID')).toContain('|DOE^JOHN|');
  });

  it('removes one subcomponent and leaves its siblings', () => {
    const msg = Hl7Message.parse(RAW);
    msg.delete('PID.5.3.2');

    expect(msg.getSegmentString('PID')).toContain('|DOE^JOHN^Q|');
  });

  it('removes a component of a named repetition', () => {
    const msg = Hl7Message.parse(RAW);
    msg.delete('PID.3[2].4');

    expect(msg.getSegmentString('PID')).toContain('|111^^^MRN~222^^|');
  });

  it.each(['PID.40', 'PID.3[9]', 'PID.5.9', 'PID.5.3.9', 'PID[2].5', 'ZZZ.1.1'])(
    'does nothing for %s, which is not in the message',
    (path) => {
      const msg = Hl7Message.parse(RAW);
      msg.delete(path);
      expect(msg.toString()).toBe(RAW);
    },
  );
});

describe('parse accepts the line endings real feeds use', () => {
  const SEGMENTS = ['MSH|^~\\&|A|B|C|D|20260101||ADT^A01|1|P|2.5', 'PID|1||000123||DOE^JOHN', 'PV1|1|I'];

  it.each([
    ['carriage return (the standard)', '\r'],
    ['CRLF (Windows files)', '\r\n'],
    ['line feed (Unix files)', '\n'],
  ])('reads segments separated by %s', (_name, separator) => {
    const msg = Hl7Message.parse(SEGMENTS.join(separator));

    expect(msg.get('MSH.12')).toBe('2.5');
    expect(msg.get('PID.5.2')).toBe('JOHN');
    expect(msg.get('PV1.2')).toBe('I');
    expect(msg.getSegmentCount('PID')).toBe(1);
  });

  it('reads a message with mixed line endings and a trailing newline', () => {
    const msg = Hl7Message.parse(`${SEGMENTS[0]!}\r\n${SEGMENTS[1]!}\n${SEGMENTS[2]!}\r\r\n`);

    expect(msg.get('PV1.2')).toBe('I');
    expect(msg.toString()).toBe(SEGMENTS.join('\r'));
  });

  it('always writes the standard carriage return', () => {
    expect(Hl7Message.parse(SEGMENTS.join('\n')).toString()).toBe(SEGMENTS.join('\r'));
  });

  it('ignores a byte order mark and leading blank lines', () => {
    const msg = Hl7Message.parse(`${String.fromCharCode(0xFEFF)}\r\n  ${SEGMENTS.join('\r')}`);

    expect(msg.messageControlId).toBe('1');
    expect(msg.get('PID.3')).toBe('000123');
  });

  it('keeps a line feed that is inside a field when segments end in carriage returns', () => {
    // Some senders put raw line breaks in free text. With CR segment ends the
    // LF can only be field content, so it must not start a new segment.
    const msg = Hl7Message.parse(`${SEGMENTS[0]!}\rNTE|1||line one\nline two\r${SEGMENTS[2]!}`);

    expect(msg.get('NTE.3')).toBe('line one\nline two');
    expect(msg.getSegmentCount('PV1')).toBe(1);
  });

  it('rejects text that is not an HL7 message', () => {
    expect(() => Hl7Message.parse('PID|1')).toThrow('HL7 message must start with MSH');
    expect(() => Hl7Message.parse('   ')).toThrow('HL7 message must start with MSH');
  });
});

describe('Hl7Message escaping', () => {
  const RAW = 'MSH|^~\\&|APP|FAC|||20260101||ORU^R01|C1|P|2.5.1\rOBX|1|TX|NOTE||Smith \\T\\ Sons\\F\\Ltd';

  it('get returns the field as encoded in the message', () => {
    expect(Hl7Message.parse(RAW).get('OBX.5')).toBe('Smith \\T\\ Sons\\F\\Ltd');
  });

  it('getText returns the decoded text', () => {
    expect(Hl7Message.parse(RAW).getText('OBX.5')).toBe('Smith & Sons|Ltd');
  });

  it('getText is undefined for a missing path', () => {
    expect(Hl7Message.parse(RAW).getText('ZZZ.1')).toBeUndefined();
  });

  it('setText encodes every delimiter so the value stays one field', () => {
    const msg = Hl7Message.parse(RAW);
    msg.setText('OBX.5', 'a|b^c&d~e\\f\r\ng');

    const out = msg.toString();
    expect(out.split('\r')).toHaveLength(2);
    expect(Hl7Message.parse(out).getText('OBX.5')).toBe('a|b^c&d~e\\f\r\ng');
    expect(Hl7Message.parse(out).get('OBX.6')).toBeUndefined();
  });

  it('set keeps component separators (a composite can be set in one call)', () => {
    const msg = Hl7Message.parse(RAW);
    msg.set('OBX.3', 'CODE^Text^L');
    expect(Hl7Message.parse(msg.toString()).get('OBX.3.2')).toBe('Text');
  });

  it('set never lets a value add a field or a segment', () => {
    const msg = Hl7Message.parse(RAW);
    msg.set('OBX.5', 'one|two\rPID|1||999\nZZZ|x');

    const out = msg.toString();
    expect(out.split('\r')).toHaveLength(2);
    expect(Hl7Message.parse(out).getSegmentCount('PID')).toBe(0);
    expect(Hl7Message.parse(out).getText('OBX.5')).toBe('one|two\rPID|1||999\nZZZ|x');
  });
});

describe('Hl7Message getText line breaks (#191)', () => {
  const withNote = (note: string): Hl7Message => Hl7Message.parse(`MSH|^~\\&|A\rNTE|1||${note}`);

  it.each([
    ['a\\.br\\b', 'a\nb'],
    ['a\\.br\\\\.br\\b', 'a\n\nb'],
    ['a\\X0A\\b\\X0D\\\\X0A\\c', 'a\nb\r\nc'],
    ['\\XC3\\\\.br\\\\XA9\\', 'Ã\n©'],
    // Escaped twice by a sender: the inner escape is read, and the outer characters stay.
    ['a\\\\.br\\\\b\\\\X0A\\\\c', 'a\\\n\\b\\\n\\c'],
    ['\\E\\.br\\E\\', '\\.br\\'],
    ['a\\.br b', 'a\\.br b'],
    ['a\\.BR\\b\\.sp2\\c\\.ce\\d\\H\\e\\N\\', 'a\\.BR\\b\\.sp2\\c\\.ce\\d\\H\\e\\N\\'],
    ['{\\rtf1 a\\par b}', '{\\rtf1 a\\par b}'],
  ])('reads %s as %j', (note, text) => {
    const msg = withNote(note);
    expect(msg.getText('NTE.3')).toBe(text);
    expect(msg.getRaw('NTE.3')).toBe(note);
  });

  it('writes a line feed as a hex escape, which a text field may hold', () => {
    const msg = withNote('a\\.br\\b');
    msg.setText('NTE.3', msg.getText('NTE.3')!);
    expect(msg.getRaw('NTE.3')).toBe('a\\X0A\\b');
  });
});

describe('Hl7Message explicit nulls (#190)', () => {
  const RAW_NULLS = 'MSH|^~\\&|A\rPID|1||""~7^""^C&""|""||"" |"|""""\rPID|2';

  it.each([
    ['PID.4', true], ['PID.4.1', true], ['PID.4.1.1', true], ['PID.3[1]', true], ['PID.3[2].2', true], ['PID.3[2].3.2', true],
    ['PID.3', false], ['PID.3[2]', false], ['PID.4.2', false], ['PID.5', false], ['PID.6', false], ['PID.7', false], ['PID.8', false],
    ['PID.30', false], ['PID[2].4', false], ['ZZZ.1', false],
  ])('at %s: %s', (path, expected) => {
    expect(Hl7Message.parse(RAW_NULLS).isNull(path)).toBe(expected);
  });

  it('keeps get as it was', () => {
    expect(Hl7Message.parse(RAW_NULLS).get('PID.4')).toBe('""');
  });

  it('writes one in place of all that was there', () => {
    const msg = Hl7Message.parse(RAW_NULLS);
    msg.setNull('PID.3');
    msg.setNull('PID[2].5.2');
    expect(msg.toString()).toBe('MSH|^~\\&|A\rPID|1||""|""||"" |"|""""\rPID|2||||^""');
  });

  it('refuses a path without a field', () => {
    const msg = Hl7Message.parse(RAW_NULLS);
    expect(() => msg.isNull('PID')).toThrow('"PID" names no field');
    expect(() => { msg.setNull('ZZZ'); }).toThrow('"ZZZ" names no field');
    expect(msg.getSegmentCount('ZZZ')).toBe(0);
  });
});

describe('Hl7Message getText hex escapes by MSH-18 (#194)', () => {
  const withCharset = (msh18: string, nte: string): Hl7Message =>
    Hl7Message.parse(`MSH|^~\\&|A|B|C|D|2026||ORU^R01|1|P|2.5.1||||||${msh18}\rNTE|1||${nte}`);

  it('decodes as UTF-8 when MSH-18 says UNICODE UTF-8', () => {
    expect(withCharset('UNICODE UTF-8', 'caf\\XC3A9\\').getText('NTE.3')).toBe('café');
  });

  it('keeps a lone Latin-1 byte under UTF-8 instead of replacing it', () => {
    expect(withCharset('UNICODE UTF-8', 'caf\\XE9\\').getText('NTE.3')).toBe('café');
  });

  it('accepts the UTF-8 spellings senders use, in any case', () => {
    for (const msh18 of ['unicode utf-8', 'UTF-8', 'utf8', 'UNICODE UTF-8~8859/1']) {
      expect(withCharset(msh18, 'caf\\XC3A9\\').getText('NTE.3')).toBe('café');
    }
  });

  it('reads 0x80 to 0x9F as Windows-1252 when MSH-18 is absent, ASCII or 8859/1', () => {
    for (const msh18 of ['', 'ASCII', '8859/1']) {
      expect(withCharset(msh18, '\\X93\\q\\X94\\').getText('NTE.3')).toBe('“q”');
    }
  });

  it('reads the bytes of a UTF-8 message without MSH-18 one per character, as before', () => {
    expect(withCharset('', 'caf\\XC3A9\\').getText('NTE.3')).toBe('cafÃ©');
  });

  it('follows MSH-18 when a script changes it', () => {
    const msg = withCharset('', 'caf\\XC3A9\\');
    msg.set('MSH.18', 'UNICODE UTF-8');
    expect(msg.getText('NTE.3')).toBe('café');
  });

  it('round-trips non-ASCII text through setText and getText unchanged', () => {
    const msg = withCharset('UNICODE UTF-8', '');
    msg.setText('NTE.3', 'café “q”|’');
    expect(Hl7Message.parse(msg.toString()).getText('NTE.3')).toBe('café “q”|’');
  });

  it('decodes as UTF-8 when MSH-18 says plain UNICODE', () => {
    expect(withCharset('UNICODE', 'caf\\XC3A9\\').getText('NTE.3')).toBe('café');
  });

  it('reads only the first repetition of MSH-18', () => {
    expect(withCharset('8859/1~UNICODE UTF-8', 'caf\\XC3A9\\').getText('NTE.3')).toBe('cafÃ©');
    expect(withCharset('UNICODE~8859/1', 'caf\\XC3A9\\').getText('NTE.3')).toBe('café');
  });

  it('reads four digits as two bytes unless the channel says the sender writes code points', () => {
    expect(withCharset('', 'it\\X2019\\s').getText('NTE.3')).toBe('it \x19s');
  });
});

describe('Hl7Message getText for a sender that writes code points (#194)', () => {
  const parse = (msh18: string, nte: string): Hl7Message =>
    Hl7Message.parse(`MSH|^~\\&|A|B|C|D|2026||ORU^R01|1|P|2.5.1||||||${msh18}\rNTE|1||${nte}`, { hexCodePoints: true });

  it('reads a four-digit escape as a code point whatever MSH-18 says', () => {
    for (const msh18 of ['', 'ASCII', '8859/1', 'UNICODE UTF-8']) {
      expect(parse(msh18, 'dose \\X2264\\ 5 mg, it\\X2019\\s').getText('NTE.3')).toBe('dose ≤ 5 mg, it’s');
    }
  });

  it('reads the two-digit escapes beside them by MSH-18', () => {
    expect(parse('', '\\X93\\q\\X94\\ it\\X2019\\s').getText('NTE.3')).toBe('“q” it’s');
  });

  it('reads UTF-8 bytes as UTF-8 when MSH-18 says UTF-8', () => {
    expect(parse('UNICODE UTF-8', 'Ren\\XC3A9\\').getText('NTE.3')).toBe('René');
  });

  it('keeps a line break written as 0D0A', () => {
    expect(parse('', 'a\\X0D0A\\b').getText('NTE.3')).toBe('a\r\nb');
  });

  it('follows MSH-18 when a script changes it', () => {
    const msg = parse('', 'Ren\\XC3A9\\');
    expect(msg.getText('NTE.3')).toBe('Ren쎩');
    msg.set('MSH.18', 'UNICODE UTF-8');
    expect(msg.getText('NTE.3')).toBe('René');
  });

  it('changes nothing get returns or toString writes', () => {
    const raw = 'it\\X2019\\s';
    const msg = parse('', raw);
    expect(msg.get('NTE.3')).toBe(raw);
    expect(msg.toString()).toContain(`NTE|1||${raw}`);
  });
});

describe('Hl7Message MSH-2', () => {
  it('keeps the truncation character of HL7 2.7 and later', () => {
    const raw = 'MSH|^~\\&#|APP|FAC|||20260101||ADT^A01|C1|P|2.7\rPID|1';
    const msg = Hl7Message.parse(raw);

    expect(msg.get('MSH.2')).toBe('^~\\&#');
    expect(msg.get('MSH.3')).toBe('APP');
    expect(msg.toString()).toBe(raw);
  });
});

describe('set replaces everything at the depth the path names', () => {
  const RAW = 'MSH|^~\\&|A|B|C|D|20260101||ADT^A01|1|P|2.5\rPID|1||111^^^MRN~222^^^SSN||DOE^JOHN^Q&X||19800101';

  it('replaces a whole field that had more components than the new value', () => {
    const msg = Hl7Message.parse(RAW);
    msg.set('PID.5', 'SMITH^ANNA');

    expect(msg.getSegmentString('PID')).toBe('PID|1||111^^^MRN~222^^^SSN||SMITH^ANNA||19800101');
    expect(msg.get('PID.5.2')).toBe('ANNA');
    expect(msg.get('PID.5.3')).toBeUndefined();
  });

  it('replaces every repetition when the path names the field', () => {
    const msg = Hl7Message.parse(RAW);
    msg.set('PID.3', '999^^^MRN');

    expect(msg.getRaw('PID.3')).toBe('999^^^MRN');
    expect(msg.get('PID.3[2]')).toBeUndefined();
  });

  it('keeps repetitions in the new value addressable', () => {
    const msg = Hl7Message.parse(RAW);
    msg.set('PID.3', 'A^^^X~B^^^Y');

    expect(msg.get('PID.3[2].1')).toBe('B');
    expect(msg.get('PID.3[2].4')).toBe('Y');
  });

  it('clears a field when set to an empty string', () => {
    const msg = Hl7Message.parse(RAW);
    msg.set('PID.5', '');

    expect(msg.getSegmentString('PID')).toBe('PID|1||111^^^MRN~222^^^SSN||||19800101');
  });

  it('replaces one repetition and leaves the others', () => {
    const msg = Hl7Message.parse(RAW);
    msg.set('PID.3[2]', '333');

    expect(msg.getRaw('PID.3')).toBe('111^^^MRN~333');
  });

  it('replaces one component with all its subcomponents', () => {
    const msg = Hl7Message.parse(RAW);
    msg.set('PID.5.3', 'Z');

    expect(msg.getRaw('PID.5')).toBe('DOE^JOHN^Z');
  });

  it('replaces one subcomponent and leaves its siblings', () => {
    const msg = Hl7Message.parse(RAW);
    msg.set('PID.5.3.1', 'R');

    expect(msg.getRaw('PID.5')).toBe('DOE^JOHN^R&X');
  });

  it('setText replaces the whole field with one encoded value', () => {
    const msg = Hl7Message.parse(RAW);
    msg.setText('PID.5', 'A^B');

    expect(msg.getRaw('PID.5')).toBe('A\\S\\B');
    expect(msg.getText('PID.5')).toBe('A^B');
    expect(msg.get('PID.5.2')).toBeUndefined();
  });

  it('creates a field, repetition and component that did not exist', () => {
    const msg = Hl7Message.parse(RAW);
    msg.set('PID.11[2].3', 'CITY');
    msg.set('ZZZ.2', 'new');

    expect(msg.getRaw('PID.11')).toBe('~^^CITY');
    expect(msg.getSegmentString('ZZZ')).toBe('ZZZ||new');
  });

  it('still stores MSH.2 exactly as given', () => {
    const msg = Hl7Message.parse(RAW);
    msg.set('MSH.2', '^~\\&#');

    expect(msg.getRaw('MSH.2')).toBe('^~\\&#');
  });
});

describe('find', () => {
  const message = Hl7Message.parse('MSH|^~\\&|LAB\rPID|1||~ ^^^A~99^^^B&C\rOBX|1|TX|N||\rOBX|2|TX|N||""\rOBX|3|TX|N||last');

  it.each([
    ['PID.3.1', '99'], ['PID.3', '99'], ['PID.3.4', 'A'], ['PID.3[3].4', 'B&C'], ['PID.3[3].4.2', 'C'], ['OBX.5.1', '""'], ['OBX[3].5.1', 'last'], ['MSH.1', '|'], ['MSH.2', '^~\\&'], ['MSH.3', 'LAB'],
  ])('%s is the first value that is not blank: %s', (path, value) => {
    expect(message.find(path)).toBe(value);
  });

  it.each(['PID.3[1].1', 'PID.3[2].1', 'PID.3[9].1', 'OBX[1].5.1', 'OBX[4].5.1', 'PID.3.9', 'PID.30.1', 'NK1.2.1', 'PID'])('%s has none', (path) => {
    expect(message.find(path)).toBeUndefined();
  });

  it('refuses what is no path', () => {
    expect(() => message.find('nope')).toThrow('Invalid HL7 path');
  });

  it('counts a numbered repetition over all the segments when none is numbered', () => {
    const results = Hl7Message.parse('MSH|^~\\&|LAB\rOBX|1|TX|N||4~\rOBX|2|TX|N\rOBX|3|TX|N||\rOBX|4|TX|N||a~b');
    expect([1, 2, 3, 4, 5, 6].map((at) => results.find(`OBX.5[${String(at)}].1`))).toEqual(['4', undefined, undefined, 'a', 'b', undefined]);
  });
});

describe('getRepetitionCount', () => {
  const message = Hl7Message.parse('MSH|^~\\&|LAB\rPID|1||1^^^A~2~|\rOBX|1|TX|N||4~5\rOBX|2|TX|N\rOBX|3|TX|N||');

  it.each([
    ['PID.3', 3], ['PID.1', 1], ['PID.2', 1], ['PID.4', 1], ['PID.5', 0], ['NK1.2', 0], ['OBX.5', 3], ['OBX[1].5', 2], ['OBX[2].5', 0], ['OBX[3].5', 1], ['OBX[4].5', 0],
    ['MSH.1', 1], ['MSH.2', 1], ['MSH.3', 1], ['MSH.4', 0], ['PID.3[2].1', 3],
  ])('%s has %i', (path, count) => {
    expect(message.getRepetitionCount(path)).toBe(count);
  });

  it('counts an empty field that a write to a later one made', () => {
    const written = Hl7Message.parse('MSH|^~\\&|LAB\rPID|1');
    written.set('PID.5.1', 'DOE');
    expect(written.getRepetitionCount('PID.4')).toBe(1);
  });

  it('refuses a path without a field', () => {
    expect(() => message.getRepetitionCount('PID')).toThrow('"PID" names no field');
  });
});

describe('getRaw', () => {
  const RAW = 'MSH|^~\\&|APP^1.2.3^ISO|B|C|D|20260101||ADT^A01|1|P|2.5\rPID|1||111^^^MRN~222^^^SSN||DOE^JOHN^Q&X';

  it('returns everything at the depth the path names', () => {
    const msg = Hl7Message.parse(RAW);

    expect(msg.getRaw('PID.3')).toBe('111^^^MRN~222^^^SSN');
    expect(msg.getRaw('PID.3[2]')).toBe('222^^^SSN');
    expect(msg.getRaw('PID.5.3')).toBe('Q&X');
    expect(msg.getRaw('PID.5.3.2')).toBe('X');
    expect(msg.getRaw('MSH.3')).toBe('APP^1.2.3^ISO');
    expect(msg.getRaw('PID')).toBe('PID|1||111^^^MRN~222^^^SSN||DOE^JOHN^Q&X');
    expect(msg.getRaw('MSH.1')).toBe('|');
  });

  it('returns undefined for anything that is not there', () => {
    const msg = Hl7Message.parse(RAW);

    expect(msg.getRaw('ZZZ')).toBeUndefined();
    expect(msg.getRaw('ZZZ.1')).toBeUndefined();
    expect(msg.getRaw('PID.9')).toBeUndefined();
    expect(msg.getRaw('PID.3[5]')).toBeUndefined();
    expect(msg.getRaw('PID.5.9')).toBeUndefined();
    expect(msg.getRaw('PID.5.3.9')).toBeUndefined();
  });

  it('get still returns only the first value', () => {
    const msg = Hl7Message.parse(RAW);

    expect(msg.get('PID.3')).toBe('111');
    expect(msg.get('PID.5')).toBe('DOE');
  });
});
