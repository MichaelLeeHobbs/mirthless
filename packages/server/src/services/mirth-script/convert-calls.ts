// Calls: the map shortcuts, Mirth's own functions and classes with an equivalent, and methods of text.

import { formatDate } from '@galvanigraph/core-util';
import { tryCatch } from 'stderr-lib';
import { MAP_OBJECTS, MAP_SHORTCUTS, whyNotInMap } from '../mirth-expression.js';
import { singleQuoted } from '../mirth-expression-tokens.js';
import { boundValue } from './binding.js';
import type { Conversion } from './conversion.js';
import { mirths, plain } from './convert-member.js';
import type { Node } from './e4x-parser.js';
import { methodValue } from './convert-methods.js';
import { convertedReplacements } from './java-text.js';
import { nameOf, nodeAt, nodesAt } from './tree.js';
import { MAY_BE_JAVA, MAY_BE_READ, valuePart, type Note, type Value } from './values.js';

function call(name: string, parts: readonly Value[], more: Omit<Value, 'text' | 'notes'>, notes: readonly Note[] = []): Value {
  return { ...more, text: `${name}(${parts.map(({ text }) => text).join(', ')})`, notes: [...parts.flatMap((part) => part.notes), ...notes] };
}

const RESULT = "what a Mirth response is: $r(name) has { status, content } here, and statusCode and headers of an HTTP answer, which is another object";
const CATEGORY = 'the configuration map: a key has its category before it here, as in $cfg("category.key")';

/** For a map that is looked up by what is not quoted text: the names that Mirth's connectors put in it and a script writes out somewhere. */
function lookedUp(shortcut: string, key: Value, { context }: Conversion): readonly Note[] {
  if (key.literal !== undefined) return [];
  // Every name of $s but a few is Mirth's own, and '$' knows which of them its connectors set.
  const map = shortcut === '$s' ? '$' : shortcut;
  return [...context.quoted ?? []].filter((name) => whyNotInMap(map, name) !== null).map((about) => ({ id: 'lookedUp', about }));
}

function mapRead(shortcut: string, key: Value, node: Node, c: Conversion): Value {
  const name = key.literal;
  if (shortcut === '$r') return mirths(RESULT);
  if (shortcut === '$cfg' && name?.includes('.') !== true) return c.mark(node, CATEGORY);
  const notHere = name === undefined ? null : whyNotInMap(shortcut, name);
  if (notHere !== null) return c.mark(node, `${name}: ${notHere}`);
  const bare = `${shortcut}(${key.text})`;
  const missing = shortcut === '$' ? "''" : 'null';
  return { kind: 'java', text: `(${bare} ?? ${missing})`, bare, missing, notes: [...key.notes, ...lookedUp(shortcut, key, c)] };
}

function mapWrite(shortcut: string, key: Value, node: Node, c: Conversion): Value {
  if (['$', '$s', '$cfg'].includes(shortcut)) return c.mark(node, 'this map cannot be written to: use channelMap ($c)');
  const value = c.use(node, 'value');
  const about = `${shortcut}(${key.text})`;
  const notes: Note[] = [];
  if (MAY_BE_READ.has(value.kind)) notes.push({ id: 'xmlText', about });
  if (value.kind === 'number') notes.push({ id: 'number', about });
  return call(shortcut, [key, value], { kind: 'js' }, notes);
}

function mapCall(node: Node, shortcut: string, args: readonly Node[], c: Conversion): Value {
  const [key, value] = args;
  if (key === undefined || args.length > 2) return c.mark(node, 'a map is read with its key, and written with a key and a value');
  const name = c.use(key, 'text');
  return value === undefined ? mapRead(shortcut, name, node, c) : mapWrite(shortcut, name, value, c);
}

/** `channelMap.get(...)` and the like. */
function mapMethod(node: Node, shortcut: string, method: string, args: readonly Node[], c: Conversion): Value {
  if (method === 'get' && args.length === 1 || method === 'put' && args.length === 2) return mapCall(node, shortcut, args, c);
  const name = args[0] === undefined ? undefined : c.of(args[0]).literal;
  const notHere = name === undefined ? null : whyNotInMap(shortcut, name);
  if (notHere !== null) return c.mark(node, `${name ?? ''}: ${notHere}`);
  if (method !== 'containsKey' || args.length !== 1) return c.mark(node, `${method} of a map: a map is an object here, read and written with ${shortcut}(key) and ${shortcut}(key, value)`);
  if (shortcut === '$cfg') return c.mark(node, 'the names in this map are others here');
  const key = c.use(args[0]!, 'text');
  return { kind: 'boolean', text: `(${shortcut}(${key.text}) !== undefined)`, notes: [...key.notes, ...lookedUp(shortcut, key, c)] };
}

