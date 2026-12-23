// Mirth's Mapper steps after import (#800). The expected values are what Mirth 4.5's own Rhino gives for
// the same step and message; where GalvaniGraph gives another on purpose, the test's name says so (D-520).
// A number is a Java Double there, which reads 7.0 as text, and 7 here.

import { describe, expect, it, vi } from 'vitest';
import type { ChannelExportEntry } from '@galvanigraph/core-models';
import {
  DEFAULT_EXECUTION_OPTIONS, VmSandboxExecutor, compileScript, compileTransformerStepsToScript, createSandboxContext, parseForSandbox,
} from '@galvanigraph/engine';

vi.mock('../../lib/db.js', () => ({ db: {} }));
vi.mock('../../lib/event-emitter.js', () => ({ emitEvent: vi.fn() }));

import { MirthImportService, type MirthConvertResult } from '../mirth-import.service.js';

type Step = ChannelExportEntry['transformers'][number]['steps'][number];

const HL7 = [
  'MSH|^~\\&|LAB|SITE|||20261223||ORU^R01|7|P|2.5',
  'PID|1||123-45^^^MRN~99^^^SSN|| DOE ^JOHN||19800102|M||   |',
  'OBX|1|NM|WBC||4.1',
  'OBX|2|NM|HGB||13.5',
].join('\r');

const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

interface MapperXml {
  readonly mapping?: string;
  readonly defaultValue?: string;
  readonly replacements?: ReadonlyArray<readonly [string, string]>;
  readonly scope?: string;
  readonly variable?: string;
  readonly enabled?: boolean;
}

function mapperXml(m: MapperXml): string {
  const pairs = (m.replacements ?? []).map(([left, right]) => `<org.apache.commons.lang3.tuple.ImmutablePair><left>${esc(left)}</left><right>${esc(right)}</right></org.apache.commons.lang3.tuple.ImmutablePair>`).join('');
  return `<com.mirth.connect.plugins.mapper.MapperStep version="4.5.0"><name>Map id</name><sequenceNumber>0</sequenceNumber><enabled>${String(m.enabled ?? true)}</enabled><variable>${esc(m.variable ?? 'x')}</variable><mapping>${esc(m.mapping ?? '')}</mapping><defaultValue>${esc(m.defaultValue ?? '')}</defaultValue><replacements>${pairs}</replacements>${m.scope === undefined ? '' : `<scope>${m.scope}</scope>`}</com.mirth.connect.plugins.mapper.MapperStep>`;
}

interface TransformerXml {
  readonly steps?: string;
  readonly type?: string;
  readonly more?: string;
}

const transformerXml = (tag: string, t: TransformerXml = {}): string =>
  `<${tag} version="4.5.0">${t.steps?.startsWith('<steps>') ? t.steps : `<elements>${t.steps ?? ''}</elements>`}<inboundDataType>${t.type ?? 'HL7V2'}</inboundDataType><outboundDataType>${t.type ?? 'HL7V2'}</outboundDataType>${t.more ?? ''}</${tag}>`;

interface ChannelXml {
  readonly source?: TransformerXml;
  readonly transport?: string;
  readonly destination?: TransformerXml;
  readonly response?: TransformerXml;
  readonly destinationEnabled?: boolean;
}

