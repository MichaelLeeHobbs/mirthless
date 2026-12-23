import { describe, expect, it } from 'vitest';
import { compareHl7 } from '../hl7-compare.js';

const MSH = 'MSH|^~\\&|LAB|NORTH|EHR|HOSP|20260228140000||ORU^R01|MSG1|P|2.5';
const message = (...segments: readonly string[]): string => [MSH, ...segments].join('\r');

/** Path, value before and value after. */
const changes = (before: string, after: string): unknown => compareHl7(before, after)?.map((c) => [c.path, c.before, c.after]) ?? null;

describe('MSG-SRCH-12: two HL7 messages compared by path', () => {
  it('gives each changed value a line of its own, with its path and name', () => {
    const before = message('PID|1||4711^^^NORTH||DOE^JANE||19900101|F');
    const after = message('PID|1||4711^^^HOSP||DOE^JANE^Q||19900101');
    expect(compareHl7(before, after)).toEqual([
      { path: 'PID.3.4', was: null, name: 'Assigning Authority', before: 'NORTH', after: 'HOSP' },
      { path: 'PID.5.3', was: null, name: 'Second and Further Given Names or Initials Thereof', before: '', after: 'Q' },
      { path: 'PID.8', was: null, name: 'Administrative Sex', before: 'F', after: '' },
    ]);
  });

  it('takes the only value of a field for its first component, as a script does', () => {
    expect(changes(message('PID|1||||DOE'), message('PID|1||||DOE^JANE'))).toEqual([['PID.5.2', '', 'JANE']]);
    expect(changes(message('PID|1||||DOE^JANE'), message('PID|1||||ROE'))).toEqual([['PID.5.1', 'DOE', 'ROE'], ['PID.5.2', 'JANE', '']]);
    expect(changes(message('PID|1||1~2'), message('PID|1||1'))).toEqual([['PID.3[2]', '2', '']]);
    expect(changes(message('PID|1||1&A'), message('PID|1||1&B'))).toEqual([['PID.3.1.2', 'A', 'B']]);
  });

  it('puts the parts of a field in their order, past ten too', () => {
    const before = message(`PID|1||${Array.from({ length: 12 }, (_, i) => `a${String(i)}`).join('~')}`);
    const after = message(`PID|1||${Array.from({ length: 12 }, (_, i) => `b${String(i)}`).join('~')}`);
    expect(compareHl7(before, after)?.map((c) => c.path)).toEqual(Array.from({ length: 12 }, (_, i) => `PID.3[${String(i + 1)}]`));
  });

  it('gives an added and a removed segment one line, and no line to those after it', () => {
    const [na, k, cl] = ['OBX|1|NM|NA||140|mmol/L', 'OBX|2|NM|K||4.1|mmol/L', 'OBX|3|NM|CL||101|mmol/L'];
    expect(changes(message(na!, cl!), message(na!, k!, cl!))).toEqual([['OBX[2]', null, k]]);
    expect(changes(message(na!, k!, cl!), message(na!, cl!))).toEqual([['OBX[2]', k, null]]);
    expect(changes(message(na!), message(na!, 'ZDS|1.2.3'))).toEqual([['ZDS', null, 'ZDS|1.2.3']]);
  });

  it('finds the removed one of segments that were numbered again, and says what number each had', () => {
    const before = message('OBX|1|TX|N||first||||F', 'OBX|2|TX|N||second||||F', 'OBX|3|TX|N||third||||F');
    const after = message('OBX|1|TX|N||first||||F', 'OBX|2|TX|N||third||||F');
    expect(compareHl7(before, after)?.map((c) => [c.path, c.was, c.before, c.after])).toEqual([
      ['OBX[2]', null, 'OBX|2|TX|N||second||||F', null],
      ['OBX[2].1', 'OBX[3]', '3', '2'],
    ]);
  });

  it('pairs two of one kind however different, and never two of different kinds', () => {
    expect(changes(message('ZZZ|a'), message('ZZZ|b'))).toEqual([['ZZZ.1', 'a', 'b']]);
    expect(changes(message('AL1|1|DA'), message('DG1|1|DA'))).toEqual([['AL1', 'AL1|1|DA', null], ['DG1', null, 'DG1|1|DA']]);
  });

  it('compares what is meant when the separators differ', () => {
    const other = 'MSH$*!?%$LAB$NORTH$EHR$HOSP$20260228140000$$ORU*R01$MSG1$P$2.5\rNTE$1$$a & b*c';
    expect(changes(message('NTE|1||a \\T\\ b^c'), other)).toEqual([['MSH.1', '|', '$'], ['MSH.2', '^~\\&', '*!?%']]);
  });

  it('says what other separators change in a segment whose text is the same', () => {
    const other = `${MSH.replace('^~\\&', '*~\\&')}\rPID|1||4711||DOE^JANE`;
    expect(changes(message('PID|1||4711||DOE^JANE'), other)).toEqual([
      ['MSH.2', '^~\\&', '*~\\&'], ['MSH.9.1', 'ORU', 'ORU^R01'], ['MSH.9.2', 'R01', ''], ['PID.5.1', 'DOE', 'DOE^JANE'], ['PID.5.2', 'JANE', ''],
    ]);
  });

  it('reads hex escapes by the charset of their own message when the separators differ', () => {
    const utf8 = `${MSH}||||||UNICODE UTF-8\rPID|1||||Jos\\XC3A9\\`;
    const other = (name: string): string => `MSH$*!?%$LAB$NORTH$EHR$HOSP$20260228140000$$ORU*R01$MSG1$P$2.5$$$$$$UNICODE UTF-8\rPID$1$$$$${name}`;
    const names = (after: string): unknown => compareHl7(utf8, after)?.filter((c) => c.path?.startsWith('PID')).map((c) => [c.path, c.after]);
    expect(names(other('José'))).toEqual([]);
    expect(names(other('JosÃ©'))).toEqual([['PID.5', 'JosÃ©']]);
  });

  it('shows an escape sequence that was written another way, though it reads the same', () => {
    expect(changes(message('NTE|1||a\\X26\\b'), message('NTE|1||a\\T\\b'))).toEqual([['NTE.3', 'a\\X26\\b', 'a\\T\\b']]);
  });

  it('finds nothing in line ends, empty fields at the end and a segment without fields', () => {
    expect(changes(message('PID|1||4711', 'ZZZ'), `${[MSH, 'PID|1||4711^^||', 'ZZZ|'].join('\r\n')}\r\n`)).toEqual([]);
  });

  it('keeps an explicit null apart from an empty value', () => {
    expect(changes(message('PID|1||||""'), message('PID|1||||'))).toEqual([['PID.5', '""', '']]);
  });

  it('gives a line that is no segment a line of its own', () => {
    expect(compareHl7(message('NTE|1||x', 'lost line'), message('NTE|1||x', 'other line'))).toEqual([
      { path: null, was: null, name: '', before: 'lost line', after: null },
      { path: null, was: null, name: '', before: null, after: 'other line' },
    ]);
  });

  it('refuses what is not two messages with fields', () => {
    const batch = `FHS|^~\\&|LAB\r${MSH}\rFTS|1`;
    for (const other of ['{"a":1}', '', batch, `${MSH}\r${MSH}`.replace('MSH', 'BHS|^~\\&\rMSH'), 'MSH|']) {
      expect(changes(message(), other), other).toBeNull();
      expect(changes(other, message()), other).toBeNull();
    }
  });

  it('compares a long result of which the first and the last segment changed', () => {
    const results = Array.from({ length: 5_000 }, (_, i) => `OBX|${String(i + 1)}|NM|C${String(i)}||${String(i)}|mg`);
    const after = [...results.slice(0, 2_000), ...results.slice(2_001, -1), 'OBX|5000|NM|C4999||new|mg'];
    expect(changes(message(...results), message(...after).replace('NORTH', 'SOUTH'))).toEqual([
      ['MSH.4', 'NORTH', 'SOUTH'], ['OBX[2001]', 'OBX|2001|NM|C2000||2000|mg', null], ['OBX[4999].5', '4999', 'new'],
    ]);
  });

  it('shows a segment that was moved past others as added in one place and removed in the other', () => {
    const [a, b, c] = ['NTE|1||a', 'NTE|2||b', 'NTE|3||c'];
    expect(changes(message(a!, b!, c!), message(c!, a!, b!))).toEqual([['NTE[1]', null, c], ['NTE[3]', c, null]]);
  });

  it('compares 1,000 changed segments in under two seconds, and refuses more', () => {
    const results = (count: number, unit: string): string => message(...Array.from({ length: count }, (_, i) => `OBX|${String(i + 1)}|NM|C${String(i)}^Code||${String(i)}|${unit}|||||F`));
    const start = performance.now();
    expect(compareHl7(results(1_000, 'a'), results(1_000, 'b'))).toHaveLength(1_000);
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(compareHl7(results(1_001, 'a'), results(1_001, 'b'))).toBeNull();
    expect(compareHl7(results(5_000, 'a'), `${results(5_000, 'a')}\rNTE|1||x`)).toHaveLength(1);
  });
});
