// A header without the escape character, `MSH|^~&|`, which Mirth reads and writes as `^~\&` (#856).

import { describe, expect, it } from 'vitest';
import { createAck } from '../hl7-ack.js';
import { Hl7Message } from '../hl7-message.js';

const RAW = 'MSH|^~&|LAB|FAC|||20260101||ADT^A01|42|P|2.3\rPID|1||123^^^HOSP&1.2.3&ISO|A&T&B';

describe('a message whose header lacks the escape character', () => {
  it('has its subcomponents, and no escape between two ampersands', () => {
    const msg = Hl7Message.parse(RAW);
    expect(msg.get('PID.3.4.1')).toBe('HOSP');
    expect(msg.get('PID.3.4.2')).toBe('1.2.3');
    expect(msg.getText('PID.4.1')).toBe('A');
    expect(msg.getRaw('PID.4')).toBe('A&T&B');
  });

  it('is written with the header its values are escaped by', () => {
    const msg = Hl7Message.parse(RAW);
    expect(msg.get('MSH.2')).toBe('^~\\&');
    msg.setText('PID.5.1', 'A&B|C');
    expect(msg.toString()).toBe(`${RAW.replace('^~&', '^~\\&')}|A\\T\\B\\F\\C`);
    expect(Hl7Message.parse(msg.toString()).getText('PID.5.1')).toBe('A&B|C');
  });

  it('is answered with a header that fits the text of the answer', () => {
    const ack = createAck(Hl7Message.parse(RAW), { ackCode: 'AE', textMessage: 'no A&E' });
    expect(ack).toMatch(/^MSH\|\^~\\&\|\|\|LAB\|FAC\|/);
    expect(ack).toContain('MSA|AE|42|no A\\T\\E');
  });
});
