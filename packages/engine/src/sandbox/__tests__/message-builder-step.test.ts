// What a Message Builder step does to the message, as Mirth's MessageBuilderStep does in Rhino (#800, D-522):
// `tmp['PID']['PID.5']['PID.5.1'] = validate(mapping, default, replacements);`

import { describe, expect, it } from 'vitest';
import { compileScript, compileTransformerStepsToScript, type TransformerStepInput } from '../script-compiler.js';
import { DEFAULT_EXECUTION_OPTIONS, VmSandboxExecutor } from '../sandbox-executor.js';
import { createSandboxContext } from '../sandbox-context.js';
import { serializeFromSandbox } from '../../pipeline/data-type-handler.js';
import { MessageText } from '../script-input.js';

const MSH = 'MSH|^~\\&|LAB|SITE|||20261223||ORU^R01|7|P|2.5';
const HL7 = `${MSH}\rPID|1||123^^^MRN~99^^^SSN||DOE^JOHN\rOBX|1|NM|WBC||4\rOBX|2|NM|HGB||13.5`;

type Builder = Partial<Omit<TransformerStepInput, 'type'>>;

function builder(step: Builder): TransformerStepInput {
  return { enabled: true, type: 'MESSAGE_BUILDER', script: null, ...step };
}

interface Messages {
  readonly message?: string;
  readonly dataType?: string;
  /** The outbound template, of `builtType`, which the step then sets a field of. */
  readonly template?: string;
  readonly builtType?: string;
}

async function built(steps: readonly TransformerStepInput[], { message = HL7, dataType = 'HL7V2', template, builtType = dataType }: Messages = {}): Promise<string> {
  const generated = compileTransformerStepsToScript(steps, dataType, template === undefined ? undefined : { dataType: builtType });
  if (!generated.ok) throw generated.error;
  const compiled = await compileScript(generated.value ?? '');
  if (!compiled.ok) throw compiled.error;
  const msg = new MessageText(message, dataType);
  const tmp = template === undefined ? msg : new MessageText(template, builtType);
  const result = await new VmSandboxExecutor().execute(compiled.value, createSandboxContext(msg, message, tmp), DEFAULT_EXECUTION_OPTIONS);
  if (!result.ok) throw result.error;
  return serializeFromSandbox(result.value.returnValue, builtType, template ?? message);
}

const set = (step: Builder, messages?: Messages): Promise<string> => built([builder(step)], messages);

function refusal(step: Builder, dataType = 'HL7V2'): string {
  const result = compileTransformerStepsToScript([builder(step)], dataType);
  if (result.ok) throw new Error('the step was not refused');
  return result.error.message;
}

