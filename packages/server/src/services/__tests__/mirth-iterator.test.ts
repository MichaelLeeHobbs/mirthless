// Mirth's Iterator steps and rules after import (#800). The expected values and failures are those of the script that
// Mirth's own classes make of the same Iterator, run in its Rhino, but where a test's name says otherwise (D-523).

import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_EXECUTION_OPTIONS, VmSandboxExecutor, compileFilterRulesToScript, compileScript, compileTransformerStepsToScript, createSandboxContext, parseForSandbox,
  type ExecutionResult,
} from '@galvanigraph/engine';

vi.mock('../../lib/db.js', () => ({ db: {} }));
vi.mock('../../lib/event-emitter.js', () => ({ emitEvent: vi.fn() }));

import { channelOf, convertChannel } from '../../../test/mirth-channel.js';
import type { MirthConvertResult } from '../mirth-import.service.js';

const MSH = 'MSH|^~\\&|LAB|SITE|||20261223||ORU^R01|7|P|2.5';
const HL7 = `${MSH}\rPID|1||123^^^MRN~99^^^SSN||DOE^JOHN\rOBX|1|NM|WBC||4\rOBX|2|NM|HGB||13.5~14\rOBX|3|ST|NOTE||`;
const TEMPLATE = `${MSH}\rPID|1`;
const JSON_LIST = '{"l":[{"s":"A","q":[1]},{"s":"B","q":[2,3]}]}';
const XML_LIST = '<o><l><s>A</s><q>1</q></l><l><s>B</s><q>2</q><q>3</q></l></o>';

const CODE = "msg['OBX'][i]['OBX.3']['OBX.3.1'].toString()";
const VALUE = "msg['OBX'][i]['OBX.5'][0]['OBX.5.1'].toString()";

interface Element {
  readonly className: string;
  readonly body: string;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly operator?: string;
  readonly children?: readonly Element[];
}

const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const mapper = (variable: string, mapping: string, defaultValue = ''): Element => ({
  className: 'plugins.mapper.MapperStep', name: variable,
  body: `<variable>${esc(variable)}</variable><mapping>${esc(mapping)}</mapping><defaultValue>${esc(defaultValue)}</defaultValue><replacements/><scope>CHANNEL</scope>`,
});
const builder = (segment: string, mapping: string): Element => ({
  className: 'plugins.messagebuilder.MessageBuilderStep', name: 'Set',
  body: `<messageSegment>${esc(segment)}</messageSegment><mapping>${esc(mapping)}</mapping><defaultValue></defaultValue><replacements/>`,
});
const script = (text: string): Element => ({ className: 'plugins.javascriptstep.JavaScriptStep', name: 'Own', body: `<script>${esc(text)}</script>` });
const scriptRule = (text: string): Element => ({ className: 'plugins.javascriptrule.JavaScriptRule', name: 'Own', body: `<script>${esc(text)}</script>` });
const rule = (field: string, condition: string, ...values: readonly string[]): Element => ({
  className: 'plugins.rulebuilder.RuleBuilderRule', name: 'Compare',
  body: `<field>${esc(field)}</field><condition>${condition}</condition><values>${values.map((value) => `<string>${esc(value)}</string>`).join('')}</values>`,
});
const steps = (target: string, variable: string, ...children: readonly Element[]): Element => ({
  className: 'model.IteratorStep', name: 'Each', body: `<target>${esc(target)}</target><indexVariable>${variable}</indexVariable><prefixSubstitutions/>`, children,
});
const rules = (target: string, variable: string, { all = false, early = true }, ...children: readonly Element[]): Element => ({
  className: 'model.IteratorRule', name: 'Any', children,
  body: `<target>${esc(target)}</target><indexVariable>${variable}</indexVariable><intersectIterations>${String(all)}</intersectIterations><breakEarly>${String(early)}</breakEarly>`,
});

/** As Mirth numbers them, a child is \`0-1\`. */
function elementXml({ className, body, name = '', enabled = true, operator, children }: Element, position: string): string {
  const tag = `com.mirth.connect.${className}`;
  const inside = children === undefined ? body : `<properties version="4.5.0">${body}<children>${children.map((child, at) => elementXml(child, `${position}-${String(at)}`)).join('')}</children></properties>`;
  return `<${tag} version="4.5.0"><name>${esc(name)}</name><sequenceNumber>${position}</sequenceNumber><enabled>${String(enabled)}</enabled>${operator === undefined ? '' : `<operator>${operator}</operator>`}${inside}</${tag}>`;
}

type Elements = Element | readonly Element[];

function elementsXml(elements: Elements = []): string {
  return [elements].flat().map((element, at) => elementXml(element, String(at))).join('');
}

interface Spec {
  readonly step?: Elements;
  readonly rule?: Elements;
  readonly type?: string;
  readonly template?: string | undefined;
}

