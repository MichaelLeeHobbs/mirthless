// Mirth's Iterator steps and rules (#800), each as one script with a loop (D-523): the same as `IteratorProperties.getScript` makes of what is in it.

import { putInMap } from '@galvanigraph/engine';
import { convertExpression, convertList, isConditional, isKnownName, type IteratedList, type MessageViews } from './mirth-expression.js';
import { childElements, linesAfter, ruleType, stepType, type ScriptElement } from './mirth-elements.js';
import { mapperValue, settingsText, stepScript } from './mirth-mapper.js';
import { convertMessageBuilder, type BuilderContext } from './mirth-message-builder.js';
import { RULE_BUILDER_CONDITION, ruleComparisons } from './mirth-rules.js';
import { getBoolean, getNestedRecord, getString, stringList } from './mirth-xml.js';

/** The names that the scripts of an import have of their own. */
const TAKEN: ReadonlySet<string> = new Set([
  'msg', 'tmp', 'value', 'otherwise', 'levels', 'at', 'depth', 'key', 'next', 'matched', 'parent', 'String', 'Object', 'Array', 'Number', 'Error', 'RegExp',
]);

interface Child {
  readonly element: ScriptElement;
  readonly views: MessageViews;
}

/** What is still to be written, the next one last. */
type Pending = Array<string | Child>;

function reversed<T>(list: readonly T[]): T[] {
  return [...list].reverse();
}

interface OpenLoop {
  readonly start: string;
  /** Those that run in Mirth. */
  readonly children: readonly Child[];
}

/** A script that someone wrote, and the step or rule it is of. */
export interface OwnScript {
  readonly node: Record<string, unknown>;
  readonly script: string;
}

/** What runs here in its place. */
export type ScriptOf = (own: OwnScript) => string;

export const TYPE_NAMES: Readonly<Record<string, string>> = { MAPPER: 'Mapper', MESSAGE_BUILDER: 'Message Builder', ITERATOR: 'Iterator', JAVASCRIPT: 'JavaScript', RULE_BUILDER: 'Rule Builder' };

function label({ className, node }: ScriptElement, type: string): string {
  return `"${getString(node, 'name') ?? ''}" (${TYPE_NAMES[type] ?? className ?? type})`;
}

function isEnabled({ node }: ScriptElement): boolean {
  return getBoolean(node, 'enabled', true);
}

function variableProblem(variable: string, views: MessageViews): string | null {
  if (!/^[A-Za-z_$][\w$]*$/.test(variable)) return `its index variable "${variable}" is no name for a variable`;
  if (TAKEN.has(variable) || isKnownName(variable)) return `its index variable is ${variable}, which has another meaning here`;
  return views.loops?.some((loop) => loop.variable === variable) === true ? `its index variable ${variable} is that of the Iterator around it too` : null;
}

function loopStart({ loop: { variable }, count, failsWhen, error }: IteratedList): string {
  const guard = failsWhen.length === 0 ? '' : `if (${failsWhen.join(' || ')}) ${error}\n`;
  return `${guard}for (var ${variable} = 0; ${variable} < ${count}; ${variable}++) {`;
}

function openLoop(node: Record<string, unknown>, views: MessageViews): OpenLoop | string {
  const properties = getNestedRecord(node, 'properties') ?? {};
  const variable = getString(properties, 'indexVariable')?.trim() ?? '';
  const problem = variableProblem(variable, views);
  if (problem !== null) return problem;
  const target = getString(properties, 'target')?.trim() ?? '';
  if (target === '') return 'it does not say what it goes through';
  const list = convertList(target, variable, views);
  if (typeof list === 'string') return `what it goes through ${list}`;
  const inner = { ...views, loops: [...(views.loops ?? []), list.loop] };
  return { start: loopStart(list), children: childElements(node).filter(isEnabled).map((element) => ({ element, views: inner })) };
}

/** The steps of an Iterator in the parts Mirth has them in: the lists before the loop, and what puts them in a map after it. */
interface StepParts {
  readonly before: Set<string>;
  readonly body: string[];
  readonly after: Set<string>;
}

