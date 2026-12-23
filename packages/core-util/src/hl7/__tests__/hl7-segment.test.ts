import { describe, it, expect } from 'vitest';
import { Hl7Message } from '../hl7-message.js';
import { groupSegments } from '../hl7-segment.js';

const ORU = [
  'MSH|^~\\&|LAB|HOSP|EHR|HOSP|20260105083000||ORU^R01|42|P|2.5.1',
  'PID|1||1001^^^HOSP^MR~SSN-1^^^USA^SS||DOE^JANE',
  'ORC|RE|A1',
  'OBR|1|A1||CBC^Complete blood count',
  'OBX|1|NM|WBC^White cells||7.1',
  'NTE|1||first \\T\\ last',
  'OBX|2|NM|HGB^Hemoglobin||13.2',
  'ORC|RE|A2',
  'OBR|2|A2||GLU^Glucose',
  'OBX|1|NM|GLU^Glucose||99',
].join('\r');

const oru = (): Hl7Message => Hl7Message.parse(ORU);
const lines = (message: Hl7Message): string[] => message.toString().split('\r');

describe('listSegments', () => {
  it('gives every segment with the name, in the order of the message', () => {
    expect(oru().listSegments('OBX').map((obx) => obx.get('OBX.3.1'))).toEqual(['WBC', 'HGB', 'GLU']);
  });

  it('gives every segment without a name', () => {
    expect(oru().listSegments().map((segment) => segment.name)).toEqual(['MSH', 'PID', 'ORC', 'OBR', 'OBX', 'NTE', 'OBX', 'ORC', 'OBR', 'OBX']);
  });

  it('gives an empty list for a segment the message does not have', () => {
    expect(oru().listSegments('ZZZ')).toEqual([]);
  });

  it('gives the same object for the same segment', () => {
    const message = oru();
    expect(message.listSegments('OBX')[1]).toBe(message.listSegments()[6]);
  });

  it.each(['obx', 'OB', 'OBX.5', 'OBX[1]', ''])('refuses %j, which names no segment', (name) => {
    expect(() => oru().listSegments(name)).toThrow('is not the name of a segment');
  });
});

describe('a segment', () => {
  it('reads as the message does at the same path', () => {
    const nte = oru().listSegments('NTE')[0]!;
    expect(nte.get('NTE.3')).toBe('first \\T\\ last');
    expect(nte.getText('NTE.3')).toBe('first & last');
    expect(nte.getRaw('NTE.3')).toBe('first \\T\\ last');
    expect(nte.getRaw('NTE')).toBe('NTE|1||first \\T\\ last');
    expect(nte.toString()).toBe('NTE|1||first \\T\\ last');
    expect(nte.get('NTE.9')).toBeUndefined();
  });

  it('decodes a hex escape in the charset of its message', () => {
    const message = Hl7Message.parse('MSH|^~\\&|A|B|C|D|20260105||ORU^R01|1|P|2.5||||||UNICODE UTF-8\rNTE|1||caf\\XC3A9\\');
    expect(message.listSegments('NTE')[0]!.getText('NTE.3')).toBe('café');
  });

  it('tells an explicit null from an empty value, and writes one', () => {
    const msg = Hl7Message.parse('MSH|^~\\&|A\rPID|1\rPID|2||""|');
    const [first, second] = msg.listSegments('PID');
    first!.setNull('PID.3.4');
    expect([first!.isNull('PID.3'), first!.isNull('PID.3.4'), second!.isNull('PID.3'), second!.isNull('PID.4')]).toEqual([false, true, true, false]);
    expect(first!.toString()).toBe('PID|1||^^^""');
    expect(() => first!.isNull('PID')).toThrow('names no field');
  });

  it('writes into its message', () => {
    const message = oru();
    const obx = message.listSegments('OBX')[1]!;
    obx.set('OBX.3', 'HB^Hb');
    obx.setText('OBX.5', 'a|b^c');
    obx.delete('OBX.2');
    expect(lines(message)[6]).toBe('OBX|2||HB^Hb||a\\F\\b\\S\\c');
  });

  it('stays the same segment when others before it go away', () => {
    const message = oru();
    const last = message.listSegments('OBX')[2]!;
    message.delete('OBX[1]');
    last.set('OBX.5', '100');
    expect(lines(message).at(-1)).toBe('OBX|1|NM|GLU^Glucose||100');
  });

  it.each([
    ['of another segment', 'OBR.4', 'The path OBR.4 is not one of an OBX segment'],
    ['with a segment number', 'OBX[2].5', 'The path OBX[2].5 numbers the segment, which is given here'],
  ])('refuses a path %s', (_what, path, message) => {
    const obx = oru().listSegments('OBX')[0]!;
    expect(() => obx.get(path)).toThrow(message);
    expect(() => { obx.set(path, 'x'); }).toThrow(message);
  });

  it('refuses to write or delete without a field', () => {
    const obx = oru().listSegments('OBX')[0]!;
    expect(() => { obx.set('OBX', 'x'); }).toThrow('The path OBX names no field');
    expect(() => { obx.delete('OBX'); }).toThrow('The path OBX names no field');
  });

  it('refuses a field number no segment has, as the message does', () => {
    expect(() => { oru().listSegments('OBX')[0]!.set('OBX.99999', 'x'); }).toThrow('the highest field number');
  });

  it('keeps its name, also when a path gives it field 0', () => {
    const message = oru();
    const pid = message.listSegments('PID')[0]!;
    for (const change of [() => pid.set('PID.0', 'ZZZ'), () => pid.setText('PID.0.1', 'ZZZ'), () => pid.delete('PID.0'), () => message.set('PID.0', 'ZZZ'), () => message.delete('PID.0')]) {
      expect(change).toThrow('PID.0 is no field');
    }
    expect(message.toString()).toBe(ORU);
  });

  it('sets the encoding characters as the message does', () => {
    const message = oru();
    message.listSegments('MSH')[0]!.set('MSH.2', '^~\\&#');
    expect(message.toString().startsWith('MSH|^~\\&#|LAB')).toBe(true);
  });
});