/** Why the helpers refuse a Java date pattern; null for one that says the same in both. */
function patternProblem(pattern: string): string | null {
  const read = tryCatch(() => formatDate(0, pattern, 'UTC'));
  return read.ok ? null : read.error.message;
}

interface DateCall {
  /** Which arguments are patterns, and in which order GalvaniGraph takes the arguments. */
  readonly patterns: readonly number[];
  readonly order: readonly number[];
  readonly name: string;
  readonly options?: string;
  readonly kind: 'java' | 'date';
}

const DATE_CALLS: Readonly<Record<string, DateCall>> = {
  getCurrentDate: { patterns: [0], order: [0], name: 'Dates.now', kind: 'java' },
  formatDate: { patterns: [0], order: [1, 0], name: 'Dates.format', kind: 'java' },
  getDate: { patterns: [0], order: [1, 0], name: 'Dates.parse', options: '{ ignoreRest: true }', kind: 'date' },
  convertDate: { patterns: [0, 1], order: [2, 0, 1], name: 'Dates.convert', options: '{ ignoreRest: true }', kind: 'java' },
};

function dateCall(node: Node, method: string, args: readonly Node[], c: Conversion): Value {
  const known = Object.hasOwn(DATE_CALLS, method) ? DATE_CALLS[method]! : null;
  if (known === null || args.length !== known.order.length) return c.mark(node, 'this use of DateUtil has no equivalent: see Dates');
  for (const at of known.patterns) {
    const pattern = c.of(args[at]!).literal;
    if (pattern === undefined) return c.mark(node, 'the date pattern is not written out, so whether it means the same here is not known: see Dates');
    const problem = patternProblem(pattern);
    if (problem !== null) return c.mark(node, `${pattern}: ${problem}`);
  }
  const parts = known.order.map((at) => c.use(args[at]!, method === 'formatDate' && at === 1 ? 'value' : 'text'));
  return call(known.name, known.options === undefined ? parts : [...parts, plain('js', known.options)], { kind: known.kind });
}

const NO_VALIDATE = 'validate with replacements that are not quoted text: use value || default, and replace';

/** Mirth's validate(value, default, replacements), which its Message Builder steps are made of. */
function validateCall(node: Node, args: readonly Node[], c: Conversion): Value {
  const [value, fallback, list] = args;
  if (value === undefined) return c.mark(node, NO_VALIDATE);
  const replacements = list === undefined ? [] : convertedReplacements(list, c);
  if (typeof replacements === 'string') return c.mark(node, replacements === '' ? NO_VALIDATE : `it ${replacements}`);
  const [text, other] = [c.use(value, 'text'), fallback === undefined ? null : c.use(fallback, 'text')];
  const read = MAY_BE_JAVA.has(c.of(value).kind) ? `String(${text.text} ?? '')` : text.text;
  const chosen = other === null || other.literal === '' ? read : `(${read} || ${other.text})`;
  return { kind: 'java', text: chosen + replacements.join(''), notes: [...text.notes, ...(other?.notes ?? [])] };
}

const CONVERSIONS: Readonly<Record<string, Value['kind']>> = {
  String: 'text', Number: 'number', parseInt: 'number', parseFloat: 'number', isNaN: 'boolean', isFinite: 'boolean',
  encodeURIComponent: 'text', decodeURIComponent: 'text', encodeURI: 'text', decodeURI: 'text', escape: 'text', unescape: 'text',
};

function argumentsText(node: Node, callee: string, args: readonly Value[], more: Omit<Value, 'text' | 'notes'>): Value {
  return node['optional'] === true ? plain('js', callee) : call(callee, args, more);
}

