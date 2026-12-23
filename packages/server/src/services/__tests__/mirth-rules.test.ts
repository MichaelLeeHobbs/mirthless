// Mirth's Rule Builder rules after import (#832). The expected answers are those of the script that Mirth's own
// RuleBuilderRule makes of the same rule, run in its Rhino, but where a test's name says otherwise (D-524).

import { readMirthDraft } from '@galvanigraph/core-models';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_EXECUTION_OPTIONS, VmSandboxExecutor, compileFilterRulesToScript, compileScript, createSandboxContext, parseForSandbox,
} from '@galvanigraph/engine';

vi.mock('../../lib/db.js', () => ({ db: {} }));
vi.mock('../../lib/event-emitter.js', () => ({ emitEvent: vi.fn() }));

import { CHANNEL_READER, channelOf, convertChannel, esc, transformer } from '../../../test/mirth-channel.js';
import type { MirthConvertResult } from '../mirth-import.service.js';

const MSH = 'MSH|^~\\&|LAB |SITE|||20261223||ORU^R01|7|P|2.5|||||||||A~B';
const ONE = `${MSH}\rPID|1||123^^^MRN~99^^^SSN|| DOE ^JOHN\rPV1|1|I|\rOBX|1|NM|WBC^Leukocytes||4||||||F`;
const TWO = `${ONE}\rOBX|2|NM|GLU||5||||||P`;

const at = (...names: readonly string[]): string => `msg${names.map((name) => `['${name}']`).join('')}.toString()`;
const CODE = at('OBX', 'OBX.3', 'OBX.3.1');

interface Rule {
  readonly field: string;
  readonly condition: string;
  readonly values?: readonly string[];
  readonly enabled?: boolean;
  readonly operator?: string;
}

function ruleXml({ field, condition, values = [], enabled = true, operator = 'NONE' }: Rule, position: number): string {
  const tag = 'com.mirth.connect.plugins.rulebuilder.RuleBuilderRule';
  return `<${tag} version="4.5.0"><name>Compare</name><sequenceNumber>${String(position)}</sequenceNumber><enabled>${String(enabled)}</enabled><operator>${operator}</operator>`
    + `<field>${esc(field)}</field><condition>${condition}</condition><values>${values.map((value) => `<string>${esc(value)}</string>`).join('')}</values></${tag}>`;
}

function convert(rules: readonly Rule[], type = 'HL7V2', settings = ''): MirthConvertResult {
  return convertChannel({ ...CHANNEL_READER, transformer: transformer(type, settings), rules: rules.map(ruleXml).join('') });
}

const imported = (result: MirthConvertResult): ReturnType<typeof channelOf>['filters'][number]['rules'] => channelOf(result).filters[0]!.rules;

async function answer(result: MirthConvertResult, message: string, type: string): Promise<unknown> {
  const script = compileFilterRulesToScript(imported(result));
  if (!script.ok) throw script.error;
  const compiled = await compileScript(script.value!);
  if (!compiled.ok) throw compiled.error;
  const context = createSandboxContext(parseForSandbox(message, type), message);
  const ran = await new VmSandboxExecutor().execute(compiled.value, context, DEFAULT_EXECUTION_OPTIONS);
  if (!ran.ok) throw ran.error;
  return ran.value.returnValue;
}

async function accepts(field: string, condition: string, values: readonly string[], message: string, type = 'HL7V2'): Promise<unknown> {
  const result = convert([{ field, condition, values }], type);
  expect(result.holds).toEqual({});
  expect(result.warnings.filter((w) => w.includes('Rule Builder') || w.includes('Mirth-only'))).toEqual([]);
  return await answer(result, message, type);
}