describe('a Message Builder step', () => {
  it('sets a field of the message to another field of it', async () => {
    expect(await set({ sourceField: 'PID.5.1', targetField: 'PID.5.2' })).toContain('|DOE^DOE');
  });

  it('sets a field of the outbound template from the message', async () => {
    const template = `${MSH}\rPID|1`;
    expect(await set({ sourceField: 'PID.5.1', targetField: 'PID.5.1' }, { template })).toBe(`${MSH}\rPID|1||||DOE`);
    const order = await set({ sourceField: 'PID.5.1', targetField: 'patient.name' }, { template: '{"patient":{}}', builtType: 'JSON' });
    expect(order).toBe('{"patient":{"name":"DOE"}}');
  });

  it('takes the default for an empty field, then makes the replacements', async () => {
    const replacements = [{ pattern: 'O', replacement: '0' }];
    expect(await set({ sourceField: 'PID.8', targetField: 'PID.8', defaultValue: 'OO', replacements })).toContain('||DOE^JOHN|||00');
    expect(await set({ defaultValue: 'U', targetField: 'PID.8' })).toContain('DOE^JOHN|||U');
  });

  it('empties the field when the source is empty and there is no default', async () => {
    expect(await set({ sourceField: 'PID.8', targetField: 'PID.5.2' })).toContain('|DOE^\r');
  });

  it('fails the message when an earlier step made text of it', async () => {
    const text: TransformerStepInput = { enabled: true, type: 'JAVASCRIPT', script: "msg = '{}';" };
    await expect(built([text, builder({ defaultValue: '1', targetField: 'a' })], { message: '{"a":0}', dataType: 'JSON' })).rejects.toThrow('the message is text');
  });

  it.each([
    [{ defaultValue: 'x' }, 'has no field to set'],
    [{ targetField: 'PID.8' }, 'has neither a source field nor a default value'],
    [{ targetField: 'PID.8', defaultValue: 'x', replacements: [{ pattern: '(', replacement: '' }] }, 'has an invalid regular expression "("'],
    [{ targetField: 'PID', defaultValue: 'x' }, 'its target field "PID" names a whole segment, not a field'],
    [{ targetField: 'name', defaultValue: 'x' }, 'its target field "name" is not an HL7 path such as PID.5.1'],
    [{ targetField: 'PID.8', sourceField: 'sex' }, 'its source field "sex" is not an HL7 path such as PID.5.1'],
    [{ targetField: 'PID.8', sourceField: 'PID.5.0' }, 'its source field "PID.5.0" has the number 0, and they start at 1'],
  ])('refuses to deploy: %j', (step, why) => {
    expect(refusal(step)).toContain(`Transformer step 1 (Message Builder)`);
    expect(refusal(step)).toContain(why);
  });

  it.each<[string, string, string]>([
    ...['OBX[0].5.1', 'PID.5.0', 'PID.0', 'PID.3[0]', 'PID.5.1.0'].map((path) => ['HL7V2', path, 'has the number 0, and they start at 1'] as [string, string, string]),
    ...['MSH.1', 'MSH.2', 'MSH.2.1'].map((path) => ['HL7V2', path, 'holds the delimiters of the message, which a step cannot change'] as [string, string, string]),
    ['JSON', 'k.', 'has an empty name in it'], ['JSON', 'x..y', 'has an empty name in it'],
    ['JSON', '__proto__', 'ends in a name that JavaScript keeps for itself'], ['JSON', 'k.__proto__', 'ends in a name that JavaScript keeps for itself'],
    ['DELIMITED', 'column2', 'is not a row and a column such as 0.column1'], ['DELIMITED', '0', 'is not a row and a column such as 0.column1'],
    ['X12', 'foo', 'is not an X12 path such as NM1.3 or NM1[2].3'], ['X12', 'NM1.0', 'has the number 0, and they start at 1'], ['X12', 'NM1[0].3', 'has the number 0, and they start at 1'],
    ['X12', 'NM1', 'names a whole segment, not a field'],
  ])('refuses to deploy a path of a %s message that names no field: %s', (dataType, targetField, why) => {
    expect(refusal({ targetField, defaultValue: 'x' }, dataType)).toContain(`its target field "${targetField}" ${why}`);
  });

  it.each([['X12', 'foo', 'is not an X12 path'], ['DELIMITED', 'column2', 'is not a row and a column']])('refuses to deploy a source path of a %s message that names no field: %s', (dataType, sourceField, why) => {
    expect(refusal({ targetField: dataType === 'X12' ? 'NM1.3' : '0.column1', sourceField }, dataType)).toContain(`its source field "${sourceField}" ${why}`);
  });

  it('refuses a message that is text', () => {
    expect(refusal({ targetField: 'a', defaultValue: 'x' }, 'RAW')).toContain('a RAW message is text and has no fields; use a script step');
  });
});

