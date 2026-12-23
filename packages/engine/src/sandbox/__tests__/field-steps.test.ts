// What a Mapper step puts in a map, as Mirth's MapperStep and its validate() do (#800).

import { describe, expect, it } from 'vitest';
import { compileScript, compileTransformerStepsToScript, type TransformerStepInput } from '../script-compiler.js';
import { DEFAULT_EXECUTION_OPTIONS, VmSandboxExecutor, type ExecutionResult } from '../sandbox-executor.js';
import { createSandboxContext } from '../sandbox-context.js';
import { parseForSandbox } from '../../pipeline/data-type-handler.js';

const HL7 = 'MSH|^~\\&|LAB|SITE|||20261223||ORU^R01|7|P|2.5\rPID|1||123-45^^^MRN~99^^^SSN||DOE^JOHN||19800102\rOBX|1|NM|WBC||\rOBX|2|NM|HGB||13.5';

type Mapper = Partial<Omit<TransformerStepInput, 'type'>>;

function mapper(step: Mapper): TransformerStepInput {
  return { enabled: true, type: 'MAPPER', script: null, targetField: 'x', ...step };
}

async function run(steps: readonly TransformerStepInput[], message: string, dataType = 'HL7V2'): Promise<ExecutionResult['mapUpdates']> {
  const generated = compileTransformerStepsToScript(steps, dataType);
  if (!generated.ok) throw generated.error;
  const compiled = await compileScript(generated.value ?? '');
  if (!compiled.ok) throw compiled.error;
  const msg = parseForSandbox(message, dataType);
  const result = await new VmSandboxExecutor().execute(compiled.value, createSandboxContext(msg, message, msg), DEFAULT_EXECUTION_OPTIONS);
  if (!result.ok) throw result.error;
  return result.value.mapUpdates;
}

async function mapped(step: Mapper, message = HL7, dataType = 'HL7V2'): Promise<unknown> {
  return (await run([mapper(step)], message, dataType)).channelMap['x'];
}

function refusal(step: Mapper, dataType = 'HL7V2'): string {
  const result = compileTransformerStepsToScript([mapper(step)], dataType);
  if (result.ok) throw new Error('the step was not refused');
  return result.error.message;
}