describe('a Mirth Rule Builder rule on a field that has one value', () => {
  it.each<[string, readonly string[], boolean]>([
    ['EQUALS', ["'WBC'"], true],
    ['EQUALS', ["'HGB'", "'WBC'"], true],
    ['EQUALS', ["'HGB'"], false],
    ['EQUALS', [], false],
    ['NOT_EQUAL', ["'HGB'", "'WBC'"], false],
    ['NOT_EQUAL', ["'HGB'"], true],
    ['CONTAINS', ["'HG'", "'WB'"], true],
    ['CONTAINS', ["'HG'"], false],
    ['CONTAINS', [], true],
    ['NOT_CONTAIN', ["'HG'", "'WB'"], false],
    ['NOT_CONTAIN', ["'HG'"], true],
    ['EXISTS', [], true],
    ['NOT_EXIST', [], false],
  ])('%s %j is %s', async (condition, values, expected) => {
    expect(await accepts(CODE, condition, values, ONE)).toBe(expected);
  });

  it.each<[string, string, string, readonly string[], boolean]>([
    ['a segment that is not there', at('ZZZ', 'ZZZ.1', 'ZZZ.1.1'), 'EXISTS', [], false],
    ['a segment that is not there, compared with nothing', at('ZZZ', 'ZZZ.1', 'ZZZ.1.1'), 'EQUALS', [], true],
    ['a field that is empty', at('OBX', 'OBX.4', 'OBX.4.1'), 'NOT_EXIST', [], true],
    ['spaces around it', at('PID', 'PID.5', 'PID.5.1'), 'EQUALS', ["'DOE'"], true],
    ['one of two repetitions', at('PID', 'PID.3', 'PID.3.5'), 'EXISTS', [], false],
    ['a value that is a map variable', at('PV1', 'PV1.2', 'PV1.2.1'), 'NOT_EQUAL', ["$('class')"], true],
    ['a value in upper case', `${at('PID', 'PID.5', 'PID.5.2')}.toLowerCase()`, 'EQUALS', ["'john'"], true],
  ])('reads %s', async (_what, field, condition, values, expected) => {
    expect(await accepts(field, condition, values, ONE)).toBe(expected);
  });
});