describe('repetitionCount', () => {
  const pid = Hl7Message.parse('MSH|^~\\&|A\rPID|1||a~b~||').listSegments('PID')[0]!;

  it.each([['PID.3', 3], ['PID.1', 1], ['PID.4', 0], ['PID.9', 0]])('counts the repetitions of %s', (path, count) => {
    expect(pid.repetitionCount(path)).toBe(count);
  });

  it('counts the separators of MSH as one value, though they hold the one between repetitions', () => {
    const msh = oru().listSegments('MSH')[0]!;
    expect([msh.repetitionCount('MSH.1'), msh.repetitionCount('MSH.2')]).toEqual([1, 1]);
  });

  it('counts an emptied field as none', () => {
    const segment = oru().listSegments('PID')[0]!;
    segment.set('PID.3', '');
    expect(segment.repetitionCount('PID.3')).toBe(0);
  });

  it.each(['PID.3.1', 'PID.3[1]', 'PID'])('refuses %s, which is not a whole field', (path) => {
    expect(() => pid.repetitionCount(path)).toThrow(`The path ${path} does not name a whole field`);
  });
});

describe('remove', () => {
  it('takes that segment out of the message', () => {
    const message = oru();
    message.listSegments('OBX')[1]!.remove();
    expect(message.listSegments('OBX').map((obx) => obx.get('OBX.3.1'))).toEqual(['WBC', 'GLU']);
  });

  it('can remove while going through the list', () => {
    const message = oru();
    for (const obx of message.listSegments('OBX')) obx.remove();
    expect(message.getSegmentCount('OBX')).toBe(0);
  });

  it('refuses a write to a removed segment, which would be lost', () => {
    const message = oru();
    const obx = message.listSegments('OBX')[0]!;
    message.delete('OBX');
    expect(() => { obx.set('OBX.5', '1'); }).toThrow('The OBX segment is no longer in the message');
    expect(() => { obx.delete('OBX.5'); }).toThrow('The OBX segment is no longer in the message');
    expect(() => { obx.remove(); }).toThrow('The OBX segment is no longer in the message');
    expect(obx.get('OBX.5')).toBe('7.1');
  });

  it('refuses to remove MSH', () => {
    expect(() => { oru().listSegments('MSH')[0]!.remove(); }).toThrow('MSH cannot be removed');
  });
});

