// Mirth's Message Builder steps after import (#800). Mirth runs `tmp[..] = validate(mapping, default, replacements);`
// and the expected values and failures are those of its own Rhino for the same step and message, but where a test's name says otherwise (D-522).

import { describe, expect, it, vi } from 'vitest';
import type { ChannelExportEntry } from '@galvanigraph/core-models';
import {
  DEFAULT_EXECUTION_OPTIONS, VmSandboxExecutor, compileScript, compileTransformerStepsToScript, createSandboxContext, parseForSandbox, type DataTypeOptions,
} from '@galvanigraph/engine';

vi.mock('../../lib/db.js', () => ({ db: {} }));
vi.mock('../../lib/event-emitter.js', () => ({ emitEvent: vi.fn() }));

import { channelOf, convertChannel } from '../../../test/mirth-channel.js';
import type { MirthConvertResult } from '../mirth-import.service.js';

type Transformer = ChannelExportEntry['transformers'][number];

const MSH = 'MSH|^~\\&|LAB|SITE|||20261223||ORU^R01|7|P|2.5';
const HL7 = `${MSH}\rPID|1||123^^^MRN~99^^^SSN||DOE^JOHN\rOBX|1|NM|WBC||4\rOBX|2|NM|HGB||13.5`;
const TEMPLATE = `${MSH}\rPID|1`;

const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

interface Step {
  readonly segment: string;
  readonly mapping?: string;
  readonly defaultValue?: string;
  readonly replacements?: ReadonlyArray<readonly [string, string]>;
  readonly enabled?: boolean;
}

function stepXml({ segment, mapping = '', defaultValue = '', replacements = [], enabled = true }: Step): string {
  const pair = 'org.apache.commons.lang3.tuple.ImmutablePair';
  const pairs = replacements.map(([left, right]) => `<${pair}><left>${esc(left)}</left><right>${esc(right)}</right></${pair}>`).join('');
  return `<com.mirth.connect.plugins.messagebuilder.MessageBuilderStep version="4.5.0"><name>Set it</name><sequenceNumber>0</sequenceNumber><enabled>${String(enabled)}</enabled><messageSegment>${esc(segment)}</messageSegment><mapping>${esc(mapping)}</mapping><defaultValue>${esc(defaultValue)}</defaultValue><replacements>${pairs}</replacements></com.mirth.connect.plugins.messagebuilder.MessageBuilderStep>`;
}

interface Spec {
  readonly types?: readonly [string, string];
  readonly template?: string;
  readonly steps?: string;
  readonly more?: string;
}

function transformer({ types: [inbound, outbound] = ['HL7V2', 'HL7V2'], template = '', steps = '', more = '' }: Spec): string {
  const elements = steps.startsWith('<steps>') ? steps : `<elements>${steps}</elements>`;
  return `${elements}<outboundTemplate encoding="base64">${Buffer.from(template).toString('base64')}</outboundTemplate><inboundDataType>${inbound}</inboundDataType><outboundDataType>${outbound}</outboundDataType>${more}`;
}

function convert(source: Spec, response?: Spec): MirthConvertResult {
  const outbound = source.types?.[1] ?? 'HL7V2';
  return convertChannel(
    { transport: 'Channel Reader', className: 'vm.VmReceiverProperties', properties: '', transformer: transformer(source) },
    {
      transport: 'Channel Writer', className: 'vm.VmDispatcherProperties',
      properties: '<channelId>5c000801-0000-4000-8000-000000000009</channelId><channelTemplate>${message.encodedData}</channelTemplate>',
      transformer: transformer({ types: [outbound, outbound] }), ...(response ? { responseTransformer: transformer(response) } : {}),
    },
  );
}

const reasons = (result: MirthConvertResult): readonly string[] => Object.values(result.holds).flat();
const sourceOf = (result: MirthConvertResult): Transformer => channelOf(result).transformers.find((t) => (t.metaDataId ?? null) === null)!;
const imported = (step: Step, spec: Omit<Spec, 'steps'> = { template: TEMPLATE }): Transformer['steps'][number] => sourceOf(convert({ ...spec, steps: stepXml(step) })).steps[0]!;

interface Sample extends Omit<Spec, 'steps'> {
  readonly message?: string;
  readonly options?: DataTypeOptions;
}

