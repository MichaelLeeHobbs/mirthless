import { describe, expect, it } from 'vitest';
import { outlineHl7 } from '@galvanigraph/core-util';
import { HL7_COMPONENTS, HL7_FIELDS } from '../hl7-names.js';
import { findersFor, isHl7, namedRows, readingOf, readText, visibleRows, type NamedRow } from '../hl7-view.js';

const ORU = [
  'MSH|^~\\&|LAB|NORTH|EHR|HOSP|20260228140000||ORU^R01|MSG1|P|2.5',
  'PID|1||4711^^^NORTH&1.2.3&ISO^MR~99^^^SSA^SS||DOE^JANE^Q||19900101||||1 MAIN ST&MAIN^^SPRINGFIELD',
  'OBX|1|CE|GLU^Glucose||HI\\T\\LO^Text|||||||||20260228',
  'OBX|2|NM|NA^Sodium||140|mmol/L',
  'ZPI|a^b|c',
].join('\r');

const message = outlineHl7(ORU).messages[0]!;
const reading = readingOf(message, false)!;
const rowsOf = (segment: number): NamedRow[] => namedRows(message.segments[segment]!, reading.encoding);
const nameAt = (segment: number, path: string): string | undefined => rowsOf(segment).find((r) => r.path === path)?.name;

function found(query: string, showEmpty = false): readonly (string | null)[] {
  for (const finder of findersFor(query)) {
    const paths = message.segments.flatMap((_s, i) => visibleRows(rowsOf(i), reading, finder.row, showEmpty).map((r) => r.path));
    if (paths.length > 0) return paths;
  }
  return [];
}

describe('MSG-SRCH-09: the name of a field', () => {
  it.each([
    [1, 'PID.5', 'Patient Name'],
    [1, 'PID.5.2', 'Given Name'],
    [1, 'PID.3[2]', 'Patient Identifier List 2'],
    [1, 'PID.3[1].4', 'Assigning Authority'],
    [1, 'PID.3[1].4.2', 'Universal ID'],
    [1, 'PID.11.1.1', 'Street or Mailing Address'],
    [2, 'OBX[1].5.2', 'Text'],
    [4, 'ZPI.1.2', ''],
  ])('%i %s is %s', (segment, path, name) => {
    expect(nameAt(segment, path)).toBe(name);
  });

  it('is known for each field of the segments an interface sees most', () => {
    for (const segment of ['MSH', 'MSA', 'EVN', 'PID', 'PV1', 'ORC', 'OBR', 'OBX', 'NTE', 'DG1', 'AL1', 'IN1', 'SCH', 'TXA', 'SPM']) {
      expect([segment, HL7_FIELDS[segment]?.length ?? 0, HL7_FIELDS[segment]?.includes('')]).toEqual([segment, expect.any(Number), false]);
      expect(HL7_FIELDS[segment]?.length).toBeGreaterThan(4);
    }
  });

  it('names a data type only when that type has component names', () => {
    const types = [...Object.values(HL7_FIELDS), ...Object.values(HL7_COMPONENTS)].flat().flatMap((n) => n.split('|').slice(1));
    expect(types.filter((t) => HL7_COMPONENTS[t] === undefined)).toEqual([]);
  });
});