function transformer({ step, type = 'HL7V2', template = '' }: Spec): string {
  return `<elements>${elementsXml(step)}</elements><outboundTemplate encoding="base64">${Buffer.from(template).toString('base64')}</outboundTemplate><inboundDataType>${type}</inboundDataType><outboundDataType>${type}</outboundDataType>`;
}

interface Destination extends Spec {
  readonly enabled?: boolean;
  readonly response?: Element;
}

function convert(source: Spec, { enabled = true, response, ...destination }: Destination = {}): MirthConvertResult {
  return convertChannel(
    { transport: 'Channel Reader', className: 'vm.VmReceiverProperties', properties: '', transformer: transformer(source), rules: elementsXml(source.rule) },
    {
      transport: 'Channel Writer', className: 'vm.VmDispatcherProperties', enabled,
      properties: '<channelId>5c000801-0000-4000-8000-000000000009</channelId><channelTemplate>${message.encodedData}</channelTemplate>',
      transformer: transformer({ type: source.type ?? 'HL7V2', ...destination }), rules: elementsXml(destination.rule),
      ...(response ? { responseTransformer: transformer({ step: response }) } : {}),
    },
  );
}

/** Why it is held, but for a script that is a draft. */
const reasons = (result: MirthConvertResult): readonly string[] => Object.values(result.holds).flat().filter((why) => !why.includes('drafts made from Mirth'));

function scriptsOf(result: MirthConvertResult): readonly string[] {
  const { transformers, filters, destinations } = channelOf(result);
  return [...transformers.flatMap((t) => t.steps), ...filters.flatMap((f) => f.rules)].map(({ script: text }) => text ?? '').concat(destinations.map((d) => d.responseTransformer ?? ''));
}

async function run(generated: ReturnType<typeof compileFilterRulesToScript>, message: string, type: string, template?: string): Promise<ExecutionResult> {
  if (!generated.ok) throw generated.error;
  const compiled = await compileScript(generated.value ?? '');
  if (!compiled.ok) throw compiled.error;
  const msg = parseForSandbox(message, type);
  const result = await new VmSandboxExecutor().execute(compiled.value, createSandboxContext(msg, message, template === undefined ? msg : parseForSandbox(template, type)), DEFAULT_EXECUTION_OPTIONS);
  if (!result.ok) throw result.error;
  return result.value;
}

interface Sample {
  readonly message?: string;
  readonly type?: string;
  readonly template?: string;
}

async function ran(step: Elements, { message = HL7, type = 'HL7V2', template }: Sample = {}): Promise<ExecutionResult> {
  const result = convert({ step, type, template });
  expect(reasons(result)).toEqual([]);
  const { steps: imported } = channelOf(result).transformers.find((t) => (t.metaDataId ?? null) === null)!;
  return run(compileTransformerStepsToScript(imported, type, template === undefined ? undefined : { dataType: type }), message, type, template);
}

const mapped = async (step: Elements, sample?: Sample): Promise<unknown> => (await ran(step, sample)).mapUpdates.channelMap;

async function sent(step: Element, sample: Sample = { template: TEMPLATE }): Promise<unknown> {
  const { returnValue } = await ran(step, sample);
  return (sample.type ?? 'HL7V2') === 'HL7V2' ? String(returnValue) : returnValue;
}

async function accepts(element: Elements, { message = HL7, type = 'HL7V2' }: Sample = {}): Promise<unknown> {
  const result = convert({ rule: element, type });
  expect(reasons(result)).toEqual([]);
  return (await run(compileFilterRulesToScript(channelOf(result).filters[0]!.rules), message, type)).returnValue;
}

