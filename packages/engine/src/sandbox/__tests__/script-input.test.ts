import { describe, it, expect } from 'vitest';
import { createHl7Proxy } from '../../pipeline/data-type-handler.js';
import { delimitedOptionsSchema } from '@galvanigraph/core-models';
import { Hl7Message } from '@galvanigraph/core-util';
import { createSandboxContext } from '../sandbox-context.js';
import { MessageText } from '../script-input.js';
import { VmSandboxExecutor } from '../sandbox-executor.js';

const ADT = 'MSH|^~\\&|A|B|C|D|20260101||ADT^A01|1|P|2.5\rPID|1||111';

async function run(code: string, msg: unknown, rawData: string, tmp?: unknown): Promise<unknown> {
  const result = await new VmSandboxExecutor().execute({ code }, createSandboxContext(msg, rawData, tmp), { timeout: 10_000 });
  if (!result.ok) throw new Error(result.error.message);
  return result.value.returnValue;
}

describe('a message given to a script as text', () => {
  it('is read with the settings of its data type', async () => {
    const delimited = delimitedOptionsSchema.parse({ columnNames: ['mrn'] });
    expect(await run('return msg[0].mrn;', new MessageText('1\n', 'DELIMITED', { delimited }), '1\n')).toBe('1');
  });

  it('is the text when it cannot be read as its data type', async () => {
    expect(await run('return typeof msg + msg;', new MessageText('{"a":', 'JSON'), '{"a":')).toBe('string{"a":');
  });

  it('has its text in rawData, or the text that was received when that is another', async () => {
    const message = new MessageText(ADT, 'HL7V2');
    expect(await run('return rawData;', message, ADT)).toBe(ADT);
    expect(await run('return rawData;', message, 'as received')).toBe('as received');
  });

  it('is one message under msg and tmp when it is parsed, and two copies when it is data', async () => {
    expect(await run("tmp.set('PID.3', '222'); return msg.get('PID.3');", new MessageText(ADT, 'HL7V2'), ADT)).toBe('222');
    expect(await run('tmp.a = 2; return msg.a;', new MessageText('{"a":1}', 'JSON'), '{"a":1}')).toBe(1);
  });

  it('is refused when it is already parsed, which no other process could be given', async () => {
    await expect(run('return 1;', createHl7Proxy(Hl7Message.parse(ADT)), ADT)).rejects.toThrow('MessageText');
  });
});
