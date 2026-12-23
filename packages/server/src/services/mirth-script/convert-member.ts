// Names, and what follows a dot or stands in brackets.

import type { Conversion } from './conversion.js';
import type { Node } from './e4x-parser.js';
import { isSameHere, whyNotHere } from './mirth-names.js';
import { isOnlyName, nameOf, nodeAt } from './tree.js';
import { MAP_OBJECTS, whyNotInMap } from '../mirth-expression.js';
import { valuePart, type Reference, type Step, type Value } from './values.js';
import type { Variable } from './variables.js';

export function plain(kind: Value['kind'], text: string, notes: Value['notes'] = []): Value {
  return { kind, text, notes };
}

export function mirths(why: string): Value {
  return { kind: 'mirth', text: '', notes: [], why };
}

const RAW_ROLES: ReadonlySet<string> = new Set(['preprocessor']);

function variableValue(variable: Variable): Value {
  const { name, kind, alias, root } = variable;
  switch (kind) {
    case 'xml': return { kind, text: name, notes: [], reference: alias! };
    case 'segment': return { kind, text: name, notes: [], root: root ?? [] };
    case 'mirth': return mirths(`${name} holds different kinds of segments or fields: give each a variable of its own`);
    default: return { ...valuePart(variable), text: name, notes: [] };
  }
}

function messageValue(name: 'msg' | 'tmp', c: Conversion): Value {
  if (['preprocessor', 'postprocessor', 'channel', 'reader', 'writer'].includes(c.context.role)) return mirths(`${name} is not in this script in Mirth`);
  const view = c.view(name);
  if (view.kind === 'object') return plain('js', name);
  if (view.kind === 'text') return plain('text', name);
  return { kind: 'xml', text: name, notes: [], reference: { base: name, root: [], steps: [] } };
}

const MESSAGE_WHY = "Mirth's message object: use rawData for the message as it was received";

function freeName(name: string, c: Conversion): Value {
  if (name === 'msg' || name === 'tmp') return messageValue(name, c);
  if (name === 'message') return RAW_ROLES.has(c.context.role) ? plain('text', 'message') : mirths(MESSAGE_WHY);
  if (name === 'connectorMessage') return mirths(MESSAGE_WHY);
  if (name === 'undefined') return plain('null', name);
  if (Object.hasOwn(MAP_OBJECTS, name)) return mirths(`a map of Mirth's used in a way that GalvaniGraph's has not: use ${MAP_OBJECTS[name]!}(key)`);
  const elsewhere = c.context.elsewhere.get(name) ?? whyNotHere(name);
  if (elsewhere !== null) return mirths(elsewhere);
  return isSameHere(name) ? plain('js', name) : { ...plain('js', name), notes: [{ id: 'template', about: name }] };
}

/** Assigned without `var`, one of Mirth's own names is still Mirth's, and one of another script's may hold what that put there. */
function isMirthsOwn({ name, isUndeclared }: Variable, { context }: Conversion): boolean {
  return isUndeclared && (Object.hasOwn(MAP_OBJECTS, name) || context.elsewhere.has(name) || whyNotHere(name) !== null);
}

/** A call cannot stand there, so it is never marked. */
function isLoopVariable(node: Node, parent: Node | undefined): boolean {
  return (parent?.type === 'ForInStatement' || parent?.type === 'ForOfStatement') && parent['left'] === node;
}

export function identifierValue(node: Node, c: Conversion): Value {
  const name = nameOf(node)!;
  const parent = c.parent(node);
  if (isOnlyName(node, parent) || isLoopVariable(node, parent)) return plain('js', name);
  const variable = c.variables.find(node);
  if (variable?.isUndeclared !== false && c.context.counters?.has(name) === true) return plain('number', name);
  return variable === undefined || isMirthsOwn(variable, c) ? freeName(name, c) : variableValue(variable);
}

/** Why `connectorMap['name']` or `.name` has nothing here, or null for what is no such name. */
function whyNotOfMap(node: Node, c: Conversion): string | null {
  const map = nameOf(nodeAt(node, 'object'));
  if (map === null || !Object.hasOwn(MAP_OBJECTS, map) || c.parent(node)?.['callee'] === node) return null;
  const property = nodeAt(node, 'property')!;
  const name = node['computed'] === true ? c.of(property).literal : nameOf(property);
  const why = typeof name === 'string' ? whyNotInMap(MAP_OBJECTS[map]!, name) : null;
  return why === null ? null : `${name ?? ''}: ${why}`;
}

/** What `[...]` or `.name` after a field names, or why it is not known. */
function stepOf(node: Node, c: Conversion): Step | string | null {
  const property = nodeAt(node, 'property')!;
  if (node['computed'] !== true) return null;
  const value = c.of(property);
  if (value.literal !== undefined) return value.literal;
  if (typeof property['value'] === 'number') return property['value'];
  return value.kind === 'number' || value.kind === 'index' ? { index: value.text } : null;
}

const COMPUTED = 'the name of the field is computed: write out the fields, or use a path in msg.find';

/** Whether `msg.name` can only be an element: a segment, or a column. */
function isElementName(name: string | null, { base, steps }: Reference, c: Conversion): boolean {
  if (name === null) return false;
  return c.view(base).kind === 'hl7' ? steps.length === 0 && /^[A-Z][A-Z0-9]{2}$/.test(name) : true;
}

function fieldValue(node: Node, object: Value, c: Conversion): Value {
  const name = nameOf(nodeAt(node, 'property'));
  const reference = object.kind === 'segment' ? { base: object.text, root: object.root ?? [], steps: [] } : object.reference!;
  const step = isElementName(name, reference, c) && node['computed'] !== true ? name! : stepOf(node, c);
  if (step === null) return mirths(node['computed'] === true ? COMPUTED : `${name ?? ''} of a field is a method in Mirth: use msg.segments, msg.repetitions or the text of the field`);
  return { kind: 'xml', text: '', notes: object.notes, reference: { ...reference, steps: [...reference.steps, step] } };
}

const LENGTH = 'length is a function of a field or of Java text in Mirth, so this is no number there: use the length of the text';

export function memberValue(node: Node, c: Conversion): Value {
  const objectNode = nodeAt(node, 'object')!;
  const object = c.of(objectNode);
  const name = node['computed'] === true ? null : nameOf(nodeAt(node, 'property'));
  const rebuilt = c.rebuild(node, (child) => (child === objectNode ? 'value' : 'text'));
  switch (object.kind) {
    case 'xml': case 'segment': return fieldValue(node, object, c);
    case 'mirth': return mirths(whyNotOfMap(node, c) ?? object.why ?? '');
    case 'read': case 'eitherField': return mirths(name === 'length' ? LENGTH : 'a part of a field that a variable holds: read it with msg.find');
    case 'java': return name === 'length' ? mirths(LENGTH) : rebuilt;
    case 'either': return name === 'length' ? mirths(LENGTH) : { ...rebuilt, kind: node['computed'] === true ? 'either' : 'js' };
    case 'javas': return { ...rebuilt, kind: node['computed'] === true ? 'java' : name === 'length' ? 'number' : 'js' };
    case 'text': return { ...rebuilt, kind: name === 'length' ? 'number' : node['computed'] === true ? 'text' : 'js' };
    default: return { ...rebuilt, kind: object.kind === 'marked' ? 'marked' : name === 'length' ? 'number' : 'js' };
  }
}