describe('the Mapper steps in a Mirth Iterator', () => {
  it.each<[string, Element, unknown, Sample?]>([
    ['a value for each segment', steps("msg['OBX']", 'i', mapper('codes', CODE), mapper('values', VALUE, "'none'")), { codes: ['WBC', 'HGB', 'NOTE'], values: ['4', '13.5', 'none'] }],
    ['an empty list without a segment', steps("msg['ZZZ']", 'i', mapper('v', "msg['ZZZ'][i]['ZZZ.1']['ZZZ.1.1'].toString()")), { v: [] }],
    ['the number, which starts at 0', steps("msg['OBX']", 'i', mapper('v', "(i + 1) + '=' + " + CODE)), { v: ['1=WBC', '2=HGB', '3=NOTE'] }],
    ['a value for each repetition of a field', steps("msg['PID']['PID.3']", 'i', mapper('v', "msg['PID']['PID.3'][i]['PID.3.1'].toString()")), { v: ['123', '99'] }],
    ['a repetition of all the segments', steps("msg['OBX']['OBX.5']", 'i', mapper('v', "msg['OBX']['OBX.5'][i]['OBX.5.1'].toString()")), { v: ['4', '13.5', '14', ''] }],
    ['the default for a repetition that is not there', steps("msg['OBX']", 'i', mapper('v', "msg['OBX'][i]['OBX.5'][1]['OBX.5.1'].toString()", "'one'")), { v: ['one', '14', 'one'] }],
    ['in one list, in the order they run, for an Iterator in an Iterator', steps("msg['OBX']", 'i', steps("msg['OBX'][i]['OBX.5']", 'j', mapper('v', "i + '/' + j + '=' + msg['OBX'][i]['OBX.5'][j]['OBX.5.1'].toString()"))), { v: ['0/0=4', '1/0=13.5', '1/1=14', '2/0='] }],
    ['in one list for two names that Mirth writes alike', steps("msg['PID']['PID.3']", 'i', mapper('a-b', "'x'"), mapper('ab', 'i')), { 'a-b': ['x', 0, 'x', 1], ab: ['x', 0, 'x', 1] }],
    ['from the steps between two others in their place', steps("msg['PID']['PID.3']", 'i', mapper('v', "'a'"), script("_v.push('b');"), mapper('v', "'c'")), { v: ['a', 'b', 'c', 'a', 'b', 'c'] }],
    ['of an element that a text numbers', steps("msg['l']['1']['q']", 'i', mapper('v', "msg['l']['1']['q'][i].toString()"), mapper('s', "msg['l']['1']['s'].toString()")), { v: ['2', '3'], s: ['B', 'B'] }, { type: 'XML', message: XML_LIST }],
    ['not those of a disabled step', steps("msg['OBX']", 'i', { ...mapper('v', VALUE), enabled: false }, mapper('c', CODE)), { c: ['WBC', 'HGB', 'NOTE'] }],
    ['those of a JSON list', steps("msg['l']", 'i', mapper('v', "msg['l'][i]['s']"), steps("msg.l[i].q", 'j', mapper('q', 'msg.l[i].q[j]'))), { v: ['A', 'B'], q: [1, 2, 3] }, { type: 'JSON', message: JSON_LIST }],
    ['none of a JSON list that is not there', steps("msg['zz']", 'i', mapper('v', "msg['zz'][i]['s']")), { v: [] }, { type: 'JSON', message: JSON_LIST }],
    ['those of XML elements', steps("msg['l']", 'i', mapper('v', "msg['l'][i]['s'].toString()"), steps("msg['l'][i]['q']", 'j', mapper('q', "msg['l'][i]['q'][j].toString()"))), { v: ['A', 'B'], q: ['1', '2', '3'] }, { type: 'XML', message: XML_LIST }],
    ['those of Delimited rows', steps("msg['row']", 'i', mapper('v', "msg['row'][i]['column2'].toString()")), { v: ['b', 'd'] }, { type: 'DELIMITED', message: 'a,b\nc,d' }],
  ])('put %s in the map', async (_what, step, expected, sample) => {
    expect(await mapped(step, sample)).toEqual(expected);
  });
});

describe('the Message Builder steps in a Mirth Iterator', () => {
  it.each<[string, Element, unknown, Sample?]>([
    ['a new segment each time', steps("msg['OBX']", 'i', builder("tmp['OBX'][i]['OBX.1']['OBX.1.1']", 'i + 1'), builder("tmp['OBX'][i]['OBX.3']['OBX.3.1']", CODE)), `${TEMPLATE}\rOBX|1||WBC\rOBX|2||HGB\rOBX|3||NOTE`],
    ['the segments of the template before new ones', steps("msg['OBX']", 'i', builder("tmp['OBX'][i]['OBX.3']['OBX.3.1']", CODE)), `${TEMPLATE}\rOBX|9||WBC^x\rNTE|1\rOBX|||HGB\rOBX|||NOTE`, { template: `${TEMPLATE}\rOBX|9||a^x\rNTE|1` }],
    ['a new repetition each time', steps("msg['OBX']", 'i', builder("tmp['PID']['PID.3'][i]['PID.3.1']", CODE)), `${TEMPLATE}||WBC~HGB~NOTE`],
    ['a repetition of a new segment', steps("msg['OBX']", 'i', builder("tmp['OBX'][i]['OBX.3']['OBX.3.1']", CODE), steps("msg['OBX'][i]['OBX.5']", 'j', builder("tmp['OBX'][i]['OBX.5'][j]['OBX.5.1']", "msg['OBX'][i]['OBX.5'][j]['OBX.5.1'].toString()"))), `${TEMPLATE}\rOBX|||WBC||4\rOBX|||HGB||13.5~14\rOBX|||NOTE||`],
    ['one field again and again', steps("msg['OBX']", 'i', builder("tmp['PID']['PID.5']['PID.5.1']", CODE)), `${TEMPLATE}||||NOTE`],
    ['objects and lists that JSON does not have yet', steps("msg['l']", 'i', builder("tmp['x']['o'][i]['p']['name']", "msg['l'][i]['s']")), { x: { o: [{ p: { name: 'A' } }, { p: { name: 'B' } }] } }, { type: 'JSON', message: JSON_LIST, template: '{}' }],
    ['XML elements that are not there yet', steps("msg['l']", 'i', builder("tmp['r'][i]['n']", "msg['l'][i]['s'].toString()"), builder("tmp['r'][i]['@k']", 'i')), { t: { r: [{ n: 'A', '@_k': '0' }, { n: 'B', '@_k': '1' }] } }, { type: 'XML', message: XML_LIST, template: '<t/>' }],
    ['new Delimited rows', steps("msg['row']", 'i', builder("tmp['row'][i]['column1']", "msg['row'][i]['column2'].toString()")), [{ column1: 'b', column2: 'y' }, { column1: 'd' }], { type: 'DELIMITED', message: 'a,b\nc,d', template: 'x,y' }],
  ])('set %s', async (_what, step, expected, sample) => {
    expect(await sent(step, sample)).toEqual(expected);
  });

  it('add a repetition beside its field, where Mirth puts it after the last field of the segment', async () => {
    const step = steps("msg['PID']['PID.3']", 'i', builder("tmp['PID']['PID.4'][i]['PID.4.1']", "msg['PID']['PID.3'][i]['PID.3.1'].toString()"));
    expect(await sent(step, { template: `${TEMPLATE}||||DOE` })).toBe(`${TEMPLATE}|||123~99|DOE`);
  });

  it('run beside a script, in the order they have in Mirth', async () => {
    const step = steps("msg['OBX']", 'i', script(`var code = msg['OBX'][i]['OBX.3']['OBX.3.1'].toString();\n$c('last', code + i); // the last one`), builder("tmp['PID']['PID.5']['PID.5.1']", "$('last')"));
    expect(await sent(step)).toBe(`${TEMPLATE}||||NOTE2`);
  });
});