/** What the imported transformer sends. */
async function sent(step: Step, { message = HL7, options, ...spec }: Sample = { template: TEMPLATE }): Promise<unknown> {
  const result = convert({ ...spec, steps: stepXml(step) });
  expect(reasons(result)).toEqual([]);
  const { steps } = sourceOf(result);
  const [inbound, outbound] = spec.types ?? ['HL7V2', 'HL7V2'];
  const generated = compileTransformerStepsToScript(steps, inbound, spec.template === undefined ? undefined : { dataType: outbound });
  if (!generated.ok) throw generated.error;
  const compiled = await compileScript(generated.value ?? '');
  if (!compiled.ok) throw compiled.error;
  const msg = parseForSandbox(message, inbound, options);
  const tmp = spec.template === undefined ? msg : parseForSandbox(spec.template, outbound, options);
  const run = await new VmSandboxExecutor().execute(compiled.value, createSandboxContext(msg, message, tmp), DEFAULT_EXECUTION_OPTIONS);
  if (!run.ok) throw run.error;
  const { returnValue } = run.value;
  return inbound === 'HL7V2' && outbound === 'HL7V2' ? String(returnValue) : returnValue;
}

const LAST_NAME = "msg['PID']['PID.5']['PID.5.1'].toString()";
const TO_NAME = "tmp['PID']['PID.5']['PID.5.1']";

describe('a Mirth Message Builder step of one field', () => {
  it('stays a Message Builder step, with both fields as paths that count from 1', () => {
    expect(imported({ segment: "tmp['OBX'][1]['OBX.5'][0]['OBX.5.1']", mapping: LAST_NAME, defaultValue: "'none'", replacements: [["'-'", "''"]] })).toEqual({
      enabled: true, name: 'Set it', type: 'MESSAGE_BUILDER', script: null, sourceField: 'PID.5.1', targetField: 'OBX[2].5[1].1', targetMap: null,
      defaultValue: 'none', replacements: [{ pattern: '-', replacement: '' }],
    });
  });

  it('does so for fixed text, for msg without a template, and for the types with fields', () => {
    expect(imported({ segment: "tmp['PID']['PID.8']", mapping: "'U'" })).toMatchObject({ type: 'MESSAGE_BUILDER', sourceField: null, defaultValue: 'U', targetField: 'PID.8' });
    expect(imported({ segment: "msg['PID']['PID.8']['PID.8.1']", mapping: "'U'" }, {})).toMatchObject({ type: 'MESSAGE_BUILDER', targetField: 'PID.8.1' });
    expect(imported({ segment: "tmp['a']['b'][0]", mapping: "msg['id']" }, { types: ['JSON', 'JSON'], template: '{"a":{"b":[1]}}' })).toMatchObject({ type: 'MESSAGE_BUILDER', sourceField: 'id', targetField: 'a.b.0' });
    expect(imported({ segment: "tmp['a']['@id']", mapping: LAST_NAME }, { types: ['HL7V2', 'XML'], template: '<r><a id=""/></r>' })).toMatchObject({ type: 'MESSAGE_BUILDER', targetField: '*.a.@_id' });
  });

  it.each([
    ['a component', { segment: TO_NAME, mapping: LAST_NAME }, `${TEMPLATE}||||DOE`],
    ['a component after a dot', { segment: "tmp.PID['PID.5']['PID.5.2'];", mapping: "'X'" }, `${TEMPLATE}||||^X`],
    ['a whole field', { segment: "tmp['PID']['PID.3']", mapping: "'1^^^LAB'" }, `${TEMPLATE}||1^^^LAB`],
    ['a segment that is not there', { segment: "tmp['PV1']['PV1.2']['PV1.2.1']", mapping: "'I'" }, `${TEMPLATE}\rPV1||I`],
    ['the default for a field that is not there', { segment: TO_NAME, mapping: "msg['NK1']['NK1.2']['NK1.2.1'].toString()", defaultValue: "'none'" }, `${TEMPLATE}||||none`],
    ['an expression', { segment: TO_NAME, mapping: `${LAST_NAME} + '-' + msg['MSH']['MSH.10']['MSH.10.1'].toString()` }, `${TEMPLATE}||||DOE-7`],
    ['a map variable', { segment: TO_NAME, mapping: "$('missing')", defaultValue: "'none'" }, `${TEMPLATE}||||none`],
    ['a repetition by its index', { segment: TO_NAME, mapping: "msg['PID']['PID.3'][1]['PID.3.1'].toString()" }, `${TEMPLATE}||||99`],
  ])('sets %s', async (_what, step, expected) => {
    expect(await sent(step)).toBe(expected);
  });

  it('counts a repetition over all the segments when none is named by its number', async () => {
    const message = `${MSH}\rOBX|1|NM|A|||x\rOBX|2|NM|B||a~b`;
    const value = (index: number): Promise<unknown> => sent({ segment: TO_NAME, mapping: `msg['OBX']['OBX.5'][${String(index)}]['OBX.5.1'].toString()`, defaultValue: "'none'" }, { template: TEMPLATE, message });
    expect([await value(0), await value(1), await value(2)]).toEqual([`${TEMPLATE}||||none`, `${TEMPLATE}||||a`, `${TEMPLATE}||||b`]);
  });

  it('takes the default for a first repetition that is empty', async () => {
    expect(await sent({ segment: TO_NAME, mapping: "msg['PID']['PID.2'][0]['PID.2.1'].toString()", defaultValue: "'none'" })).toBe(`${TEMPLATE}||||none`);
  });

  it('keeps the spaces around a name of a JSON message', async () => {
    const json = { types: ['JSON', 'JSON'] as const, template: '{" b ":0}', message: '{" a":7}' };
    expect(await sent({ segment: "tmp[' b ']", mapping: "msg[' a']" }, json)).toEqual({ ' b ': 7 });
  });

  it('keeps the attributes of an XML element it names by number', async () => {
    const xml = { types: ['HL7V2', 'XML'] as const, template: '<o><v u="mg">0</v></o>' };
    expect(await sent({ segment: "tmp['v'][0]", mapping: LAST_NAME }, xml)).toEqual({ o: { v: { '@_u': 'mg', '#text': 'DOE' } } });
    expect(await sent({ segment: "tmp['v']", mapping: LAST_NAME }, xml)).toEqual({ o: { v: 'DOE' } });
  });

  it('reads an XML element by its number, and fails for one that is not there', async () => {
    const xml = { types: ['XML', 'XML'] as const, message: '<o><a>0</a><b>1</b><b>2</b></o>' };
    expect(await sent({ segment: "msg['a']", mapping: "msg['b'][1].toString()" }, xml)).toEqual({ o: { a: '2', b: ['1', '2'] } });
    await expect(sent({ segment: "msg['a']", mapping: "msg['b'][2].toString()" }, xml)).rejects.toThrow('The message has not all that');
  });

  it('empties a field that the template fills', async () => {
    expect(await sent({ segment: TO_NAME }, { template: `${MSH}\rPID|1||||DOE` })).toBe(`${TEMPLATE}||||`);
  });

  it('that changes msg beside a template changes what later steps read, and not what is sent', async () => {
    expect(imported({ segment: "msg['PID']['PID.5']['PID.5.1']", mapping: "'X'" }).type).toBe('JAVASCRIPT');
    expect(await sent({ segment: "msg['PID']['PID.5']['PID.5.1']", mapping: "'X'" })).toBe(TEMPLATE);
  });

  it('sets a message that is text as a whole', async () => {
    expect(await sent({ segment: 'tmp', mapping: LAST_NAME }, { types: ['HL7V2', 'RAW'], template: 'x' })).toBe('DOE');
  });

  it('sets a column of a Delimited row, by its number or the only one', async () => {
    const rows = { types: ['HL7V2', 'DELIMITED'] as const, template: 'a,b' };
    expect(await sent({ segment: "tmp['row'][0]['column1']", mapping: LAST_NAME }, rows)).toEqual([{ column1: 'DOE', column2: 'b' }]);
    expect(await sent({ segment: "tmp['row']['column1']", mapping: LAST_NAME }, rows)).toEqual([{ column1: 'DOE', column2: 'b' }]);
    await expect(sent({ segment: "tmp['row']['column1']", mapping: LAST_NAME }, { ...rows, template: 'a,b\nc,d' })).rejects.toThrow('does not say which row it sets');
  });
});