/** Mirth gathers the values of a Mapper step in a list, which the map gets once the loop has ended. */
function mapperInLoop(node: Record<string, unknown>, views: MessageViews, { before, body, after }: StepParts): string | null {
  const mapper = mapperValue(node, views);
  if (typeof mapper === 'string') return mapper;
  const { variable, map, value } = mapper;
  const list = `_${variable.replace(/[^\w$]/g, '') || '_'}`;
  before.add(`var ${list} = [];`);
  body.push(stepScript(value, `${list}.push(value);`, 'empty'));
  after.add(`{\n  const value = ${list};\n  ${putInMap(map, variable)}\n}`);
  return null;
}

function stepInLoop({ element, views }: Child, type: string, context: BuilderContext & { readonly scriptOf: ScriptOf }, parts: StepParts): string | null {
  const { node } = element;
  if (type === 'MAPPER') return mapperInLoop(node, views, parts);
  if (type === 'JAVASCRIPT') { parts.body.push(context.scriptOf({ node, script: getString(node, 'script') ?? '' })); return null; }
  if (type !== 'MESSAGE_BUILDER') return 'GalvaniGraph has no such step';
  const made = convertMessageBuilder(node, { ...context, views, name: getString(node, 'name') ?? '', asScript: true });
  if (typeof made === 'string') return made;
  parts.body.push(made.script ?? '');
  return null;
}

/** The script of an Iterator step, or why GalvaniGraph cannot run it. */
export function iteratorStepScript(node: Record<string, unknown>, context: BuilderContext, scriptOf: ScriptOf): { readonly script: string } | string {
  const parts: StepParts = { before: new Set(), body: [], after: new Set() };
  const outer = openLoop(node, context.views);
  if (typeof outer === 'string') return outer;
  const pending: Pending = ['}', ...reversed(outer.children), outer.start];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (typeof next === 'string') { parts.body.push(next); continue; }
    const type = stepType(next.element);
    const what = label(next.element, type);
    const loop = type === 'ITERATOR' ? openLoop(next.element.node, next.views) : null;
    parts.body.push(linesAfter('// ', what));
    const why = typeof loop === 'string' ? loop : loop === null ? stepInLoop(next, type, { ...context, scriptOf }, parts) : null;
    if (why !== null) return `its step ${what}: ${why}`;
    if (loop !== null && typeof loop !== 'string') pending.push('}', ...reversed(loop.children), loop.start);
  }
  return { script: [...parts.before, ...parts.body, ...parts.after].join('\n') };
}

function ruleBuilderTest(node: Record<string, unknown>, views: MessageViews): { readonly script: string } | string {
  const field = getString(node, 'field')?.trim() ?? '';
  const condition = getString(node, 'condition') ?? '';
  if (field === '') return 'it has no field';
  if (!Object.hasOwn(RULE_BUILDER_CONDITION, condition)) return `it has the unknown condition "${condition}"`;
  const { tests, join } = ruleComparisons(field, condition, stringList(node['values']));
  const converted: string[] = [];
  // Mirth puts no parentheses around a comparison.
  const groups = tests.some(isConditional) ? [tests.join(` ${join} `)] : tests;
  for (const test of groups) {
    const result = convertExpression(test, views, 'throw');
    if (result.kind === 'refused') return `its comparison ${result.why}`;
    if (result.kind !== 'text') converted.push(`(${result.script})`);
  }
  return { script: converted.join(` ${join} `) };
}

function ruleTest({ element: { node }, views }: Child, type: string, scriptOf: ScriptOf): { readonly script: string } | string {
  if (type === 'JAVASCRIPT') return { script: `(function () {\n${scriptOf({ node, script: getString(node, 'script') ?? '' })}\n})() == true` };
  if (type === 'RULE_BUILDER') return ruleBuilderTest(node, views);
  return 'GalvaniGraph has no such rule';
}

/** The operator of the first rule means nothing, and Mirth takes any but AND as OR. */
function joined(children: readonly Child[]): Pending {
  return children.flatMap((child, at) => (at === 0 ? [child] : [getString(child.element.node, 'operator') === 'AND' ? '&&' : '||', child]));
}