describe('a Mirth Iterator step that fails the message in Mirth', () => {
  it.each<[string, Element, string, Sample?]>([
    ['goes through a field of a segment that is not there', steps("msg['OBX'][9]['OBX.5']", 'i', mapper('v', 'i')), 'The message has not all that'],
    ['goes through a list below a name that is not there', steps("msg['zz']['y']", 'i', mapper('v', 'i')), 'undefined', { type: 'JSON', message: '{}' }],
    ['has a default value that names what is not there', steps("msg['OBX']", 'i', mapper('v', "'x'", "msg['OBX'][i]['OBX.5'][1]['OBX.5.1'].toString()")), 'The message has not all that'],
    ['leaves a repetition out', steps("msg['OBX']", 'i', steps("msg['OBX'][i]['OBX.5']", 'j', builder("tmp['OBX'][j]['OBX.1'][i]['OBX.1.1']", "'x'"))), 'the field has too few repetitions before it', { template: TEMPLATE }],
    ['leaves a segment out', steps("msg['OBX']", 'i', builder("tmp['NTE'][i]['NTE.1']['NTE.1.1']", "'x'"), steps("msg['PID']['PID.3']", 'j', { ...builder("tmp['NTE'][j]['NTE.1']['NTE.1.1']", "'x'"), enabled: false }), script("delete tmp['NTE'];")), 'the message has too few NTE before it', { template: TEMPLATE }],
    ['does not say which of several segments', steps("msg['PID']['PID.3']", 'i', builder("tmp['OBX']['OBX.5'][i]['OBX.5.1']", "'x'")), 'the message has more than one OBX, and it does not say which', { template: HL7 }],
    ['sets a segment that is not there by a number', steps("msg['PID']['PID.3']", 'i', builder("tmp['OBX'][3]['OBX.5'][i]['OBX.5.1']", "'x'")), 'the message has no OBX[3]', { template: HL7 }],
    ['does not say which of several repetitions', steps("msg['OBX']", 'i', builder("tmp['OBX'][i]['OBX.5']['OBX.5.1']", "'x'")), 'the field repeats, and it does not say which repetition', { template: HL7 }],
    ['leaves a row out', steps("msg['row']", 'i', builder("tmp['row'][i]['column1']", "'x'"), script('i++;')), 'the message has too few rows before it', { type: 'DELIMITED', message: 'a\nb\nc\nd\ne', template: 'x' }],
    ['numbers the root of an XML message past the first', steps("msg['l']", 'i', builder("tmp[i]['n']", "msg['l'][i]['s'].toString()")), 'the message has no element with that number', { type: 'XML', message: XML_LIST, template: '<t/>' }],
    ['sets a repetition that is not there by a number', steps("msg['OBX']", 'i', builder("tmp['OBX'][i]['OBX.1'][0]['OBX.1.1']", "'x'")), 'the field has no repetition 1', { template: TEMPLATE }],
    ['sets a name of a list, which Mirth sends without it', steps("msg['l']", 'i', builder("tmp['x']['y']", "'v'")), 'what holds it is a list', { type: 'JSON', message: JSON_LIST, template: '{"x":[]}' }],
    ['sets a name of a text, which Mirth sends without it', steps("msg['l']", 'i', builder("tmp['x'][i]['y']", "'v'")), 'what is above it is no object', { type: 'JSON', message: JSON_LIST, template: '{"x":"text"}' }],
  ])('fails here when it %s', async (_what, step, why, sample) => {
    await expect(ran(step, sample)).rejects.toThrow(why);
  });
});

