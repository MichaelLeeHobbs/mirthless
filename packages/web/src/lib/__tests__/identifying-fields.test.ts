import { describe, expect, it } from 'vitest';
import { identifyingFields, isReadable } from '../identifying-fields.js';

const message = (...segments: string[]): string => ['MSH|^~\\&|A|B|C|D|20260101||ADT^A01|1|T|2.5', ...segments].join('\r');

describe('the fields that can name a person', () => {
  it('are those of the patient, a relative, a guarantor and an insured that have a value', () => {
    const found = identifyingFields(message('PID|1||77^^^X||DOE^JANE||19700101|F', 'NK1|1|DOE^JOHN|SPO', 'GT1|1||DOE^JANE', 'IN1|1|PLAN||||||||||||||DOE^JANE'));
    expect(found.map(({ path, value }) => [path, value])).toEqual([
      ['PID.3', '77^^^X'], ['PID.5', 'DOE^JANE'], ['PID.7', '19700101'], ['NK1.2', 'DOE^JOHN'], ['GT1.3', 'DOE^JANE'], ['IN1.16', 'DOE^JANE'],
    ]);
    expect(found[1]?.name).toBe('Patient Name');
  });

  it('are looked for only where every message can be read', () => {
    expect(isReadable(message('PID|1'))).toBe(true);
    expect(isReadable(`BHS|^~\\&\rMSH|^^\rPID|1\r${message('PID|1')}`)).toBe(false);
  });

  it('leave out one that is empty or deleted, and one that names nobody', () => {
    expect(identifyingFields(message('PID|1||||""||||', 'PV1|1|I|WARD'))).toEqual([]);
  });

  it('are read with the escapes of the message', () => {
    expect(identifyingFields(message('PID|||||O\\T\\M'))[0]?.value).toBe('O&M');
  });

  it('are found in every message of a batch', () => {
    const two = `${message('PID|||||ONE')}\r${message('PID|||||TWO')}`;
    expect(identifyingFields(two).map((f) => f.value)).toEqual(['ONE', 'TWO']);
  });

  it.each(['', '{"PID":"5"}', 'PID|||||DOE'])('are none in %j, which is no HL7 message and is not said to be read', (text) => {
    expect(identifyingFields(text)).toEqual([]);
    expect(isReadable(text)).toBe(false);
  });
});