describe('a Mirth Message Builder step that fails the message in Mirth', () => {
  it.each([
    ['sets a field of a segment that repeats without its index', "tmp['OBX']['OBX.5']['OBX.5.1']", "'x'", 'the message has more than one OBX'],
    ['sets a segment by an index that is not there', "tmp['OBX'][2]['OBX.5']['OBX.5.1']", "'x'", 'the message has no OBX[3]'],
    ['reads a segment by an index that is not there', TO_NAME, "msg['OBX'][7]['OBX.5']['OBX.5.1'].toString()", 'The message has not all that'],
    ['reads the first repetition of a field past the end of its segment', TO_NAME, "msg['PID']['PID.30'][0]['PID.30.1'].toString()", 'The message has not all that'],
    ['reads a repetition that is not there in an expression', TO_NAME, "'x' + msg['PID']['PID.3'][5]['PID.3.1'].toString()", 'The message has not all that'],
  ])('fails here when it %s, and takes no default', async (_what, segment, mapping, why) => {
    await expect(sent({ segment, mapping, defaultValue: "'none'" }, { template: HL7 })).rejects.toThrow(why);
  });

  it('fails here when its default value fails, also when it is not needed', async () => {
    await expect(sent({ segment: TO_NAME, mapping: LAST_NAME, defaultValue: "msg['OBX'][7]['OBX.5']['OBX.5.1'].toString()" })).rejects.toThrow('The message has not all that');
  });

  it('fails here when it reads or sets below a name that is not there in JSON', async () => {
    const json = { types: ['JSON', 'JSON'] as const, template: '{"a":{}}', message: '{"id":7}' };
    await expect(sent({ segment: "tmp['a']['b']", mapping: "msg['x']['y']", defaultValue: "'none'" }, json)).rejects.toThrow(/undefined/);
    await expect(sent({ segment: "tmp['x']['y']", mapping: "msg['id']" }, json)).rejects.toThrow('the message has no x');
    expect(await sent({ segment: "tmp['a']['b']", mapping: "msg['x']", defaultValue: "'none'" }, json)).toEqual({ a: { b: 'none' } });
  });
});