/** The body of the function that an Iterator rule is, in the order it is written. */
function ruleBody(node: Record<string, unknown>, views: MessageViews): Pending | string {
  const loop = openLoop(node, views);
  if (typeof loop === 'string') return loop;
  const properties = getNestedRecord(node, 'properties') ?? {};
  const mustAll = getBoolean(properties, 'intersectIterations', false);
  const stop = getBoolean(properties, 'breakEarly', true) ? ' break;' : '';
  const test = loop.children.length === 0 ? [] : [
    mustAll ? 'if (!(' : 'if (', ...joined(loop.children), `${mustAll ? '))' : ')'} { matched = ${String(!mustAll)};${stop} }`,
  ];
  return [`let matched = ${String(mustAll)};`, loop.start, ...test, '}', 'return matched;'];
}

/** The script of an Iterator rule, or why GalvaniGraph cannot run it. */
export function iteratorRuleScript(node: Record<string, unknown>, views: MessageViews, scriptOf: ScriptOf): { readonly script: string } | string {
  const written: string[] = [];
  const outer = ruleBody(node, views);
  if (typeof outer === 'string') return outer;
  const pending: Pending = reversed(outer);
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (typeof next === 'string') { written.push(next); continue; }
    const type = ruleType(next.element);
    const what = label(next.element, type);
    const test = type === 'ITERATOR' ? ruleBody(next.element.node, next.views) : ruleTest(next, type, scriptOf);
    if (typeof test === 'string') return `its rule ${what}: ${test}`;
    written.push(linesAfter('// ', what));
    if ('script' in test) written.push(`(${test.script})`);
    else pending.push('})() == true)', ...reversed(test), '((function () {');
  }
  return { script: written.join('\n') };
}

interface Below {
  readonly element: ScriptElement;
  readonly depth: number;
}

/** All that is in an Iterator, however deep, in the order it runs. */
function elementsBelow(node: Record<string, unknown>, childrenOf = childElements): readonly Below[] {
  const found: Below[] = [];
  const pending: Below[] = reversed(childrenOf(node).map((element) => ({ element, depth: 1 })));
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { depth } = next;
    found.push(next);
    pending.push(...reversed(childrenOf(next.element.node).map((element) => ({ element, depth: depth + 1 }))));
  }
  return found;
}

/** The scripts someone wrote that run in it, in their order. */
export function ownScripts(iterator: Record<string, unknown>): readonly OwnScript[] {
  return elementsBelow(iterator, (parent) => childElements(parent).filter(isEnabled))
    .flatMap(({ element: { className, node } }) => (className?.startsWith('JavaScript') === true ? [{ node, script: getString(node, 'script') ?? '' }] : []));
}

/** The variables that it and those in it count with. */
export function indexVariables(iterator: Record<string, unknown>): readonly string[] {
  return [iterator, ...elementsBelow(iterator).map(({ element }) => element.node)]
    .flatMap((node) => getString(getNestedRecord(node, 'properties') ?? {}, 'indexVariable')?.trim() ?? []);
}

function iteratorSettings(node: Record<string, unknown>): string {
  const properties = getNestedRecord(node, 'properties') ?? {};
  const all = getString(properties, 'intersectIterations');
  return [
    `Goes through: ${getString(properties, 'target') ?? ''}`, `Index variable: ${getString(properties, 'indexVariable') ?? ''}`,
    ...(all === null ? [] : [`True when: ${all === 'true' ? 'every' : 'any'} one matches`]),
  ].join('\n');
}

function settingsOf(element: ScriptElement, type: string): string {
  const { node } = element;
  if (type === 'MAPPER' || type === 'MESSAGE_BUILDER') return settingsText(node, type);
  if (type === 'ITERATOR') return iteratorSettings(node);
  if (type === 'RULE_BUILDER') return `Field: ${getString(node, 'field') ?? ''}\nCondition: ${getString(node, 'condition') ?? ''}\nValues: ${stringList(node['values']).join(', ')}`;
  return getString(node, 'script') ?? '';
}

/** Mirth's own settings of an Iterator and all in it, for the comment that keeps those of one that cannot run here. */
export function iteratorSettingsText(node: Record<string, unknown>, typeOf: (element: ScriptElement) => string): string {
  const below = elementsBelow(node).map(({ element, depth }) => {
    const type = typeOf(element);
    const operator = getString(element.node, 'operator');
    const title = `${operator === null ? '' : `${operator} `}${label(element, type)}${isEnabled(element) ? '' : ', disabled'}`;
    return linesAfter('  '.repeat(depth - 1), `${title}\n${linesAfter('  ', settingsOf(element, type))}`);
  });
  return [iteratorSettings(node), ...below].join('\n');
}