function convert(c: ChannelXml): MirthConvertResult {
  const [transport, reader] = c.transport === 'Database Reader' ? ['Database Reader', 'jdbc.DatabaseReceiverProperties'] : ['Channel Reader', 'vm.VmReceiverProperties'];
  const connectors = 'com.mirth.connect.connectors';
  const result = MirthImportService.convertXml(`<channel version="4.5.0"><id>5c000800-0000-4000-8000-000000000001</id><name>C</name><revision>1</revision>
    <sourceConnector version="4.5.0"><metaDataId>0</metaDataId><name>sourceConnector</name><properties class="${connectors}.${reader}" version="4.5.0"/>${transformerXml('transformer', c.source)}<filter version="4.5.0"><elements/></filter><transportName>${transport}</transportName><enabled>true</enabled></sourceConnector>
    <destinationConnectors><connector version="4.5.0"><metaDataId>1</metaDataId><name>Out</name><properties class="${connectors}.js.JavaScriptDispatcherProperties" version="4.5.0"><script>return;</script></properties>${transformerXml('transformer', c.destination ?? { type: c.source?.type ?? 'HL7V2' })}${transformerXml('responseTransformer', c.response)}<filter version="4.5.0"><elements/></filter><transportName>JavaScript Writer</transportName><mode>DESTINATION</mode><enabled>${String(c.destinationEnabled ?? true)}</enabled></connector></destinationConnectors></channel>`);
  if (!result.ok) throw result.error;
  return result.value;
}

function sourceSteps(result: MirthConvertResult): readonly Step[] {
  return result.channels[0]?.transformers.find((t) => (t.metaDataId ?? null) === null)?.steps ?? [];
}

const imported = (m: MapperXml, more: Omit<TransformerXml, 'steps'> = {}): Step => sourceSteps(convert({ source: { ...more, steps: mapperXml(m) } }))[0]!;

async function runSteps(steps: readonly Step[], message: string, dataType: string, setup = ''): Promise<unknown> {
  const generated = compileTransformerStepsToScript(steps, dataType);
  if (!generated.ok) throw generated.error;
  const compiled = await compileScript(setup + (generated.value ?? ''));
  if (!compiled.ok) throw compiled.error;
  const msg = parseForSandbox(message, dataType);
  const result = await new VmSandboxExecutor().execute(compiled.value, createSandboxContext(msg, message, msg), DEFAULT_EXECUTION_OPTIONS);
  if (!result.ok) throw result.error;
  return result.value.mapUpdates.channelMap['x'];
}

interface Sample { readonly message: string; readonly dataType: string; readonly setup?: string; readonly transport?: string; readonly more?: string; readonly mirthType?: string }

async function mapped(m: MapperXml, sample: Sample = { message: HL7, dataType: 'HL7V2' }): Promise<unknown> {
  const { transport, more } = sample;
  const result = convert({
    ...(transport === undefined ? {} : { transport }),
    source: { type: sample.mirthType ?? sample.dataType, steps: mapperXml(m), ...(more === undefined ? {} : { more }) },
  });
  expect(result.holds).toEqual({});
  return runSteps(sourceSteps(result), sample.message, sample.dataType, sample.setup);
}

