import { describe, it, expect } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { hl7BatchMessages, splitHl7Batch } from '../hl7-batch.js';
import { Hl7Message } from '../hl7-message.js';

const MSG1 = 'MSH|^~\\&|LAB|A|HUB|V|20261110||ORU^R01|1|P|2.5\rPID|||MRN1';
const MSG2 = 'MSH|^~\\&|LAB|A|HUB|V|20261110||ORU^R01|2|P|2.5\rPID|||MRN2\rOBX|1|NM|GLU||90';

describe('splitHl7Batch', () => {
  it('gives one message per MSH with the segments that follow it', () => {
    expect(splitHl7Batch(`${MSG1}\r${MSG2}`)).toEqual([MSG1, MSG2]);
  });

  it('drops the file and batch envelope and blank lines, whatever the line endings', () => {
    const batch = ['FHS|^~\\&|LAB', 'BHS|^~\\&|LAB', ...MSG1.split('\r'), '', ...MSG2.split('\r'), 'BTS|2', 'FTS|1'].join('\r\n');
    expect(splitHl7Batch(batch)).toEqual([MSG1, MSG2]);
  });

  it('refuses a segment before the first MSH rather than losing it', () => {
    // The text before it may be anything, so none of it is quoted: the error is logged.
    expect(() => splitHl7Batch(`PID|||ORPHAN\r${MSG1}`)).toThrow(/^HL7 batch has a segment before its first MSH$/);
  });

  it('keeps a line feed inside free text in its field, as the parser does (#187)', () => {
    const raw = 'MSH|^~\\&|SND|SF|RCV|RF|20260101120000||ORU^R01|CTL1|P|2.5\rOBX|1|TX|NOTE||line one\nline two||||||F\r';
    const [message] = splitHl7Batch(raw);
    expect(message).toBe(raw.replace(/\r$/, ''));
    expect(Hl7Message.parse(message!).get('OBX.11')).toBe('F');
  });

  it('splits a batch whose every line ends in a bare line feed, envelope included', () => {
    const lines = ['FHS|^~\\&|LAB', 'BHS|^~\\&|LAB', ...MSG1.split('\r'), ...MSG2.split('\r'), 'BTS|2', 'FTS|1'];
    expect(splitHl7Batch(`${lines.join('\n')}\n`)).toEqual([MSG1, MSG2]);
  });

  it('keeps a free-text line feed when the batch uses bare line feeds', () => {
    const note = 'MSH|^~\\&|LAB|A|VNS|V|20261110||ORU^R01|3|P|2.5\nOBX|1|TX|NOTE||line one\nline two||||||F';
    const batch = ['BHS|^~\\&|LAB', note, 'BTS|1'].join('\n');
    const [message] = splitHl7Batch(batch);
    expect(Hl7Message.parse(message!).getRaw('OBX.5')).toBe('line one\nline two');
    expect(Hl7Message.parse(message!).get('OBX.11')).toBe('F');
  });

  it('uses the field separator the batch header declares', () => {
    const msg = 'MSH#^~\\&#LAB#A#VNS#V#20261110##ORU^R01#4#P#2.5\rOBX#1#TX#NOTE##a\nb######F';
    const [message] = splitHl7Batch(`BHS#^~\\&#LAB\n${msg}\nBTS#1`);
    expect(Hl7Message.parse(message!).get('OBX.11')).toBe('F');
  });

  it('keeps a line whose name only starts as a header or an envelope does in its message (#344)', () => {
    const lines = ['MSH|^~\\&|A', 'PID|1', 'MSHX|1', 'MSH', 'FTSX|2', 'PV1|1'];

    expect(splitHl7Batch([...lines, 'BTS', 'FTS|1'].join('\r'))).toEqual([lines.join('\r')]);
  });

  it('takes a header with a separator of its own for the start of a message', () => {
    const [first, second] = ['MSH|^~\\&|A\rPID|1', 'MSH#^~\\&#B\rPID#2'];

    expect(splitHl7Batch(`${first}\r${second}`)).toEqual([first, second]);
  });

  it('gives nothing for an empty batch', () => {
    expect(splitHl7Batch('\r\n')).toEqual([]);
  });
});

describe('hl7BatchMessages', () => {
  it('can be gone through more than once', () => {
    const messages = hl7BatchMessages(`${MSG1}\r${MSG2}`);

    expect([...messages]).toEqual([MSG1, MSG2]);
    expect([...messages]).toEqual([MSG1, MSG2]);
  });

  it('does not hold the messages of a large batch (#192)', () => {
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;
    const held = (): number => { collect(); return process.memoryUsage().heapUsed; };
    const count = 40_000;
    const batch = Buffer.from(`${MSG1}\r`.repeat(count)).toString('latin1');
    const before = held();

    let seen = 0;
    let grown = 0;
    for (const message of hl7BatchMessages(batch)) {
      seen += message === MSG1 ? 1 : 0;
      if (seen === count - 1) grown = held() - before;
    }

    expect(seen).toBe(count);
    expect(grown).toBeLessThan(batch.length / 4);
  });
});
