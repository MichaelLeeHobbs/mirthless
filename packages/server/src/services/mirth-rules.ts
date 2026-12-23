// Mirth's Rule Builder rules (#832): a rule with fields where the two answer alike, else the script that does.

import type { ChannelExportEntry } from '@galvanigraph/core-models';
import { convertExpression, isConditional, type MessageViews } from './mirth-expression.js';
import { withTextHelpers } from './mirth-whole-text.js';
import { getNestedRecord, getString, stringEntries, stringList, toRecordList } from './mirth-xml.js';

type FilterRule = ChannelExportEntry['filters'][number]['rules'][number];
export type RuleFields = Pick<FilterRule, 'type' | 'script' | 'field' | 'condition' | 'values'>;

const CONDITIONS: Readonly<Record<string, string>> = {
  EXISTS: 'EXISTS', NOT_EXIST: 'NOT_EXISTS', EQUALS: 'EQUALS', NOT_EQUAL: 'NOT_EQUALS', CONTAINS: 'CONTAINS', NOT_CONTAIN: 'NOT_CONTAINS',
};

/** By `Equals` of a rule of Mirth before 3.5, as `Filter.migrate3_5_0` has them. */
const OLD_CONDITIONS: Readonly<Record<string, string>> = { 0: 'NOT_EQUAL', 1: 'EQUALS', 2: 'EXISTS', 3: 'NOT_EXIST', 4: 'CONTAINS', 5: 'NOT_CONTAIN' };

/** The field and the values are JavaScript. */
export interface BuilderSettings {
  readonly field: string;
  readonly condition: string;
  readonly values: readonly string[];
}

/** Before 3.5 they are in a map. */
function oldSettings(data: Record<string, unknown>): BuilderSettings {
  const settings = new Map(stringEntries(data));
  // Before 2.0 a rule could reject what it matches. Only its script says so, and Mirth keeps that one.
  if (settings.get('Accept') === '0') return { field: '', condition: '', values: [] };
  const list = toRecordList(data['entry']).find((entry) => stringList(entry)[0] === 'Values')?.['list'];
  return { field: settings.get('Field')?.trim() ?? '', condition: OLD_CONDITIONS[settings.get('Equals') ?? ''] ?? 'EXISTS', values: stringList(list) };
}

export function builderSettings(node: Record<string, unknown>): BuilderSettings {
  const data = getNestedRecord(node, 'data');
  if (data) return oldSettings(data);
  return { field: getString(node, 'field')?.trim() ?? '', condition: getString(node, 'condition') ?? '', values: stringList(node['values']) };
}

export function builderSettingsText({ field, condition, values }: BuilderSettings): string {
  return `Field: ${field}\nCondition: ${condition}\nValues: ${values.join(', ')}`;
}

/** Why the settings are no rule, in Mirth either. */
export function builderProblem({ field, condition }: BuilderSettings): string | null {
  if (field === '') return 'no field';
  return Object.hasOwn(CONDITIONS, condition) ? null : `the unknown condition "${condition}"`;
}

interface Comparisons {
  readonly tests: readonly string[];
  readonly join: '&&' | '||';
}

/** As in `RuleBuilderRule.getScript`. */
function comparisons({ field, condition, values }: BuilderSettings): Comparisons {
  const negated = condition.startsWith('NOT_');
  const join = negated ? '&&' : '||';
  if (condition === 'EXISTS' || condition === 'NOT_EXIST') return { tests: [`${field}.length ${negated ? '==' : '>'} 0`], join };
  const compared = values.length > 0 ? values : ['""'];
  if (condition === 'CONTAINS' || condition === 'NOT_CONTAIN') return { tests: compared.map((value) => `(${field}.indexOf(${value}) ${negated ? '==' : '!='} -1)`), join };
  return { tests: compared.map((value) => `${field} ${negated ? '!=' : '=='} ${value}`), join };
}

/** The condition as JavaScript, to be put in a script `withTextHelpers`, or why GalvaniGraph cannot run it. */
export function builderTest(settings: BuilderSettings, views: MessageViews): { readonly script: string } | string {
  const problem = builderProblem(settings);
  if (problem !== null) return `it has ${problem}`;
  const { tests, join } = comparisons(settings);
  const converted: string[] = [];
  // Mirth puts no parentheses around a comparison.
  const groups = tests.some(isConditional) ? [tests.join(` ${join} `)] : tests;
  for (const test of groups) {
    const result = convertExpression(test, { ...views, wholeText: true }, 'throw');
    if (result.kind === 'refused') return `its comparison ${result.why}`;
    if (result.kind !== 'text') converted.push(`(${result.script})`);
  }
  return { script: converted.join(` ${join} `) };
}

/** The header fields that HL7 lets have one value only, without subcomponents: a rule with fields reads one value, and a component whole. */
const ONE_VALUE = /^MSH\.(?:[12]|(?:[3-9]|1[013-7])\.\d+|12\.1)$/;

/** Null when it is not a header field compared with quoted text. */
function headerRule({ field, condition, values }: BuilderSettings, views: MessageViews): RuleFields | null {
  const read = convertExpression(field, views, 'throw');
  if (read.kind !== 'field' || views.msg.kind !== 'hl7' || !ONE_VALUE.test(read.path)) return null;
  const texts = values.flatMap((value) => {
    const converted = convertExpression(value, views);
    // Mirth compares with nothing at all then, which finds nothing.
    return converted.kind === 'text' && value.trim() !== '' ? [converted.text] : [];
  });
  if (texts.length < values.length) return null;
  const compared = texts.length > 0 ? texts : [''];
  return { type: 'RULE_BUILDER', script: null, field: read.path, condition: CONDITIONS[condition] ?? null, values: condition.includes('EXIST') ? [] : compared };
}

/** What makes the rule answer as in Mirth, or why GalvaniGraph cannot. */
export function convertBuilderRule(settings: BuilderSettings, views: MessageViews): RuleFields | { readonly script: string } | string {
  const test = builderTest(settings, views);
  if (typeof test === 'string') return test;
  const script = withTextHelpers(`if (${test.script}) {\n  return true;\n}\nreturn false;`);
  return headerRule(settings, views) ?? { script };
}
