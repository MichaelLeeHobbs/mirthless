// Methods of a value: a field's, Java text's, and JavaScript's own.

import type { Conversion } from './conversion.js';
import { mirths } from './convert-member.js';
import type { Node } from './e4x-parser.js';
import { javaReplace, literalOfPattern } from './java-text.js';
import { countNotes, listAt } from './place.js';
import type { Kind, Note, Value } from './values.js';

export interface MethodCall {
  readonly node: Node;
  readonly object: Node;
  /** Null for `a['b']()`. */
  readonly method: string | null;
  readonly args: readonly Node[];
}

/** Those of JavaScript text that Rhino has too, with what they give. */
const TEXT_METHODS: Readonly<Record<string, Kind>> = {
  toString: 'text' as const, valueOf: 'text' as const, trim: 'text', toUpperCase: 'text', toLowerCase: 'text', substring: 'text', substr: 'text', slice: 'text', charAt: 'text', concat: 'text',
  replace: 'text', repeat: 'text', padStart: 'text', padEnd: 'text', normalize: 'text', trimStart: 'text', trimEnd: 'text',
  split: 'js', match: 'js', indexOf: 'number', lastIndexOf: 'number', search: 'number', charCodeAt: 'number', codePointAt: 'number', localeCompare: 'number',
  startsWith: 'boolean', endsWith: 'boolean', includes: 'boolean',
};
/** Those that E4X passes on to the text of a field. `replace` is one of XML's own, which changes the message. */
const FIELD_METHODS: ReadonlySet<string> = new Set([
  'trim', 'toUpperCase', 'toLowerCase', 'substring', 'substr', 'slice', 'charAt', 'split', 'match', 'indexOf', 'lastIndexOf', 'search', 'charCodeAt', 'startsWith', 'endsWith',
]);
/** Java's that are the same in JavaScript. */
const SAME_IN_JAVA: Readonly<Record<string, Kind>> = {
  toString: 'java' as const, trim: 'java', toUpperCase: 'java', toLowerCase: 'java', substring: 'java', concat: 'java', charAt: 'java',
  indexOf: 'number', lastIndexOf: 'number', startsWith: 'boolean', endsWith: 'boolean',
};
/** Of an array or object that a script put in a map, which Mirth gives back as it was. */
const OF_LISTS: ReadonlySet<string> = new Set(['push', 'pop', 'shift', 'unshift', 'join', 'forEach', 'map', 'filter', 'some', 'every', 'reduce', 'sort', 'reverse', 'splice', 'hasOwnProperty']);

function applied(object: string, method: string, args: readonly Value[], kind: Kind, notes: readonly Note[]): Value {
  return { kind, text: `${object}.${method}(${args.map(({ text }) => text).join(', ')})`, notes: [...notes, ...args.flatMap((arg) => arg.notes)] };
}

/** `equals` and the like of Java, which Rhino gives JavaScript text too. */
function comparison({ method, args }: MethodCall, object: string, notes: readonly Note[], c: Conversion): Value | null {
  if (method !== 'equals' && method !== 'equalsIgnoreCase' || args.length !== 1) return null;
  const other = c.use(args[0]!, 'text');
  const [left, right] = method === 'equals' ? [`${object}.toString()`, other.text] : [`${object}.toLowerCase()`, `String(${other.text}).toLowerCase()`];
  return { kind: 'boolean', text: `(${left} === ${right})`, notes: [...notes, ...other.notes] };
}

const NO_LENGTH = 'the length of what is no segment or repeated field by its name alone: count msg.segments or msg.repetitions';

function lengthOf(node: Node, value: Value, c: Conversion): Value {
  const place = c.place(value.reference!);
  const list = typeof place === 'string' ? null : listAt(place);
  if (list === null || typeof place === 'string') return c.mark(node, typeof place === 'string' ? place : NO_LENGTH);
  return { kind: 'number', text: `${list}.length`, notes: countNotes(place) };
}

function fieldMethod(call: MethodCall, value: Value, c: Conversion): Value {
  const { node, object, method, args } = call;
  if (value.kind === 'segment') return mirths(`${method ?? 'this'} of a segment that a variable holds: see its functions in the scripting pages`);
  if (method === 'length' && args.length === 0) return value.kind === 'xml' ? lengthOf(node, value, c) : c.mark(node, NO_LENGTH);
  const read = c.use(object, 'text');
  if (method === 'toString' && args.length === 0) return { ...read, kind: read.kind === 'marked' ? 'marked' : 'text' };
  if (method === null || !FIELD_METHODS.has(method)) return mirths(`${method ?? 'this'} of the XML of a field: read its text with msg.find, and change it with msg.set`);
  if (read.kind === 'marked') return read;
  return applied(read.text, method, args.map((arg) => c.use(arg, 'text')), TEXT_METHODS[method] ?? 'js', [...read.notes, { id: 'method', about: c.slice(object) }]);
}

/** `split` and `replace` of Java text, which are not JavaScript's of the same name. */
function javaPattern({ node, object, method, args }: MethodCall, text: string, value: Value, c: Conversion): Value | null {
  if (method === 'split' && args.length === 1) {
    const separator = literalOfPattern(c.of(args[0]!).literal ?? '');
    if (separator === null) return c.mark(node, 'Java splits at a regular expression: write it as a JavaScript one');
    return { kind: 'javas', text: `${text}.split(${JSON.stringify(separator)})`, notes: [...value.notes, { id: 'javaSplit', about: c.slice(node) }] };
  }
  if (method === 'replace' && args.length === 2) {
    const [from, to] = args.map((arg) => c.of(arg));
    if (from!.literal === undefined || to!.literal === undefined || to!.literal.includes('$')) return c.mark(node, 'Java replaces every place where the text is, and takes no regular expression here: use replaceAll');
    return applied(text, 'replaceAll', [from!, to!], 'java', value.notes);
  }
  if ((method !== 'replaceAll' && method !== 'replaceFirst') || args.length !== 2) return null;
  const replaced = javaReplace(method, args, c);
  return typeof replaced === 'string' ? { kind: 'java', text: `${text}${replaced}`, notes: value.notes } : c.mark(object === node ? object : node, replaced.why);
}