describe('a Mirth Message Builder step that GalvaniGraph cannot run', () => {
  it.each([
    ['names nothing to set', { segment: '', mapping: "'x'" }, {}, 'it names no field to set'],
    ['sets tmp without a template', { segment: TO_NAME, mapping: "'x'" }, {}, 'its target reads tmp, which is empty in Mirth without an outbound template'],
    ['sets a variable', { segment: "channelMap['x']", mapping: "'x'" }, {}, "its target is channelMap['x'], which is no field of msg or tmp"],
    ['sets a whole segment', { segment: "msg['PID']", mapping: "'x'" }, {}, "its target is msg['PID'], which is not one field of the message here"],
    ['sets the whole message', { segment: 'msg', mapping: "'x'" }, {}, 'its target is the whole message'],
    ['sets the delimiters', { segment: "msg['MSH']['MSH.2']", mapping: "'x'" }, {}, 'its target field "MSH.2" holds the delimiters of the message, which a step cannot change'],
    ['sets a name that is none in XML', { segment: "tmp['b c']", mapping: "'x'" }, { types: ['HL7V2', 'XML'], template: '<a/>' }, 'its target field "*.b c" is not an XML path'],
    ['sets a name that JavaScript keeps', { segment: "tmp['__proto__']", mapping: "'x'" }, { types: ['HL7V2', 'JSON'], template: '{}' }, 'ends in a name that JavaScript keeps for itself'],
    ['sets a field by a variable', { segment: "msg['OBX'][i]['OBX.5']", mapping: "'x'" }, {}, 'which is not only a field'],
    ['calls a function', { segment: "msg['PID']['PID.7']['PID.7.1']", mapping: "DateUtil.getCurrentDate('yyyyMMdd')" }, {}, 'its mapping uses DateUtil'],
    ['sets a field of X12', { segment: "tmp['ST']['ST.01']", mapping: "'x'" }, { types: ['HL7V2', 'EDI/X12'], template: 'x' }, 'its target reads a field of a X12 message, whose fields have other names here'],
  ] as const)('holds the channel when it %s, and keeps its settings', (_what, step, spec, why) => {
    const result = convert({ ...spec, steps: stepXml(step) });
    expect(reasons(result)).toContainEqual(expect.stringContaining('its source transformer has the step "Set it" (Message Builder), which GalvaniGraph cannot run'));
    expect(reasons(result).join('\n')).toContain(why);
    const [replaced] = sourceOf(result).steps;
    expect(replaced).toMatchObject({ type: 'JAVASCRIPT', script: expect.stringMatching(/^throw new Error\("Not imported from Mirth: the step \\"Set it\\" \(Message Builder\)/) });
    expect(replaced?.script).toContain(`//   Message segment: ${step.segment}\n//   Mapping: ${step.mapping}`);
  });

  it('does not hold it for a disabled step', () => {
    expect(reasons(convert({ steps: stepXml({ segment: '', enabled: false }) }))).toEqual([]);
  });
});

it('a Message Builder step of Mirth before 3.5 keeps its settings in a map', () => {
  const entry = (key: string, value: string): string => `<entry><string>${key}</string><string>${esc(value)}</string></entry>`;
  const steps = `<steps><step><sequenceNumber>0</sequenceNumber><name>Old</name><enabled>true</enabled><type>Message Builder</type><script>x</script><data class="map">${entry('Variable', "msg['PID']['PID.8']['PID.8.1']")}${entry('Mapping', LAST_NAME)}${entry('DefaultValue', "'U'")}</data></step></steps>`;
  expect(sourceOf(convert({ steps })).steps[0]).toMatchObject({ name: 'Old', type: 'MESSAGE_BUILDER', script: null, sourceField: 'PID.5.1', targetField: 'PID.8.1', defaultValue: 'U' });
});

it('a Message Builder step of a response transformer is in its script', () => {
  const result = convert({}, { template: TEMPLATE, steps: stepXml({ segment: TO_NAME, mapping: "msg['MSA']['MSA.2']['MSA.2.1'].toString()" }) });
  expect(reasons(result)).toEqual([]);
  expect(channelOf(result).destinations[0]!.responseTransformer).toContain('tmp.set("PID.5.1", String(value));');
});