describe('a Mapper step', () => {
  it('puts a field of an HL7 message in the channel map', async () => {
    expect(await mapped({ sourceField: 'PID.5.1' })).toBe('DOE');
    expect(await mapped({ sourceField: 'PID.3[2].1' })).toBe('99');
    expect(await mapped({ sourceField: 'OBX[2].5.1' })).toBe('13.5');
  });

  it.each([
    ['CHANNEL', 'channelMap'], ['CONNECTOR', 'connectorMap'], ['GLOBAL_CHANNEL', 'globalChannelMap'],
    ['GLOBAL', 'globalMap'], ['RESPONSE', 'responseMap'],
  ] as const)('puts its value in the map it names: %s', async (targetMap, name) => {
    const maps = await run([mapper({ sourceField: 'PID.5.1', targetMap })], HL7);
    expect(maps[name]).toMatchObject({ x: 'DOE' });
    const others = Object.entries(maps).filter(([key]) => key !== name).map(([, map]) => map);
    for (const other of others) expect(other).not.toHaveProperty('x');
  });

  it.each([['a field that is empty', 'OBX[1].5.1'], ['a field that is not there', 'PID.30.1'], ['a segment that is not there', 'NK1.2.1'], ['no source field', '']])(
    'takes the default for %s', async (_what, sourceField) => {
      expect(await mapped({ sourceField, defaultValue: 'none' })).toBe('none');
    });

  it('puts empty text for an empty field without a default', async () => {
    expect(await mapped({ sourceField: 'NK1.2.1' })).toBe('');
  });

  it('makes every replacement, in order, also in the default', async () => {
    const replacements = [{ pattern: '-', replacement: '' }, { pattern: '^(\\d{3})', replacement: '$1/' }];
    expect(await mapped({ sourceField: 'PID.3.1', replacements })).toBe('123/45');
    expect(await mapped({ sourceField: 'NK1.2.1', defaultValue: '1-2-345', replacements })).toBe('123/45');
  });

  it('keeps text of its settings as text', async () => {
    const text = `'"\\ \${x}\n\u2028</script>`;
    const maps = await run([mapper({ sourceField: 'NK1.2.1', targetField: text, defaultValue: text })], HL7);
    expect(maps.channelMap[text]).toBe(text);
  });

  it('shares nothing with the steps beside it, which can use what it mapped', async () => {
    const script = "const value = $c('x'); $c('after', value + '!');";
    const maps = await run([mapper({ sourceField: 'PID.5.1' }), mapper({ sourceField: 'PID.5.2', targetField: 'y' }), { enabled: true, type: 'JAVASCRIPT', script }], HL7);
    expect(maps.channelMap).toMatchObject({ x: 'DOE', y: 'JOHN', after: 'DOE!' });
  });

  it('reads a dotted path of a JSON message and keeps the kind of its value', async () => {
    const json = JSON.stringify({ patient: { id: 7, active: false, names: ['Ann', 'Bo'], none: [] } });
    const read = (sourceField: string): Promise<unknown> => mapped({ sourceField, defaultValue: 'none' }, json, 'JSON');
    expect(await read('patient.id')).toBe(7);
    expect(await read('patient.active')).toBe(false);
    expect(await read('patient.names.1')).toBe('Bo');
    expect(await read('patient.names')).toEqual(['Ann', 'Bo']);
    expect(await read('patient.none')).toBe('none');
    expect(await read('patient.missing.deeper')).toBe('none');
  });

  it('leaves out the spaces around a field, which may leave nothing, but not in JSON or an XML attribute', async () => {
    const hl7 = 'MSH|^~\\&|LAB\rPID|1||  9 ||   ';
    expect(await mapped({ sourceField: 'PID.3', defaultValue: 'none' }, hl7)).toBe('9');
    expect(await mapped({ sourceField: 'PID.5', defaultValue: 'none' }, hl7)).toBe('none');
    expect(await mapped({ sourceField: 'a', defaultValue: 'none' }, '{"a":"  "}', 'JSON')).toBe('  ');
    expect(await mapped({ sourceField: 'a.@_b', defaultValue: 'none' }, '<a b=" 1 "/>', 'XML')).toBe(' 1 ');
    expect(await mapped({ sourceField: 'a.c' }, '<a><c> 1 </c></a>', 'XML')).toBe('1');
  });

  it('leaves a number alone that a replacement would change as text', async () => {
    expect(await mapped({ sourceField: 'n', replacements: [{ pattern: '7', replacement: '8' }] }, '{"n":7}', 'JSON')).toBe(7);
  });

  it('reads the text of an XML element, and the first of one that repeats', async () => {
    const xml = '<order><item code="a">One</item><item><id>2</id></item><note/></order>';
    const read = (sourceField: string): Promise<unknown> => mapped({ sourceField, defaultValue: 'none' }, xml, 'XML');
    expect(await read('order.item')).toBe('One');
    expect(await read('order.item.@_code')).toBe('a');
    expect(await read('order.item.1.id')).toBe('2');
    expect(await read('order.note')).toBe('none');
  });

  it('counts the places of an XML element from 0, also of one that is there once, and takes * for any root', async () => {
    const read = (sourceField: string, xml: string): Promise<unknown> => mapped({ sourceField, defaultValue: 'none' }, xml, 'XML');
    const xml = '<?xml version="1.0"?><order id="7"><item><length>5</length></item></order>';
    expect(await read('order.item.0.length', xml)).toBe('5');
    expect(await read('order.item.1.length', xml)).toBe('none');
    expect(await read('*.item.length', xml)).toBe('5');
    expect(await read('*.item.length', '<n:other><item><length>6</length></item></n:other>')).toBe('6');
    expect(await read('*.@_id', xml)).toBe('7');
    expect(await read('*.item.length.length', xml)).toBe('none');
  });

  it('goes on to the first XML element that has a value', async () => {
    const xml = '<o><r><v/></r><r><v> </v></r><r><v>3</v><v>4</v></r></o>';
    expect(await mapped({ sourceField: 'o.r.v', defaultValue: 'none' }, xml, 'XML')).toBe('3');
    expect(await mapped({ sourceField: 'o.r.0.v', defaultValue: 'none' }, xml, 'XML')).toBe('none');
  });

  it('fails the message for an XML element that has elements where its text belongs, but not for one with only attributes', async () => {
    const read = (xml: string): Promise<unknown> => mapped({ sourceField: 'o.name', defaultValue: 'none' }, xml, 'XML');
    await expect(read('<o><name><family>DOE</family></name></o>')).rejects.toThrow('the element at o.name has elements in it and no text of its own');
    expect(await read('<o><name use="L"/></o>')).toBe('none');
  });

  it('goes on to the first HL7 repetition or segment that has a value, unless the path numbers it', async () => {
    const hl7 = 'MSH|^~\\&|LAB\rPID|1||~ ^^^A~99^^^B\rOBX|1|TX|N||\rOBX|2|TX|N||H&P dictated\rOBX|3|TX|N||last';
    const read = (sourceField: string): Promise<unknown> => mapped({ sourceField, defaultValue: 'none' }, hl7);
    expect(await read('PID.3.1')).toBe('99');
    expect(await read('PID.3.4')).toBe('A');
    expect(await read('PID.3[2].1')).toBe('none');
    expect(await read('OBX.5.1')).toBe('H&P dictated');
    expect(await read('OBX.5.1.1')).toBe('H');
    expect(await read('OBX[1].5.1')).toBe('none');
    expect(await read('OBX[9].5.1')).toBe('none');
    expect(await read('MSH.2')).toBe('^~\\&');
  });

  it('reads a column of a Delimited row', async () => {
    expect(await mapped({ sourceField: '1.column2' }, 'a,b\nc,d', 'DELIMITED')).toBe('d');
  });

  it('fails the message when an earlier step made text of it, whose fields would all read as empty', async () => {
    const steps = [{ enabled: true, type: 'JAVASCRIPT', script: "msg = 'text';" }, mapper({ sourceField: 'a', defaultValue: 'none' })];
    await expect(run(steps, '{"a":1}', 'JSON')).rejects.toThrow('Transformer step 2 (Mapper) cannot read a field: the message is text');
    await expect(run(steps.map((s) => ({ ...s, sourceField: 'PID.5.1' })), HL7)).rejects.toThrow('msg.find is not a function');
  });

  it.each<[string, Mapper, string]>([
    ['no variable', { sourceField: 'PID.5.1', targetField: ' ' }, 'has no variable to set'],
    ['nothing to put in it', {}, 'has neither a source field nor a default value'],
    ['a map there is none of', { sourceField: 'PID.5.1', targetMap: 'SOURCE' }, 'puts its value in an unknown map "SOURCE"'],
    ['a pattern that does not compile', { sourceField: 'PID.5.1', replacements: [{ pattern: '(', replacement: '' }] }, 'has an invalid regular expression "("'],
    ['a source that is no path', { sourceField: "msg['PID']['PID.5']" }, `"msg['PID']['PID.5']" is not an HL7 path such as PID.5.1`],
    ['a whole segment', { sourceField: 'PID' }, '"PID" names a whole segment, not a field'],
  ])('with %s is refused at deploy', (_what, step, message) => {
    expect(refusal(step)).toContain(`Transformer step 1 (Mapper) ${message.startsWith('"') ? 'cannot run: its source field ' : ''}${message}`);
  });

  it('is refused at deploy for a message that has no fields', () => {
    expect(refusal({ sourceField: 'a' }, 'RAW')).toBe('Transformer step 1 (Mapper) cannot run: a RAW message is text and has no fields; use a script step');
  });
});