describe('a Message Builder step that sets an HL7 field', () => {
  const to = (targetField: string, defaultValue = 'X', message = HL7): Promise<string> => set({ targetField, defaultValue }, { message });

  it('makes the segment and the field when they are not there', async () => {
    expect(await to('PV1.3.2')).toBe(`${HL7}\rPV1|||^X`);
    expect(await to('PID.11.1')).toContain('|DOE^JOHN||||||X\r');
  });

  it('replaces all repetitions of a field it names whole', async () => {
    expect(await to('PID.3', '7^^^LAB')).toContain('PID|1||7^^^LAB||DOE');
  });

  it('sets the segment and the repetition that the path numbers', async () => {
    expect(await to('OBX[2].5.1')).toBe(HL7.replace('13.5', 'X'));
    expect(await to('PID.3[2].1')).toBe(HL7.replace('99', 'X'));
  });

  it('adds the repetition after the last', async () => {
    expect(await to('PID.3[3]', '5')).toBe(HL7.replace('^^^SSN', '^^^SSN~5'));
    expect(await to('PID.4[2]', '5')).toContain('^^^SSN|~5|DOE');
  });

  it.each([
    ['a segment that repeats, without its number', 'OBX.5.1', 'the message has more than one OBX, and the path does not say which'],
    ['a field that repeats, without the number of the repetition', 'PID.3.1', 'PID.3 repeats, and the path does not say which repetition'],
    ['a segment with a number that is not there', 'OBX[3].5.1', 'the message has no OBX[3]'],
    ['a repetition that is not there', 'PID.3[3].1', 'PID.3 has no repetition 3'],
    ['a repetition past the next', 'PID.3[4]', 'PID.3 has no repetition 3'],
  ])('fails the message for %s', async (_what, path, why) => {
    await expect(to(path)).rejects.toThrow(`Transformer step 1 (Message Builder) cannot set ${path}: ${why}`);
  });
});

describe('a Message Builder step that sets a field of an object', () => {
  const json = (targetField: string, sourceField = 'id', message = '{"id":7,"a":{"b":[{"c":1}]}}'): Promise<string> => set({ targetField, sourceField }, { message, dataType: 'JSON' });

  it('keeps the kind of the value and adds a name that is not there', async () => {
    expect(await json('a.b.0.c')).toBe('{"id":7,"a":{"b":[{"c":7}]}}');
    expect(await json('a.d')).toBe('{"id":7,"a":{"b":[{"c":1}],"d":7}}');
  });

  it('fails the message when what holds the field is not there', async () => {
    await expect(json('x.y')).rejects.toThrow('cannot set x.y: the message has no x');
    await expect(json('id.y')).rejects.toThrow('cannot set id.y: the message has no id');
  });

  it('fails the message when the field would be on a list, by a name', async () => {
    await expect(json('a.b.c')).rejects.toThrow('cannot set a.b.c: what holds it is a list, and the path has no number for it');
    await expect(json('name', '0', '[1]')).rejects.toThrow('cannot set name: what holds it is a list, and the path has no number for it');
    expect(await json('a.b.1')).toBe('{"id":7,"a":{"b":[{"c":1},7]}}');
  });

  it('does not take what every object has for a part of the message', async () => {
    await expect(json('constructor.prototype.q')).rejects.toThrow('the message has no constructor.prototype');
    await expect(json('__proto__.q')).rejects.toThrow('the message has no __proto__');
    expect(await set({ targetField: 'id', sourceField: '__proto__', defaultValue: 'none' }, { message: '{"id":7}', dataType: 'JSON' })).toBe('{"id":"none"}');
  });

  it('sets a column of a Delimited row as text', async () => {
    const rows = { message: '1,DOE\n2,ROE\n', dataType: 'DELIMITED' };
    expect(await set({ targetField: '1.column2', sourceField: '0.column2' }, rows)).toBe('1,DOE\n2,DOE\n');
    await expect(set({ targetField: '2.column1', defaultValue: 'x' }, rows)).rejects.toThrow('the message has no 2');
  });
});