function expectRefused(m: MapperXml, reason: string, more: Omit<TransformerXml, 'steps'> = {}): void {
  const result = convert({ source: { ...more, steps: mapperXml(m) } });
  const [channel] = result.channels;
  expect(channel?.enabled).toBe(false);
  expect(channel?.description).toContain('its source transformer has the step "Map id" (Mapper), which GalvaniGraph cannot run');
  expect(channel?.description).toContain(reason);
  expect(sourceSteps(result)[0]?.script).toMatch(/^throw new Error\("Not imported from Mirth: the step \\"Map id\\" \(Mapper\)/);
}

const PATIENT = "msg['PID']['PID.5']['PID.5.1'].toString()";

describe('a Mapper step of one field', () => {
  it('stays a Mapper step, with the field as a path that counts from 1', () => {
    expect(imported({ mapping: "msg['OBX'][1]['OBX.5'][0]['OBX.5.1'].toString()", defaultValue: "'none'", replacements: [["'-'", "''"]], variable: 'wbc', scope: 'GLOBAL_CHANNEL' })).toEqual({
      enabled: true, name: 'Map id', type: 'MAPPER', script: null, sourceField: 'OBX[2].5[1].1', targetField: 'wbc', targetMap: 'GLOBAL_CHANNEL',
      defaultValue: 'none', replacements: [{ pattern: '-', replacement: '' }],
    });
  });

  it.each([
    ['text', PATIENT, 'DOE'],
    ['text without toString()', "msg['PID']['PID.5']['PID.5.1']", 'DOE'],
    ['a name after a dot', "msg.PID['PID.5']['PID.5.2'].toString();", 'JOHN'],
    ['a second repetition', "msg['PID']['PID.3'][1]['PID.3.1'].toString()", '99'],
    ['the message type', "msg['MSH']['MSH.9']['MSH.9.1'].toString()", 'ORU'],
    ['the delimiters', "msg['MSH']['MSH.2'].toString()", '^~\\&'],
    ['only spaces', "msg['PID']['PID.10']['PID.10.1'].toString()", 'none'],
    ['a missing field', "msg['PID']['PID.30']['PID.30.1'].toString()", 'none'],
    ['a missing segment', "msg['NK1']['NK1.2']['NK1.2.1'].toString()", 'none'],
    ['a missing segment by its index', "msg['OBX'][7]['OBX.5']['OBX.5.1'].toString()", 'none'],
  ])('gives what Mirth gives for %s', async (_what, mapping, expected) => {
    expect(imported({ mapping }).type).toBe('MAPPER');
    expect(await mapped({ mapping, defaultValue: "'none'" })).toBe(expected);
  });

  it('goes on to the first repetition or segment that has a value, as Mirth does where the others are empty', async () => {
    const sample = { dataType: 'HL7V2', message: 'MSH|^~\\&|LAB\rPID|1||~99^^^SSN\rOBX|1|TX|N||\rOBX|2|TX|N||text' };
    expect(await mapped({ mapping: "msg['PID']['PID.3']['PID.3.1'].toString()" }, sample)).toBe('99');
    expect(await mapped({ mapping: "msg['PID']['PID.3']['PID.3.4'].toString()" }, sample)).toBe('SSN');
    expect(await mapped({ mapping: "msg['OBX']['OBX.5']['OBX.5.1'].toString()" }, sample)).toBe('text');
    expect(await mapped({ mapping: "'v' + msg['OBX']['OBX.5']['OBX.5.1'].toString()" }, sample)).toBe('vtext');
    expect(await mapped({ mapping: "msg['OBX'][0]['OBX.5']['OBX.5.1'].toString()", defaultValue: "'none'" }, sample)).toBe('none');
  });

  it('takes a component with its subcomponents as they came, where Mirth gives their XML', async () => {
    const sample = { dataType: 'HL7V2', message: 'MSH|^~\\&|LAB\rOBX|1|TX|N||H&P dictated' };
    expect(await mapped({ mapping: "msg['OBX']['OBX.5']['OBX.5.1'].toString()" }, sample)).toBe('H&P dictated');
    expect(await mapped({ mapping: "msg['OBX']['OBX.5']['OBX.5.1']['OBX.5.1.2'].toString()" }, sample)).toBe('P dictated');
  });

  it.each([
    ['handleRepetitions', 'false', 'whose repetitions Mirth leaves in one value'], ['useStrictParser', 'true', "that Mirth's strict parser gives other names"],
  ])('is refused when Mirth reads HL7 with %s %s', (setting, value, reason) => {
    const more = `<inboundProperties><serializationProperties><${setting}>${value}</${setting}></serializationProperties></inboundProperties>`;
    expectRefused({ mapping: PATIENT }, reason, { more });
  });

  it('takes the first of a field that repeats, where Mirth gives the XML of all', async () => {
    expect(await mapped({ mapping: "msg['PID']['PID.3']['PID.3.1'].toString()" })).toBe('123-45');
  });

  it.each(['CONNECTOR', 'CHANNEL', 'GLOBAL_CHANNEL', 'GLOBAL', 'RESPONSE'])('keeps the map %s', (scope) => {
    expect(imported({ mapping: PATIENT, scope }).targetMap).toBe(scope);
  });

  it('without a map uses the channel map', () => {
    expect(imported({ mapping: PATIENT }).targetMap).toBe('CHANNEL');
  });

  it('with quoted text as its mapping has that as its value', async () => {
    expect(imported({ mapping: "'it\\'s'", defaultValue: "'other'" })).toMatchObject({ type: 'MAPPER', sourceField: null, defaultValue: "it's" });
    expect(await mapped({ mapping: '"A"' })).toBe('A');
    expect(await mapped({ mapping: '', defaultValue: "'d'" })).toBe('d');
    expect(await mapped({ mapping: '' })).toBe('');
  });
});

describe('a Mapper step of an expression becomes a JavaScript step', () => {
  it.each([
    ["msg['PID']['PID.5']['PID.5.1'].toString() + ', ' + msg['PID']['PID.5']['PID.5.2'].toString()", 'DOE, JOHN'],
    ["msg['PID']['PID.5']['PID.5.1'] + '-' + msg['OBX'][1]['OBX.5']['OBX.5.1']", 'DOE-13.5'],
    ["'P' + msg['PID']['PID.3'][1]['PID.3.1'].toString()", 'P99'],
    ["msg['OBX'][7]['OBX.5']['OBX.5.1'].toString() + ' mg'", 'none'],
    ["msg['PID']['PID.3'][5]['PID.3.1'].toString() + '!'", 'none'],
    ["msg['ZZ1']['ZZ1.1']['ZZ1.1.1'].toString() + '!'", '!'],
    ["msg['PID']['PID.7']['PID.7.1'].toString().substring(0, 4)", '1980'],
    ["msg['PID']['PID.3'][0]['PID.3.1'].toString().split('-')[1]", null],
    ["msg['PID']['PID.7']['PID.7.1'].toString().split('0')[9]", 'none'],
    ["msg['PID']['PID.7']['PID.7.1'].toString().replace(/0/g, '_').toLowerCase()", '198__1_2'],
    ["msg['PID']['PID.8']['PID.8.1'].toString() == 'M' ? 'male' : 'other'", 'male'],
    ["msg['PID']['PID.8']['PID.8.1'] == 'F'", false],
    ["String(msg['PID']['PID.8']['PID.8.1']).length + 1", 2],
    ["parseInt(msg['PID']['PID.1']['PID.1.1'].toString(), 10) + 1", 2],
    ["('a' + 'b').toUpperCase()", null],
  ])('%s', async (mapping, expected) => {
    if (expected === null) { expectRefused({ mapping }, 'its mapping'); return; }
    expect(imported({ mapping }).type).toBe('JAVASCRIPT');
    expect(await mapped({ mapping, defaultValue: "'none'" })).toBe(expected);
  });

  it.each([
    ["$('a')", "$c('a', 'v');", 'v'],
    ["$('gone')", '', 'none'],
    ["channelMap.get('a') + '1'", "$c('a', 'v');", 'v1'],
    ["channelMap.get('gone') + '1'", '', 'null1'],
    ["globalMap.get('gone').trim()", '', 'none'],
    ["$c('a').toString().toUpperCase()", "$c('a', 'v');", 'V'],
    ["$c('a') == 'v'", "$c('a', 'v');", true],
  ])('that reads a map: %s', async (mapping, setup, expected) => {
    expect(await mapped({ mapping, defaultValue: "'none'" }, { message: HL7, dataType: 'HL7V2', setup })).toBe(expected);
  });

  it('for a default value that is an expression', async () => {
    const defaultValue = "msg['PID']['PID.5']['PID.5.2'].toString()";
    expect(await mapped({ mapping: "msg['PID']['PID.30']['PID.30.1'].toString()", defaultValue })).toBe('JOHN');
  });

  it.each([["$c('gone')", ''], ['null', ''], ["$c('gone') + '!'", 'null!']])('whose default value %s is no text, as Mirth does', async (defaultValue, expected) => {
    expect(await mapped({ mapping: "msg['PID']['PID.30']['PID.30.1'].toString()", defaultValue })).toBe(expected);
  });

  it('that later steps can run beside, each with names of its own', async () => {
    const steps = [mapperXml({ mapping: "'a' + 'b'", variable: 'y' }), mapperXml({ mapping: "$c('y') + 'c'" })].join('');
    const result = convert({ source: { steps } });
    expect(await runSteps(sourceSteps(result), HL7, 'HL7V2')).toBe('abc');
  });
});

describe('the replacements of a Mapper step', () => {
  const replaced = (from: string, to: string, mapping = "'a.b-c 12'"): Promise<unknown> => mapped({ mapping, replacements: [[from, to]] });

  it('replace every match, one after the other, the default value too', async () => {
    expect(await mapped({ mapping: "msg['PID']['PID.3'][0]['PID.3.1'].toString()", replacements: [["'-'", "''"], ["'^(\\\\d)'", "'#$1'"]] })).toBe('#12345');
    expect(await mapped({ mapping: '', defaultValue: "'a-b-c'", replacements: [["'-'", "'+'"]] })).toBe('a+b+c');
  });

  it.each([
    ["'\\\\.'", "'_'", 'a_b-c 12'],
    ["'[^a-z]+'", "''", 'abc'],
    ["'(\\\\w)-(\\\\w)'", "'$2-$1'", 'a.c-b 12'],
    ["'\\\\s'", "'\\\\$'", 'a.b-c$12'],
    ["'b'", "'\\\\\\\\'", 'a.\\-c 12'],
    ["'[\\\\s.]'", "'_'", 'a_b-c_12'],
    ["'\\\\S+'", "'x'", 'x x'],
  ])('as Java does: %s with %s', async (from, to, expected) => {
    expect(await replaced(from, to)).toBe(expected);
  });

  it("leaves the no-break space alone, which Java's \\\\s does not match", async () => {
    expect(await replaced("'\\\\s'", "''", "'a\\u00a0b c'")).toBe('a\u00a0bc');
    expect(await replaced("'\\\\S'", "'x'", "'\\u00a0 a'")).toBe('x x');
  });

  it.each([
    ["'\\\\b'", "'|'"], ["'[\\\\S]'", "''"], ["'\\141'", "''"],
    ["'(?i)abc'", "''"], ["'\\\\p{Alpha}'", "''"], ["'a++'", "''"], ["'[a-z&&[^b]]'", "''"], ["'\\\\Qa.b\\\\E'", "''"], ["'(?<n>a)'", "''"],
    ["'['", "''"], ["'a'", "'$1'"], ["'(a)'", "'${n}'"], ["'a'", "'$'"], ["'a'", "'\\\\'"], ['/a/g', "'b'"], ["$c('p')", "''"],
  ])('hold the channel when they mean something else here: %s with %s', (from, to) => {
    expectRefused({ mapping: PATIENT, replacements: [[from, to]] }, 'it replaces');
  });
});

describe('a Mapper step of another message', () => {
  it('reads a JSON message by the same names', async () => {
    const sample = { dataType: 'JSON', message: '{"patient":{"id":7,"names":["ANN","LEE"],"last-name":" X "}}' };
    expect(imported({ mapping: "msg['patient']['names'][1]" }, { type: 'JSON' })).toMatchObject({ type: 'MAPPER', sourceField: 'patient.names.1' });
    expect(await mapped({ mapping: 'msg.patient.id' }, sample)).toBe(7);
    expect(await mapped({ mapping: 'msg.patient.names[0].toString().toLowerCase()' }, sample)).toBe('ann');
    expect(await mapped({ mapping: "msg.patient['last-name'] + '.'" }, sample)).toBe(' X .');
    expect(await mapped({ mapping: 'msg.visit.id', defaultValue: "'none'" }, sample)).toBe('none');
    expect(await mapped({ mapping: "msg.visit.id + ''", defaultValue: "'none'" }, sample)).toBe('none');
  });

  it('reads a column of a Delimited message', async () => {
    const sample = { dataType: 'DELIMITED', message: 'a, b \nc,d\n' };
    expect(await mapped({ mapping: "msg['row']['column2'].toString()" }, sample)).toBe('b');
    expect(await mapped({ mapping: "msg['row'][1]['column1'].toString() + '!'" }, sample)).toBe('c!');
    expect(await mapped({ mapping: "msg['row'][5]['column1'].toString() + '!'", defaultValue: "'none'" }, sample)).toBe('none');
  });

  it('reads a column of a Database Reader\'s row, by Mirth\'s lower-case name', async () => {
    const sample = { dataType: 'JSON', mirthType: 'XML', transport: 'Database Reader', message: '{"PatientId":42,"note":null}' };
    expect(await mapped({ mapping: "msg['patientid'].toString()" }, sample)).toBe('42');
    expect(await mapped({ mapping: "msg['note'].toString()", defaultValue: "'none'" }, sample)).toBe('none');
  });

  it('reads an XML message, whatever its root is called', async () => {
    const sample = { dataType: 'XML', message: '<?xml version="1.0"?>\n<order nr="9"><id> 5 </id><item code="A"><n>x</n></item><item code="B"><n>y</n></item></order>' };
    expect(imported({ mapping: "msg['id'].toString()" }, { type: 'XML' })).toMatchObject({ type: 'MAPPER', sourceField: '*.id' });
    expect(await mapped({ mapping: "msg['id'][0].toString()" }, sample)).toBe('5');
    expect(await mapped({ mapping: "msg['@nr'].toString()" }, sample)).toBe('9');
    expect(await mapped({ mapping: "msg['id'].toString()" }, sample)).toBe('5');
    expect(await mapped({ mapping: "msg['item'][1]['n'].toString()" }, sample)).toBe('y');
    expect(await mapped({ mapping: "msg['item'][0]['@code'].toString()" }, sample)).toBe('A');
    expectRefused({ mapping: "msg['id'].toString() + 'x'" }, 'of an XML message inside a larger expression', { type: 'XML' });
  });

  it('fails for an XML element with elements in it, where Mirth gives their XML', async () => {
    const sample = { dataType: 'XML', message: '<order><item><n>x</n></item></order>' };
    await expect(mapped({ mapping: "msg['item'].toString()" }, sample)).rejects.toThrow('the element at *.item has elements in it');
  });

  it('reads a raw message as text', async () => {
    expect(await mapped({ mapping: 'msg.toString().substring(0, 3)' }, { dataType: 'RAW', message: 'MSH|x' })).toBe('MSH');
    expectRefused({ mapping: "msg === 'a'" }, 'uses ===', { type: 'RAW' });
  });

  it('is refused where the message is of another type here or its fields have other names', () => {
    expectRefused({ mapping: "msg['ISA']['ISA.1']['ISA.1.1'].toString()" }, 'X12', { type: 'EDI/X12' });
    const result = convert({ source: {}, destination: { type: 'XML', steps: mapperXml({ mapping: "msg['a'].toString()" }) } });
    expect(result.channels[0]?.description).toContain('the transformer of "Out" has the step "Map id" (Mapper), which GalvaniGraph cannot run: its mapping reads a message that is XML in Mirth and HL7V2 here');
  });
});

describe('a Mapper step with no equivalent holds the channel, with the reason, and fails in its place', () => {
  it.each([
    ['msg', 'uses the whole message'],
    ["msg['PID']['PID.5'].toString()", 'not one value of an HL7 message'],
    ["msg['PID'].toString()", 'not one value of an HL7 message'],
    ["msg['PID']['PID.5'][0][0]['PID.5.1'].toString()", 'not one value of an HL7 message'],
    ["msg['PID']['PID.3'][0]['PID.3.1'].toString() + 'x'", 'by the index of its first repetition'],
    ["msg['PID']['PID.8']['PID.8.1'] == ''", 'as XML'],
    ["msg['PID']['PID.8']['PID.8.1'] === 'M'", 'as XML'],
    ["msg['PID']['PID.8']['PID.8.1'] ? 'a' : 'b'", 'as XML'],
    ["msg['OBX'][1]['OBX.5']['OBX.5.1'].toString() == '' ? 'a' : 'b'", 'named by its index'],
    ["tmp['PID']['PID.5']['PID.5.1'].toString()", 'reads tmp'],
    ["DateUtil.getCurrentDate('yyyyMMdd')", 'uses DateUtil'],
    ['new Date()', 'uses new'],
    ["myTemplateFunction(msg['PID']['PID.5']['PID.5.1'].toString())", 'uses myTemplateFunction'],
    ["$c('a') === 'b'", 'uses ==='],
    ["$c('a') ? 'b' : 'c'", 'uses ?'],
    ["$c('a').substring(0, 2)", 'uses .substring'],
    ["$c('a').toString().length", 'uses .length'],
    ["sourceMap.get('uri')", 'source map'],
    ["$('fileDirectory')", 'source map'],
    ["$c('a', 'b')", 'does not look up one name'],
    ["msg['PID']['PID.5']['PID.5.1'].text()", 'as XML'],
    ["msg..['PID.5.1']", 'uses the whole message'],
    ["'a' +", 'not a complete expression'],
    ["('a'", 'not a complete expression'],
    ["'a'; 'b'", 'cannot check'],
    ["'\\101'", 'cannot check'],
    ["x = 'a'", 'cannot check'],
  ])('%s', (mapping, reason) => {
    expectRefused({ mapping }, reason);
  });

  it('keeps what the step says in Mirth as a comment, each line of it', () => {
    const [step] = sourceSteps(convert({ source: { steps: mapperXml({ mapping: "f(\n'a')\u2028+ 'b'", defaultValue: "'none'", replacements: [["'x'", "'y'"]], scope: 'GLOBAL' }) } }));
    expect(step?.script?.split('\n').slice(1)).toEqual([
      '// In Mirth:', '//   Variable: x', '//   Map: GLOBAL', '//   Mapping: f(', "//   'a')", "//   + 'b'", "//   Default value: 'none'", "//   Replace: 'x' with 'y'",
    ]);
  });

  it('with one list of the reasons when there are several, in the description and the warning', () => {
    const steps = [mapperXml({ mapping: 'msg' }), mapperXml({ mapping: 'new Date()' })].join('');
    const result = convert({ source: { steps } });
    const list = '\n- its source transformer has the step "Map id" (Mapper), which GalvaniGraph cannot run: its mapping uses the whole message\n- its source transformer has the step "Map id" (Mapper), which GalvaniGraph cannot run: its mapping uses new, which GalvaniGraph does not have or cannot check\nEnable it once you have decided how it should run here.';
    expect(result.channels[0]?.description).toBe(`Imported disabled from Mirth:${list}`);
    expect(result.warnings).toContain(`Channel "C": imported disabled because${list}`);
  });

  it('for a variable that is no plain name, or none, or another map', () => {
    expectRefused({ mapping: PATIENT, variable: "a'b" }, 'is no plain name');
    expectRefused({ mapping: PATIENT, variable: '' }, 'it names no variable');
    expectRefused({ mapping: PATIENT, scope: 'OTHER' }, 'it puts its value in OTHER');
  });

  it('but not when the step or its destination is disabled in Mirth', () => {
    const step = convert({ source: { steps: mapperXml({ mapping: 'msg', enabled: false }) } });
    expect(step.holds).toEqual({});
    expect(sourceSteps(step)[0]).toMatchObject({ enabled: false, script: expect.stringContaining('throw new Error') });
    const destination = convert({ destinationEnabled: false, destination: { steps: mapperXml({ mapping: 'msg' }) } });
    expect(destination.holds).toEqual({});
  });
});

describe('an outbound template, which GalvaniGraph does not use,', () => {
  const template = (text: string): string => `<outboundTemplate encoding="base64">${Buffer.from(text).toString('base64')}</outboundTemplate>`;
  const hold = (whose: string): string => `Imported disabled from Mirth: ${whose} makes its message from an outbound template in Mirth, which GalvaniGraph does not use.`;

  it.each([
    ['the source', { source: { more: template('MSH|^~\\&|') } }, 'its source transformer'],
    ['a destination', { destination: { more: template('MSH|^~\\&|') } }, 'the transformer of "Out"'],
    ['a response transformer', { response: { more: template('MSH|^~\\&|') } }, 'the response transformer of "Out"'],
    ['the source of an older Mirth, as plain text', { source: { more: '<outboundTemplate>MSH|</outboundTemplate>' } }, 'its source transformer'],
  ])('holds the channel for %s, with no step as well', (_what, channel, whose) => {
    expect(convert(channel).channels[0]).toMatchObject({ enabled: false, description: expect.stringContaining(hold(whose)) });
  });

  it('holds nothing when it is blank or its destination is disabled', () => {
    expect(convert({ source: { more: template(' \n') } }).holds).toEqual({});
    expect(convert({ destinationEnabled: false, destination: { more: template('MSH|') } }).holds).toEqual({});
  });
});

describe('a Mapper step of a Mirth before 3.5', () => {
  const entry = (key: string, value: string): string => `<entry><string>${key}</string><string>${esc(value)}</string></entry>`;
  const old = (map: string): string => `<steps><step><sequenceNumber>0</sequenceNumber><name>Map id</name><enabled>true</enabled><type>Mapper</type><script>var mapping;</script><data class="map">${entry('Variable', 'x')}${entry('Mapping', PATIENT)}${entry('DefaultValue', "'none'")}${entry('isGlobal', map)}<entry><string>RegularExpressions</string><list><string-array><string>&apos;O&apos;</string><string>&apos;0&apos;</string></string-array></list></entry></data></step></steps>`;

  it.each([['connector', 'CONNECTOR'], ['channel', 'CHANNEL'], ['globalChannel', 'GLOBAL_CHANNEL'], ['global', 'GLOBAL'], ['response', 'RESPONSE']])(
    'is read from its data, with the map %s', (map, targetMap) => {
      const result = convert({ source: { steps: old(map) } });
      expect(sourceSteps(result)).toMatchObject([{ type: 'MAPPER', sourceField: 'PID.5.1', targetField: 'x', targetMap, defaultValue: 'none', replacements: [{ pattern: 'O', replacement: '0' }] }]);
    });
});

describe('a Mapper step of a response transformer', () => {
  it('becomes part of its script', () => {
    const result = convert({ response: { steps: mapperXml({ mapping: "msg['MSA']['MSA.1']['MSA.1.1'].toString()", scope: 'RESPONSE' }) } });
    expect(result.holds).toEqual({});
    const script = result.channels[0]?.destinations[0]?.responseTransformer;
    expect(script).toContain("msg.find('MSA.1.1')");
    expect(script).toContain('$r("x", value);');
  });

  it('holds the channel when the answer is of another type in Mirth', () => {
    const result = convert({ response: { type: 'JSON', steps: mapperXml({ mapping: 'msg.code' }) } });
    expect(result.channels[0]?.description).toContain('the response transformer of "Out" has the step "Map id" (Mapper), which GalvaniGraph cannot run: its mapping reads a message that is JSON in Mirth and HL7V2 here');
  });
});