/** A function of the script gets to know what its parameters hold. */
function ownFunction(node: Node, name: string, args: readonly Node[], c: Conversion): Value | null {
  const variable = c.variables.find(nodeAt(node, 'callee')!);
  if (variable === undefined) return null;
  const parameters = variable.declaration ? nodesAt(variable.declaration, 'params') : [];
  const values = args.map((arg, at) => {
    const parameter = parameters[at]?.type === 'Identifier' ? c.variables.find(parameters[at]) : undefined;
    if (!parameter) return c.use(arg, 'keep');
    const value = boundValue(arg, null, c);
    c.variables.learn(parameter, value);
    return value;
  });
  return argumentsText(node, name, values, variable.declaration ? valuePart(variable.returns) : { kind: 'js' });
}

function namedCall(node: Node, name: string, args: readonly Node[], c: Conversion): Value {
  const own = ownFunction(node, name, args, c);
  if (own !== null) return own;
  if (Object.hasOwn(MAP_SHORTCUTS, name)) return mapCall(node, name, args, c);
  if (name === 'validate') return validateCall(node, args, c);
  const callee = c.of(nodeAt(node, 'callee')!);
  if (callee.kind === 'mirth') return mirths(callee.why ?? '');
  if (name === 'Boolean' && args.length === 1) return argumentsText(node, name, [c.use(args[0]!, 'test')], { kind: 'boolean' });
  if (Object.hasOwn(CONVERSIONS, name)) return argumentsText(node, name, args.map((arg) => c.use(arg, 'text')), { kind: CONVERSIONS[name]! });
  const result = argumentsText(node, name, args.map((arg) => c.use(arg, 'keep')), { kind: 'js' });
  return { ...result, notes: [...callee.notes, ...result.notes] };
}

const TEXT_OBJECTS: Readonly<Record<string, Value['kind']>> = { logger: 'js', Math: 'number' };

/** A method of one of Mirth's or JavaScript's own objects, or null for any other. */
function globalMethod(node: Node, object: string, method: string, args: readonly Node[], c: Conversion): Value | null {
  if (Object.hasOwn(MAP_OBJECTS, object)) return mapMethod(node, MAP_OBJECTS[object]!, method, args, c);
  if (object === 'DateUtil') return dateCall(node, method, args, c);
  if (object === 'UUIDGenerator') return method === 'getUUID' ? plain('java', 'newUUID()') : c.mark(node, 'use newUUID()');
  if (Object.hasOwn(TEXT_OBJECTS, object)) return call(`${object}.${method}`, args.map((arg) => c.use(arg, 'text')), { kind: TEXT_OBJECTS[object]! });
  if (object !== 'JSON') return null;
  const isWrite = method === 'stringify';
  return call(`JSON.${method}`, args.map((arg) => c.use(arg, isWrite ? 'keep' : 'text')), { kind: isWrite ? 'text' : 'js' });
}

export function callValue(node: Node, c: Conversion): Value {
  const callee = nodeAt(node, 'callee')!;
  const args = nodesAt(node, 'arguments');
  const name = nameOf(callee);
  if (name !== null) return namedCall(node, name, args, c);
  if (callee.type !== 'MemberExpression') return c.of(callee).kind === 'mirth' ? c.of(callee) : c.rebuild(node, 'keep');
  const object = nodeAt(callee, 'object')!;
  const property = nodeAt(callee, 'property')!;
  const method = callee['computed'] === true ? null : nameOf(property);
  const objectName = nameOf(object);
  if (objectName !== null && method !== null && c.variables.find(object) === undefined) {
    const known = globalMethod(node, objectName, method, args, c);
    if (known !== null) return known;
  }
  return methodValue({ node, object, method, args }, c);
}

export function newValue(node: Node, c: Conversion): Value {
  const callee = nodeAt(node, 'callee')!;
  const value = c.of(callee);
  if (value.kind === 'mirth') return mirths(value.why ?? '');
  const name = nameOf(callee);
  const isText = ['Date', 'String', 'Number', 'RegExp', 'Error'].includes(name ?? '');
  const built = c.rebuild(node, (child) => (child === callee ? 'value' : isText && c.of(child).kind !== 'date' ? 'text' : 'keep'));
  return { ...built, kind: name === 'Date' ? 'date' : 'js' };
}

export function quotedValue(text: string): Value {
  return { kind: 'text', text: singleQuoted(text), notes: [], literal: text };
}