describe('finding a field', () => {
  it.each([
    ['PID.5', ['PID.5', 'PID.5.1', 'PID.5.2', 'PID.5.3']],
    ['pid-5-1', ['PID.5', 'PID.5.1']],
    ['PID.3[2].1', ['PID.3', 'PID.3[2]', 'PID.3[2].1']],
    ['PID.3.4.1', ['PID.3', 'PID.3[1]', 'PID.3[1].4', 'PID.3[1].4.1', 'PID.3[2]', 'PID.3[2].4']],
    ['OBX[2].5', ['OBX[2].5']],
    ['OBX[1].5', ['OBX[1].5', 'OBX[1].5.1', 'OBX[1].5.2']],
    ['OBX[2]', ['OBX[2].1', 'OBX[2].2', 'OBX[2].3', 'OBX[2].3.1', 'OBX[2].3.2', 'OBX[2].5', 'OBX[2].6']],
    ['PID.3[1]', ['PID.3', 'PID.3[1]', 'PID.3[1].1', 'PID.3[1].4', 'PID.3[1].4.1', 'PID.3[1].4.2', 'PID.3[1].4.3', 'PID.3[1].5']],
    ['PID.5[1].1', ['PID.5', 'PID.5.1']],
    ['OBX.5', ['OBX[1].5', 'OBX[1].5.1', 'OBX[1].5.2', 'OBX[2].5']],
    ['MSH.10.1', ['MSH.10']],
    ['PID[1].7.', ['PID.7']],
    ['ZPI', ['ZPI.1', 'ZPI.1.1', 'ZPI.1.2', 'ZPI.2']],
    ['PID.99', []],
  ])('by the path %s', (query, paths) => {
    expect(found(query)).toEqual(paths);
  });

  it('by name, whatever its case', () => {
    expect(found('family NAME')).toEqual(['PID.5', 'PID.5.1']);
  });

  it('by value, as a person reads it', () => {
    expect(found('hi&lo')).toEqual(['OBX[1].5', 'OBX[1].5.1']);
  });

  it.each([
    ['HI\\T\\LO', ['OBX[1].5', 'OBX[1].5.1']],
    ['doe^jane', ['PID.5', 'PID.5.1', 'PID.5.2', 'PID.5.3']],
    ['north&1.2', ['PID.3', 'PID.3[1]', 'PID.3[1].4', 'PID.3[1].4.1', 'PID.3[1].4.2', 'PID.3[1].4.3']],
    ['99^^^SSA', ['PID.3', 'PID.3[2]', 'PID.3[2].1', 'PID.3[2].4', 'PID.3[2].5']],
  ])('by value as it is sent, also over the end of a component: %s', (query, paths) => {
    expect(found(query)).toEqual(paths);
  });

  it('by the first of several segments, and not by the others', () => {
    const three = outlineHl7('MSH|^~\\&|A\rOBX|1\rOBX|2\rOBX|3').messages[0]!;
    const { row } = findersFor('OBX[1]')[0]!;
    expect(three.segments.flatMap((s) => visibleRows(namedRows(s, three.encoding!), readingOf(three, false)!, row, false).map((r) => r.path))).toEqual(['OBX[1].1']);
  });

  it('shows an empty field that was asked for, which says that the sender left it out', () => {
    expect(found('PID.8')).toEqual(['PID.8']);
    expect(found('administrative sex')).toEqual(['PID.8']);
  });

  it('takes three letters that name no segment here as text', () => {
    expect(found('sex')).toEqual(['PID.8']);
  });

  it('is not asked for by spaces', () => {
    expect(findersFor('  ')).toEqual([]);
  });
});

describe('empty fields', () => {
  it('are left out unless they are asked for', () => {
    const paths = visibleRows(rowsOf(1), reading, undefined, false).map((r) => r.path);
    expect(paths).not.toContain('PID.2');
    expect(paths).not.toContain('PID.3[1].2');
    expect(visibleRows(rowsOf(1), reading, undefined, true)).toHaveLength(rowsOf(1).length);
  });

  it('include one that holds separators only', () => {
    const blank = outlineHl7('MSH|^~\\&|A\rPID|1||^^^&~^').messages[0]!;
    expect(visibleRows(namedRows(blank.segments[1]!, blank.encoding!), readingOf(blank, false)!, undefined, false).map((r) => r.path)).toEqual(['PID.1']);
  });
});

describe('a value', () => {
  it('reads hex escapes in the charset of the message, or as code points when the channel says so', () => {
    const utf8 = outlineHl7(`MSH|^~\\&|A${'|'.repeat(15)}UNICODE UTF-8`).messages[0]!;
    expect(readText('\\XC3A9\\', readingOf(utf8, false)!)).toBe('é');
    expect(readText('\\X2019\\', readingOf(message, true)!)).toBe('’');
  });

  it('cannot be read in a message without delimiters', () => {
    expect(readingOf(outlineHl7('MSH|^^').messages[0]!, false)).toBeNull();
  });
});

it.each([
  ['MSH|^~\\&|A', true], ['\uFEFF\r\nMSH#:*!@', true], ['FHS|^~\\&', true], ['BHS|^~\\&', true],
  ['MSHA', false], ['MSH', false], ['{"MSH":"|"}', false], ['', false],
])('takes %j for HL7: %s', (content, expected) => {
  expect(isHl7(content)).toBe(expected);
});