describe('a Mirth Iterator rule', () => {
  const code = (condition: string, ...values: readonly string[]): Element => rule(CODE, condition, ...values);
  const isNumber = rule("msg['OBX'][i]['OBX.2']['OBX.2.1'].toString()", 'EQUALS', "'NM'");
  const over = (options: { readonly all?: boolean; readonly early?: boolean }, ...children: readonly Element[]): Element => rules("msg['OBX']", 'i', options, ...children);

  it.each<[string, Element, boolean]>([
    ['one of them equals a value', over({}, code('EQUALS', "'X'", "'HGB'")), true],
    ['none of them equals a value', over({}, code('EQUALS', "'X'")), false],
    ['not all of them equal a value', over({ all: true }, code('EQUALS', "'WBC'", "'HGB'")), false],
    ['all of them equal a value', over({ all: true }, code('EQUALS', "'WBC'", "'HGB'", "'NOTE'")), true],
    ['one of them differs from all values', over({}, code('NOT_EQUAL', "'WBC'", "'HGB'")), true],
    ['not all of them have a value', over({ all: true }, rule(VALUE, 'EXISTS')), false],
    ['one of them has no value', over({}, rule(VALUE, 'NOT_EXIST')), true],
    ['one of them contains a text', over({}, code('CONTAINS', "'Z'", "'GB'")), true],
    ['not all of them lack a text', over({ all: true }, code('NOT_CONTAIN', "'GB'")), false],
    ['no single one matches both rules', over({}, isNumber, { ...code('EQUALS', "'NOTE'"), operator: 'AND' }), false],
    ['one of them matches one of the rules', over({}, isNumber, { ...code('EQUALS', "'NOTE'"), operator: 'OR' }), true],
    ['only a disabled rule matches', over({}, { ...isNumber, enabled: false }, { ...code('EQUALS', "'X'"), operator: 'OR' }), false],
    ['all of them must match and there is none', rules("msg['ZZZ']", 'i', { all: true }, rule("msg['ZZZ'][i]['ZZZ.1']['ZZZ.1.1'].toString()", 'EXISTS')), true],
    ['one of them must match and there is none', rules("msg['ZZZ']", 'i', {}, rule("msg['ZZZ'][i]['ZZZ.1']['ZZZ.1.1'].toString()", 'EXISTS')), false],
    ['it has no rules and one must match', over({}), false],
    ['it has no rules and all must match', over({ all: true }), true],
    ['a script matches one of them', over({}, scriptRule('return i == 1; // the second')), true],
    ['a script returns nothing', over({}, scriptRule('i;')), false],
    ['a repetition of one of them matches', over({}, rules("msg['OBX'][i]['OBX.5']", 'j', {}, rule("msg['OBX'][i]['OBX.5'][j]['OBX.5.1'].toString()", 'EQUALS', "'14'"))), true],
    ['no repetition of the one that matches does', over({}, code('EQUALS', "'WBC'"), { ...rules("msg['OBX'][i]['OBX.5']", 'j', { all: true }, rule("msg['OBX'][i]['OBX.5'][j]['OBX.5.1'].toString()", 'NOT_EQUAL', "'4'")), operator: 'AND' }), false],
  ])('says what Mirth says when %s', async (_what, element, expected) => {
    expect(await accepts(element)).toBe(expected);
  });

  // Mirth writes no parentheses around a comparison, so an `||` in the field or a value groups with the next comparison.
  it.each<[string, string, readonly string[], boolean]>([
    ['the field is the one or the other', `${CODE} || msg['OBX'][i]['OBX.3']['OBX.3.2'].toString()`, ["'WBC'", "'HGB'"], true],
    ['a value is the one or the other', CODE, ["'' || 'WBC'", "'HGB'"], true],
    ['the field in parentheses is the one or the other', `(${CODE} || msg['OBX'][i]['OBX.3']['OBX.3.2'].toString())`, ["'WBC'", "'HGB'"], false],
  ])('compares as Mirth does when %s', async (_what, field, values, expected) => {
    expect(await accepts(over({}, rule(field, 'NOT_EQUAL', ...values)), { message: `${MSH}\rOBX|1|NM|^WBC||4` })).toBe(expected);
  });

  it('runs its scripts for the rest too, unless it stops at the first that decides', async () => {
    const counting = scriptRule("$c('n', i); return i == 0;");
    const updates = async (early: boolean): Promise<unknown> => {
      const { rules: imported } = channelOf(convert({ rule: over({ early }, counting) })).filters[0]!;
      return (await run(compileFilterRulesToScript(imported), HL7, 'HL7V2')).mapUpdates.channelMap;
    };
    expect([await updates(true), await updates(false)]).toEqual([{ n: 0 }, { n: 2 }]);
  });

  it('fails the message when it reads a repetition that is not there', async () => {
    await expect(accepts(over({}, rule("msg['OBX'][i]['OBX.5'][1]['OBX.5.1'].toString()", 'EQUALS', "'x'")))).rejects.toThrow('The message has not all that');
  });

  it('of a destination reads what the source sends it', () => {
    const result = convert({ type: 'HL7V2' }, { rule: over({}, code('EXISTS')) });
    expect(reasons(result)).toEqual([]);
    expect(channelOf(result).filters).toMatchObject([{ metaDataId: 1, rules: [{ name: 'Any', type: 'JAVASCRIPT', script: expect.stringContaining("msg.getSegmentCount('OBX')") }] }]);
  });
});