/** Java stops at a place that the text does not have. */
const OF_PLACES: ReadonlySet<string> = new Set(['substring', 'charAt']);

function sameInJava({ node, method, args }: MethodCall, text: string, kind: Kind, notes: readonly Note[], c: Conversion): Value {
  const more: readonly Note[] = OF_PLACES.has(method!) ? [{ id: 'javaPart', about: c.slice(node) }] : [];
  return applied(text, method!, args.map((arg) => c.use(arg, 'text')), kind, [...notes, ...more]);
}

function eitherMethod(call: MethodCall, value: Value, c: Conversion): Value {
  const { node, method } = call;
  const isField = value.kind === 'eitherField';
  const known = isField ? null : comparison(call, value.text, value.notes, c);
  if (known !== null) return known;
  if (method === null || !Object.hasOwn(SAME_IN_JAVA, method) || (isField && method !== 'toString' && !FIELD_METHODS.has(method))) {
    return c.mark(node, `${method ?? 'this'} of what is a value of a map or something else, which do not have the same functions in Mirth: write it with String(...) and JavaScript's`);
  }
  const kind = SAME_IN_JAVA[method]!;
  return sameInJava(call, value.text, kind === 'java' ? 'either' : kind, value.notes, c);
}

const OF_JAVA_TEXTS: Readonly<Record<string, Kind>> = { join: 'text' as const, pop: 'java', shift: 'java', slice: 'javas' };

function listMethod(call: MethodCall, c: Conversion): Value {
  const { node, method } = call;
  if (method === null || !Object.hasOwn(OF_JAVA_TEXTS, method)) return c.mark(node, `${method ?? 'this'} of a list of Java text, whose parts are no JavaScript text in Mirth: write it as a loop`);
  return rebuilt(call, c, 'text', OF_JAVA_TEXTS[method]!);
}

function javaMethod(call: MethodCall, value: Value, c: Conversion): Value {
  const { node, method, args } = call;
  // A value that is not there has no methods in Mirth either, so the script stops in both.
  const text = value.missing === 'null' ? value.bare ?? value.text : value.text;
  const known = comparison(call, text, value.notes, c) ?? javaPattern(call, text, value, c);
  if (known !== null) return known;
  if (method === 'length' && args.length === 0) return { kind: 'number', text: `${text}.length`, notes: value.notes };
  if (method === 'isEmpty' && args.length === 0) return { kind: 'boolean', text: `(${text}.length === 0)`, notes: value.notes };
  if (method === 'contains' && args.length === 1) return applied(text, 'includes', [c.use(args[0]!, 'text')], 'boolean', value.notes);
  if (method !== null && Object.hasOwn(SAME_IN_JAVA, method)) return sameInJava(call, text, SAME_IN_JAVA[method]!, value.notes, c);
  if (method !== null && OF_LISTS.has(method)) return applied(text, method, args.map((arg) => c.use(arg, 'keep')), method === 'join' ? 'text' : 'js', value.notes);
  return c.mark(node, `${method ?? 'this'} of a Java object: a value of a map is text, a number or an object here`);
}

function dateMethod({ node, method }: MethodCall, c: Conversion): Value {
  const isSame = method !== null && /^(?:[gs]et|toISOString$|toJSON$|valueOf$)/.test(method);
  if (!isSame) return c.mark(node, 'the text of a date looks different here: use Dates.format(date, pattern)');
  return { ...c.rebuild(node, 'text'), kind: method.startsWith('to') ? 'text' : 'number' };
}

/** The object of a method is used as it is, and not made text of. */
function rebuilt({ node, args }: MethodCall, c: Conversion, use: 'text' | 'keep', kind: Kind): Value {
  return { ...c.rebuild(node, (child) => (args.includes(child) ? use : 'value')), kind };
}

function textMethod(call: MethodCall, value: Value, c: Conversion): Value {
  const { node, method } = call;
  const known = comparison(call, value.text, value.notes, c);
  if (known !== null) return known;
  if (method === null || !Object.hasOwn(TEXT_METHODS, method)) return c.mark(node, `${method ?? 'this'} is no function of JavaScript text in Mirth`);
  return rebuilt(call, c, 'text', TEXT_METHODS[method]!);
}

export function methodValue(call: MethodCall, c: Conversion): Value {
  const value = c.of(call.object);
  switch (value.kind) {
    case 'mirth': return mirths(value.why ?? '');
    case 'xml': case 'read': case 'segment': return fieldMethod(call, value, c);
    case 'java': return javaMethod(call, value, c);
    case 'either': case 'eitherField': return eitherMethod(call, value, c);
    case 'javas': return listMethod(call, c);
    case 'date': return dateMethod(call, c);
    case 'text': return textMethod(call, value, c);
    case 'marked': return rebuilt(call, c, 'text', 'marked');
    default: return rebuilt(call, c, 'keep', call.method === 'join' || call.method === 'toString' || call.method === 'toFixed' ? 'text' : 'js');
  }
}