describe('a Message Builder step that sets an XML field', () => {
  const xml = (targetField: string, message: string, defaultValue = 'X'): Promise<string> => set({ targetField, defaultValue }, { message, dataType: 'XML' });

  it('sets an element, an attribute and an element by its number', async () => {
    expect(await xml('a.b', '<a><b>1</b><c>2</c></a>')).toBe('<a><b>X</b><c>2</c></a>');
    expect(await xml('*.b', '<a><b>1</b></a>')).toBe('<a><b>X</b></a>');
    expect(await xml('a.b.@_id', '<a><b id="1">t</b></a>')).toBe('<a><b id="X">t</b></a>');
    expect(await xml('a.b.1', '<a><b>1</b><b>2</b></a>')).toBe('<a><b>1</b><b>X</b></a>');
    expect(await xml('a.b.0.c', '<a><b><c>1</c></b></a>')).toBe('<a><b><c>X</c></b></a>');
  });

  it('keeps the attributes of an element it names by number', async () => {
    expect(await xml('a.b.0', '<a><b id="1"><c>1</c></b></a>')).toBe('<a><b id="1">X</b></a>');
    expect(await xml('a.b.1', '<a><b>1</b><b id="2">2</b></a>')).toBe('<a><b>1</b><b id="2">X</b></a>');
  });

  it('fails the message when its root is not the one in the path', async () => {
    await expect(xml('r.b', '<a><b>1</b></a>')).rejects.toThrow('cannot set r.b: the message has no root r');
  });

  it('makes the elements that are not there', async () => {
    expect(await xml('a.b.c', '<a><b></b></a>')).toBe('<a><b><c>X</c></b></a>');
    expect(await xml('a.x.y', '<a><b>1</b></a>')).toBe('<a><b>1</b><x><y>X</y></x></a>');
  });

  it('writes the value as text and drops what was in the element', async () => {
    expect(await xml('a.b', '<a><b id="1"><c>1</c></b></a>', 'R&D <1>')).toBe('<a><b>R&amp;D &lt;1&gt;</b></a>');
  });

  it('makes one of the elements it names whole', async () => {
    expect(await xml('a.b', '<a><b>1</b><b>2</b></a>')).toBe('<a><b>X</b></a>');
  });

  it.each([
    ['a.b.c', 'an element above it repeats, and the path does not say which'],
    ['a.b.2', 'the message has no element with that number'],
    ['a.b.2.c', 'the message has no element with that number'],
  ])('fails the message for %s, which names no one element', async (path, why) => {
    await expect(xml(path, '<a><b><c>1</c></b><b><c>2</c></b></a>')).rejects.toThrow(`cannot set ${path}: ${why}`);
  });

  it('sets an element with a namespace', async () => {
    expect(await xml('s:a.s:b-1', '<s:a xmlns:s="u"><s:b-1>1</s:b-1></s:a>')).toBe('<s:a xmlns:s="u"><s:b-1>X</s:b-1></s:a>');
  });

  it.each(['a..b', '1.a', 'a.*', 'a.1.2', 'a.b[1]', 'a.b.@i', '@_x', 'a.@_i.b', 'a.@_i.0', 'a.?x', 'a.#text', 'a.__proto__'])('refuses to deploy the path %s', (targetField) => {
    expect(refusal({ targetField, defaultValue: 'x' }, 'XML')).toContain(`its target field "${targetField}" is not an XML path such as order.id or *.id`);
  });
});

describe('a Message Builder step that sets an X12 element', () => {
  const X12 = 'ISA*00*          *00*          *ZZ*SENDER         *ZZ*RECEIVER       *261223*1200*^*00501*000000001*0*P*:~GS*HC*S*R*20261223*1200*1*X*005010~NM1*IL*1*DOE~NM1*PR*2*ACME~GE*1*1~IEA*1*000000001~';
  const x12 = (targetField: string): Promise<string> => set({ targetField, defaultValue: 'X' }, { message: X12, dataType: 'X12' });

  it('sets it, and fails the message for a segment that repeats without its number', async () => {
    expect(await x12('NM1[2].3')).toBe(X12.replace('ACME', 'X'));
    expect(await x12('GS.2')).toBe(X12.replace('HC*S*', 'HC*X*'));
    await expect(x12('NM1.3')).rejects.toThrow('the message has more than one NM1, and the path does not say which');
    await expect(x12('NM1[3].3')).rejects.toThrow('X12 message has no NM1[3] segment');
  });
});