describe('a Mirth Iterator that GalvaniGraph cannot run', () => {
  const step = 'its source transformer has the step "Each" (Iterator), which GalvaniGraph cannot run: ';
  it.each<[string, Element, string, string?]>([
    ['goes through one segment by its number', steps("msg['OBX'][1]", 'i'), "what it goes through is msg['OBX'][1], which is not the segments of a name or the repetitions of a field"],
    ['goes through components', steps("msg['PID']['PID.5']['PID.5.1']", 'i'), 'which is not the segments of a name or the repetitions of a field'],
    ['goes through something else than a message', steps("$('list')", 'i'), "what it goes through is $('list'), which is no part of msg or tmp"],
    ['goes through a list that a method makes', steps("msg['OBX'].children()", 'i'), 'which is not only a part of the message'],
    ['goes through nothing', steps('', 'i'), 'it does not say what it goes through'],
    ['goes through tmp without a template', steps("tmp['OBX']", 'i'), 'which is empty in Mirth without an outbound template'],
    ['goes through a message that is text', steps('msg', 'i'), 'the message has no lists here', 'RAW'],
    ['has no name for its variable', steps("msg['OBX']", 'a b'), 'its index variable "a b" is no name for a variable'],
    ['sets tmp without a template', steps("msg['OBX']", 'i', builder("tmp['OBX'][i]['OBX.3']['OBX.3.1']", CODE)), 'its target reads tmp, which is empty in Mirth without an outbound template'],
    ['sets a field of a message that is text', steps("$s", 'i', builder("msg['x']", "'v'")), 'what it goes through', 'RAW'],
    ['has the variable of the Iterator around it, which never ends in Mirth', steps("msg['OBX']", 'i', steps("msg['OBX'][i]['OBX.5']", 'i')), 'its step "Each" (Iterator): its index variable i is that of the Iterator around it too'],
    ['has a step with a function GalvaniGraph does not have', steps("msg['OBX']", 'i', mapper('v', 'DateUtil.now()')), 'its step "v" (Mapper): its mapping uses DateUtil'],
    ['sets the delimiters of a message', steps("msg['OBX']", 'i', builder("msg['MSH'][i]['MSH.2']", "'x'")), 'its step "Set" (Message Builder): its target is'],
    ['has a step of another type', steps("msg['OBX']", 'i', { className: 'plugins.xsltstep.XsltStep', name: 'Style', body: '' }), 'its step "Style" (XsltStep): GalvaniGraph has no such step'],
  ])('holds the channel when a step %s', (_what, element, why, type = 'HL7V2') => {
    const result = convert({ step: element, type });
    expect(channelOf(result).enabled).toBe(false);
    expect(reasons(result)).toEqual([expect.stringContaining(step)]);
    expect(reasons(result)[0]).toContain(why);
  });

  it.each([
    'msg', 'tmp', 'value', 'otherwise', 'levels', 'at', 'depth', 'key', 'next', 'matched', 'parent', 'String', 'Object', 'Array', 'Number', 'Error', 'RegExp', 'parseInt', '$c', 'channelMap',
  ])('holds the channel when the index variable is %s, which its scripts use', (name) => {
    const result = convert({ step: steps("msg['OBX']", name), rule: rules("msg['OBX']", name, {}) });
    expect(reasons(result)).toEqual([expect.stringContaining('source filter'), expect.stringContaining('source transformer')]);
    for (const why of reasons(result)) expect(why).toContain(`its index variable is ${name}, which has another meaning here`);
  });

  it.each<[string, Element, string]>([
    ['uses tmp', rules("tmp['OBX']", 'i', {}), 'reads tmp, which a filter does not have here'],
    ['compares XML', rules("msg['OBX']", 'i', {}, rule("msg['OBX'][i]['OBX.3']['OBX.3.1']", 'EXISTS')), 'its rule "Compare" (Rule Builder): its comparison uses'],
    ['compares nothing', rules("msg['OBX']", 'i', {}, rule('', 'EXISTS')), 'it has no field'],
    ['has an unknown condition', rules("msg['OBX']", 'i', {}, rule(CODE, 'MATCHES')), 'it has the unknown condition "MATCHES"'],
    ['has a rule of another type', rules("msg['OBX']", 'i', {}, { className: 'plugins.other.OtherRule', name: 'Odd', body: '' }), 'its rule "Odd" (OtherRule): GalvaniGraph has no such rule'],
  ])('holds the channel when a rule %s', (_what, element, why) => {
    const result = convert({ rule: element });
    expect(channelOf(result).enabled).toBe(false);
    expect(reasons(result)).toEqual([expect.stringMatching(/^its source filter has the rule "Any" \(Iterator\), which GalvaniGraph cannot run: /)]);
    expect(reasons(result)[0]).toContain(why);
  });

  it('names the destination of a rule, and does not hold the channel for one that is disabled in Mirth', () => {
    const bad = rules("tmp['OBX']", 'i', {});
    expect(reasons(convert({}, { rule: bad }))).toEqual([expect.stringContaining('the filter of "Out" has the rule "Any" (Iterator)')]);
    expect(reasons(convert({}, { rule: bad, enabled: false }))).toEqual([]);
    expect(reasons(convert({ rule: { ...bad, enabled: false } }))).toEqual([]);
  });

  it('fails every message until it is rewritten, and keeps its settings and those of all in it', async () => {
    const result = convert({
      step: steps("$('list')", 'i', { ...mapper('v', VALUE), enabled: false }, steps("msg['l']", 'j', script('a();\nb();'))),
      rule: rules('x', 'i', { all: true }, rule(CODE, 'EQUALS', "'A'", "'B'")),
    });
    const [failing] = channelOf(result).transformers[0]!.steps;
    expect(failing?.script).toContain([
      '// In Mirth:', "//   Goes through: $('list')", '//   Index variable: i', '//   "v" (Mapper), disabled', '//     Variable: v',
    ].join('\n'));
    expect(failing?.script).toContain(['//   "Each" (Iterator)', "//     Goes through: msg['l']", '//     Index variable: j', '//     "Own" (JavaScript)', '//       a();', '//       b();'].join('\n'));
    const { rules: imported } = channelOf(result).filters[0]!;
    expect(imported[0]?.script).toContain(["//   True when: every one matches", '//   "Compare" (Rule Builder)', `//     Field: ${CODE}`, '//     Condition: EQUALS', "//     Values: 'A', 'B'"].join('\n'));
    await expect(run(compileFilterRulesToScript(imported), HL7, 'HL7V2')).rejects.toThrow('Not imported from Mirth: the rule "Any" (Iterator)');
  });
});