describe('groupSegments', () => {
  const shape = (message: Hl7Message, start: string, until?: string[]): string[] =>
    groupSegments(message.listSegments(), start, until).map((group) => group.map((segment) => segment.name).join(' '));

  it('starts a group at each segment with the name', () => {
    expect(shape(oru(), 'OBR')).toEqual(['OBR OBX NTE OBX ORC', 'OBR OBX']);
  });

  it('ends a group before a segment named in until', () => {
    expect(shape(oru(), 'OBR', ['ORC'])).toEqual(['OBR OBX NTE OBX', 'OBR OBX']);
  });

  it('splits a group again, such as each result with its notes', () => {
    const [order] = groupSegments(oru().listSegments(), 'OBR', ['ORC']);
    expect(groupSegments(order!, 'OBX').map((group) => group.map((segment) => segment.name).join(' '))).toEqual(['OBX NTE', 'OBX']);
  });

  it('gives no group when the message has no such segment', () => {
    expect(shape(oru(), 'SPM')).toEqual([]);
  });

  it('refuses a name in until that is no segment name', () => {
    expect(() => groupSegments(oru().listSegments(), 'OBR', ['orc'])).toThrow('"orc" is not the name of a segment');
  });
});

describe('insertSegment', () => {
  it('adds a segment by name at the end', () => {
    const message = oru();
    message.insertSegment('ZPI').set('ZPI.2', 'x');
    expect(lines(message).at(-1)).toBe('ZPI||x');
  });

  it('adds one after or before another', () => {
    const message = oru();
    const [first, second] = message.listSegments('OBX');
    message.insertSegment('NTE', { after: second! }).setText('NTE.3', 'a|b');
    message.insertSegment('NTE|9||before', { before: first! });
    expect(lines(message).slice(4, 9)).toEqual(['NTE|9||before', 'OBX|1|NM|WBC^White cells||7.1', 'NTE|1||first \\T\\ last', 'OBX|2|NM|HGB^Hemoglobin||13.2', 'NTE|||a\\F\\b']);
  });

  it('copies a segment, which then is one of its own', () => {
    const message = oru();
    const obx = message.listSegments('OBX')[2]!;
    message.insertSegment(obx, { after: obx }).set('OBX.1', '2');
    expect(lines(message).slice(-2)).toEqual(['OBX|1|NM|GLU^Glucose||99', 'OBX|2|NM|GLU^Glucose||99']);
  });

  it('moves a segment: remove it, then insert it', () => {
    const message = oru();
    const pid = message.listSegments('PID')[0]!;
    pid.remove();
    message.insertSegment(pid);
    expect(lines(message).at(-1)).toMatch(/^PID\|1\|/);
  });

  it('copies a segment of another message', () => {
    const target = Hl7Message.parse('MSH|^~\\&|A');
    target.insertSegment(oru().listSegments('PID')[0]!);
    expect(lines(target)[1]).toBe('PID|1||1001^^^HOSP^MR~SSN-1^^^USA^SS||DOE^JANE');
  });

  it('refuses to copy from a message with other delimiters', () => {
    const target = Hl7Message.parse('MSH|$~\\&|A');
    expect(() => target.insertSegment(oru().listSegments('PID')[0]!)).toThrow('The other message has other encoding characters');
  });

  it.each([
    ['two segments', 'NTE|1\rNTE|2', 'one segment'],
    ['a line feed', 'NTE|1\nNTE|2', 'one segment'],
    ['text that is no segment', 'nte|1', 'must start with the name of a segment'],
    ['nothing', '', 'must start with the name of a segment'],
    ['a second MSH', 'MSH|^~\\&|A', 'A message has one MSH'],
  ])('refuses %s', (_what, text, message) => {
    expect(() => oru().insertSegment(text)).toThrow(message);
  });

  it('refuses a place before MSH, one that is gone and one of another message', () => {
    const message = oru();
    const obx = message.listSegments('OBX')[0]!;
    obx.remove();
    expect(() => message.insertSegment('ZZZ', { before: message.listSegments('MSH')[0]! })).toThrow('No segment can stand before MSH');
    expect(() => message.insertSegment('ZZZ', { after: obx })).toThrow('The OBX segment is no longer in the message');
    expect(() => message.insertSegment('ZZZ', { after: oru().listSegments('OBX')[0]! })).toThrow('The OBX segment to insert after is one of another message');
  });

  it('refuses both before and after', () => {
    const message = oru();
    const obx = message.listSegments('OBX')[0]!;
    expect(() => message.insertSegment('ZZZ', { before: obx, after: obx })).toThrow('Give before or after, not both');
  });
});