// Mirth compares the XML of all of them, `<OBX.3.1>WBC</OBX.3.1><OBX.3.1>GLU</OBX.3.1>`, which is equal to none of them.
describe('a Mirth Rule Builder rule on a field that has several values', () => {
  it.each<[string, readonly string[], boolean]>([
    ['EQUALS', ["'WBC'"], false],
    ['EQUALS', ["'WBC'", "'GLU'"], false],
    ['NOT_EQUAL', ["'WBC'"], true],
    ['CONTAINS', ["'GLU'"], true],
    ['CONTAINS', ["'HGB'"], false],
    ['CONTAINS', ["'OBX'"], true],
    ['NOT_CONTAIN', ["'GLU'"], false],
    ['NOT_CONTAIN', ["'HGB'"], true],
    ['EXISTS', [], true],
    ['NOT_EXIST', [], false],
  ])('%s %j is %s', async (condition, values, expected) => {
    expect(await accepts(CODE, condition, values, TWO)).toBe(expected);
  });

  const isText = async (field: string, text: string, message: string, type = 'HL7V2'): Promise<unknown> => await accepts(field, 'EQUALS', [`'${text}'`], message, type);

  it.each<[string, string, string, string]>([
    ['of two segments', CODE, '<OBX.3.1>WBC</OBX.3.1><OBX.3.1>GLU</OBX.3.1>', TWO],
    ['of two repetitions', at('PID', 'PID.3', 'PID.3.1'), '<PID.3.1>123</PID.3.1><PID.3.1>99</PID.3.1>', ONE],
    ['of which one has the component', at('OBX', 'OBX.3', 'OBX.3.2'), 'Leukocytes', TWO],
    ['of which one is an empty component', at('PID', 'PID.3', 'PID.3.4'), '<PID.3.4>MRN</PID.3.4><PID.3.4/>', `${MSH}\rPID|1||1^^^MRN~2^^^`],
    ['of which one is an empty repetition', at('PID', 'PID.3', 'PID.3.1'), 'A', `${MSH}\rPID|1||~A~`],
    ['of which one is a space', at('PID', 'PID.3', 'PID.3.1'), '<PID.3.1/><PID.3.1>A</PID.3.1>', `${MSH}\rPID|1|| ~A|`],
    ['with what XML writes otherwise', at('OBX', 'OBX.5', 'OBX.5.1'), '<OBX.5.1>&lt; 4</OBX.5.1><OBX.5.1>7 &gt; 5</OBX.5.1>', `${MSH}\rOBX|1|ST|A|| < 4\rOBX|2|ST|B||7 > 5`],
    ['of a component in parts', at('PID', 'PID.3', 'PID.3.1'), '<PID.3.1><PID.3.1.1>A</PID.3.1.1><PID.3.1.2>B</PID.3.1.2></PID.3.1>', `${MSH}\rPID|1||A&B^X`],
    ['of a part of a component', at('PID', 'PID.3', 'PID.3.1', 'PID.3.1.1'), '<PID.3.1.1>A</PID.3.1.1><PID.3.1.1>D</PID.3.1.1>', `${MSH}\rPID|1||A&B~C~D&E`],
    ['of a field of the header', at('MSH', 'MSH.18', 'MSH.18.1'), '', ONE],
    ['of a segment by its number', "msg['OBX'][1]['OBX.5']['OBX.5.1'].toString()", '<OBX.5.1>6</OBX.5.1><OBX.5.1>7</OBX.5.1>', `${ONE}\rOBX|2|NM|GLU||6~7`],
    ['of a part under a header without the escape character', at('PID', 'PID.3', 'PID.3.4', 'PID.3.4.1'), 'HOSP', 'MSH|^~&|LAB\rPID|1||123^^^HOSP&1.2&ISO'],
    ['of a component in parts of the header', at('MSH', 'MSH.12', 'MSH.12.2'), '<MSH.12.2><MSH.12.2.1>USA</MSH.12.2.1><MSH.12.2.2>United States</MSH.12.2.2></MSH.12.2>', `${MSH.split('|2.5|')[0]}|2.5^USA&United States`],
    ['of a repetition by its number', "msg['PID']['PID.3'][1]['PID.3.1'].toString()", '99', ONE],
    ['of a repetition by its number, after an empty one', "msg['OBX']['OBX.5'][1]['OBX.5.1'].toString()", '5', `${MSH}\rOBX|1|NM|A||\rOBX|2|NM|B||5`],
  ])('has the text Mirth has: %s', async (_what, field, text, message) => {
    expect(await isText(field, text, message)).toBe(true);
  });

  it.each<[string, string, string, string, string]>([
    ['XML elements', 'XML', at('l', 's'), '<s>A</s><s>B &amp; C</s><s/>', '<o><l><s>A</s></l><l><s> B &amp; C </s><s/></l></o>'],
    ['XML elements with an attribute', 'XML', at('s'), '<s k="1&quot;">A</s><s k="2"/>', '<o><s k="1&quot;">A</s><s k="2"/></o>'],
    ['one XML element', 'XML', at('s'), 'B & C', '<o><s k="1">B &amp; C</s></o>'],
    ['XML attributes', 'XML', at('s', '@k'), '12', '<o><s k="1"/><s k="2"/></o>'],
    ['the rows of a Delimited message', 'DELIMITED', at('row', 'column2'), '<column2>b &lt;</column2><column2>d</column2>', 'a, b < \nc,d\ne'],
    ['one row of a Delimited message', 'DELIMITED', at('row', 'column1'), 'a', 'a,b'],
    ['a row by its number', 'DELIMITED', "msg['row'][1]['column1'].toString()", 'c', 'a,b\nc,d'],
  ])('has the text Mirth has: %s', async (_what, type, field, text, message) => {
    expect(await isText(field, text.replace(/'/g, "\\'"), message, type)).toBe(true);
  });

  const UNDIVIDED = '<serializationProperties><handleSubcomponents>false</handleSubcomponents></serializationProperties>';

  it.each<[string, string, string]>([
    ['one', 'H&P', 'OBX|1|TX|N||H&P'],
    ['several', '<OBX.5.1>H&amp;P</OBX.5.1><OBX.5.1>X</OBX.5.1>', 'OBX|1|TX|N||H&P~X'],
  ])('leaves the parts of a component together when Mirth does: %s', async (_what, text, segment) => {
    const rule = { field: at('OBX', 'OBX.5', 'OBX.5.1'), condition: 'EQUALS', values: [`'${text}'`] };
    expect(await answer(convert([rule], 'HL7V2', UNDIVIDED), `${MSH}\r${segment}`, 'HL7V2')).toBe(true);
    expect(await answer(convert([rule]), `${MSH}\r${segment}`, 'HL7V2')).toBe(false);
  });

  it('holds the channel for a part of a component that Mirth leaves together', () => {
    const result = convert([{ field: at('OBX', 'OBX.3', 'OBX.3.2', 'OBX.3.2.1'), condition: 'EXISTS' }], 'HL7V2', UNDIVIDED);
    expect(Object.values(result.holds).flat().join()).toContain('a part of a component, which this Mirth channel does not take apart');
  });

  it('fails the message for an XML element with elements in it, whose XML Mirth would compare', async () => {
    await expect(accepts(at('l'), 'EXISTS', [], '<o><l><s>A</s></l></o>', 'XML')).rejects.toThrow('The element l has elements in it and no text of its own');
  });
});

describe('the Rule Builder rules of a Mirth filter', () => {
  it('fail the message when one names a segment that is not there by its number, as in Mirth', async () => {
    await expect(accepts("msg['OBX'][3]['OBX.3']['OBX.3.1'].toString()", 'EXISTS', [], ONE)).rejects.toThrow('The message has not all that');
  });

  it('are joined by their operators', async () => {
    const rules = (operator: string): readonly Rule[] => [
      { field: CODE, condition: 'EQUALS', values: ["'WBC'"] }, { field: at('PV1', 'PV1.2', 'PV1.2.1'), condition: 'EQUALS', values: ["'O'"], operator },
    ];
    expect(await answer(convert(rules('AND')), ONE, 'HL7V2')).toBe(false);
    expect(await answer(convert(rules('OR')), ONE, 'HL7V2')).toBe(true);
  });

  it('read a JSON message', async () => {
    expect(await accepts("msg['order']['status']", 'EQUALS', ["'final'"], '{"order":{"status":"final"}}', 'JSON')).toBe(true);
    expect(await accepts("msg['order']['codes']", 'EXISTS', [], '{"order":{"codes":[]}}', 'JSON')).toBe(false);
  });

  it.each([
    ['MSH.9.1', at('MSH', 'MSH.9', 'MSH.9.1'), 'EQUALS', ["'ORU'"], true],
    ['MSH.3.1', at('MSH', 'MSH.3', 'MSH.3.1'), 'EQUALS', ["'LAB'"], true],
  ])('stay rules with fields for %s, which has one value', async (path, field, condition, values, expected) => {
    expect(imported(convert([{ field, condition, values }]))[0]).toMatchObject({ type: 'RULE_BUILDER', field: path, script: null });
    expect(await accepts(field, condition, values, ONE)).toBe(expected);
  });

  it.each([
    ['a field that repeats there', at('MSH', 'MSH.21', 'MSH.21.1'), "'A'"],
    ['a part of a component without parts', at('MSH', 'MSH.9', 'MSH.9.1', 'MSH.9.1.1'), "'ORU'"],
  ])('of the header are scripts for %s', async (_what, field, value) => {
    expect(imported(convert([{ field, condition: 'EQUALS', values: [value] }]))[0]).toMatchObject({ type: 'JAVASCRIPT', field: null });
    expect(await accepts(field, 'EQUALS', [value], ONE)).toBe(false);
  });

  it.each<[string, readonly string[], boolean]>([
    ['CONTAINS', ["'ADT'", ' '], false],
    ['NOT_CONTAIN', [' '], true],
  ])('of the header compare with nothing for a blank value: %s %j', async (condition, values, expected) => {
    expect(await accepts(at('MSH', 'MSH.9', 'MSH.9.1'), condition, values, ONE)).toBe(expected);
  });

  it.each<[string, Rule, string]>([
    ['a whole field', { field: at('MSH', 'MSH.9'), condition: 'CONTAINS', values: ["'ORU'"] }, 'which is not one value of an HL7 message'],
    ['a field as XML, which has no length', { field: "msg['MSH']['MSH.9']['MSH.9.1']", condition: 'EXISTS' }, 'Mirth reads its text only with toString()'],
    ['a value nobody put in quotes', { field: CODE, condition: 'EQUALS', values: ['WBC'] }, 'uses WBC, which GalvaniGraph does not have or cannot check'],
    ['a function of a code template', { field: `clean(${CODE})`, condition: 'EXISTS' }, 'uses clean, which'],
    ['the outbound message', { field: "tmp['OBX']['OBX.3']['OBX.3.1'].toString()", condition: 'EXISTS' }, 'reads tmp, which a filter does not have here'],
  ])('hold the channel for %s', (_what, rule, why) => {
    const result = convert([rule]);
    expect(channelOf(result).enabled).toBe(false);
    const reasons = Object.values(result.holds).flat();
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('its source filter has the rule "Compare" (Rule Builder), which GalvaniGraph cannot run: its comparison ');
    expect(reasons[0]).toContain(why);
    expect(result.warnings.filter((w) => w.includes('Mirth-only'))).toEqual([]);
    const [first] = imported(result);
    expect(first).toMatchObject({ type: 'JAVASCRIPT', field: null });
    expect(first?.script).toContain([`//   Field: ${rule.field}`, `//   Condition: ${rule.condition}`, `//   Values: ${(rule.values ?? []).join(', ')}`].join('\n'));
  });

  it('do not hold the channel for one that is disabled', () => {
    const result = convert([{ field: 'other()', condition: 'EXISTS', enabled: false }]);
    expect(result.holds).toEqual({});
    expect(imported(result)[0]?.script).toContain('throw new Error');
  });

  it('in an Iterator read a field with several repetitions as Mirth does', async () => {
    const child = ruleXml({ field: "msg['OBX'][i]['OBX.5']['OBX.5.1'].toString()", condition: 'EQUALS', values: ["'6'"] }, 0);
    const iterator = '<com.mirth.connect.model.IteratorRule version="4.5.0"><name>Any</name><sequenceNumber>0</sequenceNumber><enabled>true</enabled><operator>NONE</operator><properties version="4.5.0">'
      + `<target>msg['OBX']</target><indexVariable>i</indexVariable><prefixSubstitutions/><children>${child}</children><intersectIterations>false</intersectIterations><breakEarly>true</breakEarly></properties></com.mirth.connect.model.IteratorRule>`;
    const result = convertChannel({ ...CHANNEL_READER, transformer: transformer('HL7V2'), rules: iterator });
    expect(result.holds).toEqual({});
    expect(await answer(result, `${MSH}\rOBX|1|NM|A||6~7`, 'HL7V2')).toBe(false);
    expect(await answer(result, `${MSH}\rOBX|1|NM|A||6~7\rOBX|2|NM|B||6`, 'HL7V2')).toBe(true);
  });
});

describe('a filter with a Rule Builder rule and a script of Mirth', () => {
  const SCRIPT = "return msg['MSH']['MSH.10']['MSH.10.1'].toString() == '7';";
  const RULE: Rule = { field: CODE, condition: 'EQUALS', values: ["'WBC'"] };
  const script = '<com.mirth.connect.plugins.javascriptrule.JavaScriptRule version="4.5.0"><name>Own</name><sequenceNumber>1</sequenceNumber><enabled>true</enabled>'
    + `<operator>AND</operator><script>${esc(SCRIPT)}</script></com.mirth.connect.plugins.javascriptrule.JavaScriptRule>`;

  it('has a draft of the script only, for the rule runs as it is', () => {
    const [rule, own] = imported(convertChannel({ ...CHANNEL_READER, transformer: transformer('HL7V2'), rules: ruleXml(RULE, 0) + script }));
    expect(rule?.script).toBe(imported(convert([RULE]))[0]?.script);
    expect(readMirthDraft(rule?.script ?? '')).toBeNull();
    expect(readMirthDraft(own?.script ?? '')?.original).toBe(SCRIPT);
  });
});

describe('a Rule Builder rule of Mirth before 3.5, whose settings are in a map', () => {
  const old = (equals: string, extra = ''): MirthConvertResult => {
    const entry = (key: string, value: string): string => `<entry><string>${key}</string>${value}</entry>`;
    const rule = `<rule><sequenceNumber>0</sequenceNumber><name>Old</name><data class="map">${entry('Name', '<string>Old</string>')}${entry('Field', `<string>${CODE}</string>`)}`
      + `${entry('Equals', `<string>${equals}</string>`)}${entry('Values', "<list><string>'WBC'</string><string>'HGB'</string></list>")}${extra}</data>`
      + '<type>Rule Builder</type><script>return false; // made by Mirth</script><operator>NONE</operator></rule>';
    return convertChannel({ ...CHANNEL_READER, transformer: transformer('HL7V2'), filter: `<rules>${rule}</rules>` });
  };

  it.each([['0', false], ['1', true], ['2', true], ['3', false], ['4', true], ['5', false], ['9', true]])('takes the condition %s', async (equals, expected) => {
    const result = old(equals);
    expect(result.holds).toEqual({});
    expect(await answer(result, ONE, 'HL7V2')).toBe(expected);
  });

  it('keeps the script of one that rejects what it matches, as Mirth does', () => {
    expect(imported(old('1', '<entry><string>Accept</string><string>0</string></entry>'))[0]).toMatchObject({ type: 'JAVASCRIPT', script: 'return false; // made by Mirth' });
  });
});