describe('the script of a Mirth Iterator', () => {
  it('has no code from a name, whatever ends a line in it', async () => {
    const name = `a\nthrow 1;\r\u2028throw 2;\u2029throw 3;`;
    expect(await mapped(steps("msg['OBX']", 'i', { ...mapper('v', 'i'), name }))).toEqual({ v: [0, 1, 2] });
  });

  it('returns nothing where a script in it returns a value, so that the template is sent as in Mirth', async () => {
    const result = await ran(steps("msg['OBX']", 'i', script("$c('at', i); return 'x';")), { template: TEMPLATE });
    expect([result.returnValue, result.mapUpdates.channelMap]).toEqual([undefined, { at: 0 }]);
  });

  it('is part of the script of a response transformer', () => {
    const result = convert({}, { response: steps("msg['ERR']", 'i', mapper('errors', "msg['ERR'][i]['ERR.3']['ERR.3.1'].toString()")) });
    expect(reasons(result)).toEqual([]);
    expect(channelOf(result).destinations[0]?.responseTransformer).toContain("for (var i = 0; i < msg.getSegmentCount('ERR'); i++) {");
  });

  it('is looked through for what decides about the delivery only where someone wrote it', () => {
    const response = (text: string): Element => steps("msg['ERR']", 'i', script(text), builder("msg['ERR'][i]['ERR.3']['ERR.3.1']", "'x'"));
    expect(reasons(convert({}, { response: response('responseStatus = SENT;') }))).toEqual([expect.stringContaining('uses responseStatus')]);
    expect(reasons(convert({}, { response: response("$c('n', i);") }))).toEqual([]);
  });

  const own = (text: string): Element => steps("msg['OBX']", 'i', script(text), builder("tmp['OBX'][i]['OBX.3']['OBX.3.1']", CODE));
  it.each<[string, MirthConvertResult]>([
    ['a step', convert({ step: own("$c('n', 'x');"), template: TEMPLATE })],
    ['a step that a disabled Iterator in it has a script of', convert({ step: steps("msg['OBX']", 'i', { ...steps("msg['l']", 'j', script("msg['PID']")), enabled: false }) })],
    ['a step for the rows of a Delimited message', convert({ step: steps("msg['row']", 'i', builder("msg['row'][i]['column1']", "'x'")), type: 'DELIMITED' })],
    ['a rule', convert({ rule: rules("msg['OBX']", 'i', {}, rule("msg['OBX'][i]['OBX.5'][1]['OBX.5.1'].toString()", 'EXISTS')) })],
    ['a response transformer', convert({}, { response: steps("msg['ERR']", 'i', builder("msg['ERR'][i]['ERR.3']['ERR.3.1']", "'x'")) })],
  ])('is no draft when %s has nothing to convert', (_what, result) => {
    expect(result.holds).toEqual({});
    expect(scriptsOf(result).join('\n')).not.toContain('MIRTH DRAFT');
  });

  it.each<[string, MirthConvertResult]>([
    ['step', convert({ step: own("var a = msg['PID']['PID.3']['PID.3.1'].toString();"), template: TEMPLATE })],
    ['rule', convert({ rule: rules("msg['OBX']", 'i', {}, scriptRule("var a = msg['PID']['PID.3']['PID.3.1'].toString(); return a == i;")) })],
    ['response transformer', convert({}, { response: steps("msg['ERR']", 'i', script("var a = msg['PID']['PID.3']['PID.3.1'].toString();")) })],
  ])('is a draft when a script in a %s is converted, with the settings of all of it in Mirth', (_what, result) => {
    expect(Object.values(result.holds).flat()).toEqual([expect.stringContaining('drafts made from Mirth')]);
    const draft = scriptsOf(result).find((text) => text !== '') ?? '';
    expect(draft).toContain("var a = (msg.find('PID.3.1') ?? '').trim();");
    expect(draft).toMatch(/^\/\/ MIRTH DRAFT[^]*\n\/\/\| Goes through: msg\['(?:OBX|ERR)'\]\n\/\/\| Index variable: i\n[^]*\n\/\/\| +var a = msg\['PID'\]\['PID.3'\]\['PID.3.1'\].toString\(\);/m);
  });
});

