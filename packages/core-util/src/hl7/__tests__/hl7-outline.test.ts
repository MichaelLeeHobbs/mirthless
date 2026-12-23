import { describe, expect, it } from 'vitest';
import { Hl7Message } from '../hl7-message.js';
import { outlineHl7, outlineRows, type Hl7OutlineMessage, type Hl7Row } from '../hl7-outline.js';

const ADT = [
  'MSH|^~\\&|LAB|NORTH|EHR|HOSP|20260228140000||ADT^A01^ADT_A01|MSG1|P|2.5',
  'PID|1||4711^^^NORTH&1.2.3&ISO^MR~99^^^SSA^SS||DOE^JANE^Q~ROE^JANE||19900101|F|||1 MAIN ST&MAIN^^SPRINGFIELD||',
  'OBX|1|CE|GLU^Glucose||A\\T\\B^x\\.br\\y',
  'NTE|1||first',
  'OBX|2|NM|NA||140|mmol/L',
  'ZPI|a^b|c',
];

function only(text: string): Hl7OutlineMessage {
  const outline = outlineHl7(text);
  expect(outline.messages).toHaveLength(1);
  return outline.messages[0]!;
}

function allRows(message: Hl7OutlineMessage): Hl7Row[] {
  return message.segments.flatMap((segment) => outlineRows(segment, message.encoding!));
}

function expectPathsToRead(text: string): void {
  const read = Hl7Message.parse(text);
  const rows = allRows(only(text));
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    const value = row.whole ? read.getRaw(row.path!) : read.get(row.path!);
    expect([row.path, value ?? '']).toEqual([row.path, row.value]);
  }
}

describe('MSG-SRCH-09: the path shown for a value is the one a script reads it by', () => {
  it.each([
    ['CR', ADT.join('\r')],
    ['LF', ADT.join('\n')],
    ['CRLF', ADT.join('\r\n')],
    ['CR and one at the end', `${ADT.join('\r')}\r`],
    ['a byte order mark and a blank line before the header', `\uFEFF\r\n${ADT.join('\r')}`],
    ['delimiters of its own', 'MSH#:*!@#LAB#NORTH\rPID#1##4711:::NORTH@1.2.3*99##DOE:JANE'],
    ['a fifth encoding character', 'MSH|^~\\&#|LAB\rPID|1||4711^^^NORTH'],
    ['no subcomponent separator', 'MSH|^~\\|LAB\rPID|1||4711^A&B'],
    ['no escape character', 'MSH|^~&|LAB\rPID|1||4711^A&B'],
    ['two headers', 'MSH|^~\\&|A\rPID|1\rMSH|^~\\&|B\rPID|2'],
  ])('with %s', (_name, text) => {
    expectPathsToRead(text);
  });

  it('counts a segment only when the message has more than one of it', () => {
    expect(only(ADT.join('\r')).segments.map((s) => s.path)).toEqual(['MSH', 'PID', 'OBX[1]', 'NTE', 'OBX[2]', 'ZPI']);
  });

  it('is as short as the value allows, and names every repetition of a repeated field', () => {
    const pid = only(ADT.join('\r')).segments[1]!;
    const paths = outlineRows(pid, only(ADT.join('\r')).encoding!).map((r) => r.path);
    expect(paths.slice(0, 13)).toEqual([
      'PID.1', 'PID.2', 'PID.3', 'PID.3[1]', 'PID.3[1].1', 'PID.3[1].2', 'PID.3[1].3', 'PID.3[1].4', 'PID.3[1].4.1', 'PID.3[1].4.2', 'PID.3[1].4.3', 'PID.3[1].5', 'PID.3[2]',
    ]);
    expect(paths).toContain('PID.11.1.2');
    expect(paths.at(-1)).toBe('PID.13');
  });
});

describe('a message that is not as it should be', () => {
  it('gives no path to a line no script path can name, and keeps its text', () => {
    const message = only('MSH|^~\\&|A\rnot a segment\rpid|1');
    expect(message.segments.map((s) => [s.path, s.text])).toEqual([['MSH', 'MSH|^~\\&|A'], [null, 'not a segment'], [null, 'pid|1']]);
    expect(outlineRows(message.segments[2]!, message.encoding!)).toEqual([expect.objectContaining({ path: null, value: '1' })]);
  });

  it('says why its fields cannot be told apart, and keeps its text', () => {
    const message = only('MSH|^^\rPID|1');
    expect(message.encoding).toBeNull();
    expect(message.problem).toContain('MSH-2');
    expect(message.segments).toEqual([]);
    expect(message.text).toBe('MSH|^^\rPID|1');
  });

  it('is read when its header ends after the delimiters', () => {
    expect(only('MSH|^~\\&').segments).toHaveLength(1);
  });

  it('is a problem, not an error, when a batch has a segment before its first message', () => {
    const outline = outlineHl7('BHS|^~\\&\rPID|1\rMSH|^~\\&|A');
    expect(outline.messages).toEqual([expect.objectContaining({ encoding: null, problem: expect.stringContaining('before its first MSH') as string })]);
  });
});

it('takes a line that only starts as a header for no header (#344)', () => {
  const [message] = outlineHl7('MSH|^~\\&|LAB\rMSHX|1\rMSH#^~\\&#LAB').messages;

  expect(message?.segments.map(({ name, path }) => [name, path])).toEqual([['MSH', 'MSH'], ['MSHX', null], ['MSH#^~\\&#LAB', null]]);
});

it('gives no value of a header line that has no separator, as a script reads none', () => {
  const text = 'MSH|^~\\&|LAB\rMSH';
  const [message] = outlineHl7(text).messages;

  expect(outlineRows(message!.segments[1]!, message!.encoding!)).toEqual([]);
  expect(Hl7Message.parse(text).getRaw('MSH[2].1')).toBeUndefined();
});

describe('a batch', () => {
  const batch = ['FHS|^~\\&|LAB', 'BHS|^~\\&|LAB', 'MSH|^~\\&|A', 'PID|1', 'MSH|^~\\&|B', 'PID|2', 'BTS|2', 'FTS|1'];

  it.each(['\r', '\n', '\r\n'])('is its messages, each with paths of its own, and its envelope (%j)', (end) => {
    const outline = outlineHl7(batch.join(end));
    expect(outline.envelope).toEqual(['FHS|^~\\&|LAB', 'BHS|^~\\&|LAB', 'BTS|2', 'FTS|1']);
    expect(outline.messages.map((m) => m.segments.map((s) => s.path))).toEqual([['MSH', 'PID'], ['MSH', 'PID']]);
    expect(allRows(outline.messages[1]!).find((r) => r.path === 'PID.1')?.value).toBe('2');
  });

  it('shows its other messages when the header of one is broken', () => {
    const outline = outlineHl7('BHS|^~\\&\rMSH|^^\rPID|1\rMSH|^~\\&|B\rBTS|2');
    expect(outline.messages.map((m) => m.problem !== null)).toEqual([true, false]);
  });

  it('may hold no message', () => {
    expect(outlineHl7('BHS|^~\\&\rBTS|0').messages).toEqual([]);
  });
});

describe('a very large message', () => {
  it('is outlined within a second when one value holds 5 MB', () => {
    const started = performance.now();
    const message = only(`MSH|^~\\&|A\rOBX|1|ED|PDF||^AP^PDF^Base64^${'QUJD'.repeat(1_310_720)}`);
    const rows = outlineRows(message.segments[1]!, message.encoding!);
    expect(rows.at(-1)?.value).toHaveLength(5_242_880);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