describe('a script of Mirth beside an Iterator that counts with the same name', () => {
  const counting = "for (i = 0; i < 2; i++) { $c('n' + i, 'x'); }";

  it('has a variable of its own when the Iterator is off', async () => {
    const off = { ...steps("msg['OBX']", 'i', script("$c('at', i);")), enabled: false };
    expect(await mapped([off, script(counting)])).toEqual({ n0: 'x', n1: 'x' });
  });

  it('counts on where the Iterator stopped, as in Mirth', async () => {
    expect(await mapped([steps("msg['OBX']", 'i', script("$c('at', i);")), script("$c('after', i);")])).toEqual({ at: 2, after: 3 });
  });

  it('has a variable of its own in another rule of the filter', async () => {
    expect(await accepts([rules("msg['OBX']", 'i', {}, scriptRule('return i == 1;')), { ...scriptRule(`${counting} return true;`), operator: 'AND' }])).toBe(true);
  });
});

describe('a script of Mirth in an Iterator', () => {
  const read = "msg['OBX'][i]['OBX.5'][j]['OBX.5.1'].toString()";
  it.each<[string, Element, unknown, Sample?]>([
    ['reads the element of an XML message with its number', steps("msg['l']", 'i', steps("msg['l'][i]['q']", 'j', script("$c(i + '/' + j, msg['l'][i]['q'][j].toString());"))), { '0/0': '1', '1/0': '2', '1/1': '3' }, { type: 'XML', message: XML_LIST }],
    ['reads the row of a Delimited message with its number', steps("msg['row']", 'i', script("$c('r' + i, msg['row'][i]['column2'].toString());")), { r0: 'b', r1: 'd' }, { type: 'DELIMITED', message: 'a,b\nc,d' }],
    ['reads the entry of a JSON list with its number', steps("msg['l']", 'i', script("$c('r' + i, msg['l'][i]['s'] + '!');")), { r0: 'A!', r1: 'B!' }, { type: 'JSON', message: JSON_LIST }],
    ['reads the segment with its number', steps("msg['OBX']", 'i', script(`if (${CODE} == 'HGB') channelMap.put('at', i + 1);`)), { at: 2 }],
    ['reads by the numbers of two Iterators', steps("msg['OBX']", 'i', steps("msg['OBX'][i]['OBX.5']", 'j', script(`$c(i + '/' + j, ${read});`))), { '0/0': '4', '1/0': '13.5', '1/1': '14', '2/0': '' }],
    ['keeps a variable that Mirth made by itself from turn to turn', steps("msg['OBX']", 'i', script("if (i == 0) all = ''; all += msg['OBX'][i]['OBX.3']['OBX.3.1'].toString(); $c('all', all);")), { all: 'WBCHGBNOTE' }],
    ['skips a turn', steps("msg['OBX']", 'i', script('i++;'), mapper('v', 'i')), { v: [1, 3] }],
  ])('%s', async (_what, step, expected, sample) => {
    expect(await mapped(step, sample)).toEqual(expected);
  });

  it.each<[string, Element, boolean]>([
    ['one of them matches', scriptRule(`return ${VALUE} == '13.5';`), true],
    ['none of them matches', scriptRule(`return ${VALUE} == '99';`), false],
    ['it changes the number itself', scriptRule(`i++; return ${CODE} == 'HGB';`), true],
  ])('decides as a rule when %s', async (_what, element, expected) => {
    expect(await accepts(rules("msg['OBX']", 'i', {}, element))).toBe(expected);
  });
});
