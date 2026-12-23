// Operators, whose result in Mirth depends on whether a side is XML or a Java object.

import { isName, type Conversion } from './conversion.js';
import { plain } from './convert-member.js';
import type { Node } from './e4x-parser.js';
import { nameOf, nodeAt } from './tree.js';
import { eitherOf, heldOf, MAY_BE_JAVA, NOT_JAVASCRIPTS, valuePart, type Kind, type Value } from './values.js';

const IS_FIELD: ReadonlySet<Kind> = new Set(['xml', 'read', 'eitherField']);

function sides(node: Node, c: Conversion): readonly [Node, Node, Value, Value] {
  const [left, right] = [nodeAt(node, 'left')!, nodeAt(node, 'right')!];
  return [left, right, c.of(left), c.of(right)];
}

/** Puts converted sides back around the operator as it was written. */
function joined(node: Node, left: Value, right: Value, c: Conversion): Value {
  const [leftNode, rightNode] = [nodeAt(node, 'left')!, nodeAt(node, 'right')!];
  const text = c.source.slice(node.start, leftNode.start) + left.text + c.source.slice(leftNode.end, rightNode.start) + right.text + c.source.slice(rightNode.end, node.end);
  return { kind: 'js', text, notes: [...left.notes, ...right.notes] };
}

const SEVERAL = 'Mirth compares the XML of all of these segments, which is no text when there are several: go through msg.segments, or name one with [n]';
const EMPTY = 'in Mirth a field that is missing or empty is not == to empty text, so this is never true there: compare its text, as in msg.find(path) === undefined';
const NOT_TEXT = 'a field is XML in Mirth and is compared as that: make text of both sides first';
const IDENTICAL = 'a field or a value from a map is never === to a text or number in Mirth: use == if you want to compare them';

/** `msg['OBX'][1] == null` */
function isThere(node: Node, field: Node, other: Node, c: Conversion): Value {
  const { reference } = c.of(field);
  const asked = reference && c.numbered(reference, (object) => `${object} ${String(node['operator'])} ${c.slice(other)}`);
  return asked ?? c.mark(node, EMPTY);
}

/** A field and a text: they are compared as text, but for an empty one. */
function fieldEquals(node: Node, c: Conversion): Value {
  const [left, right, a, b] = sides(node, c);
  const [field, other] = IS_FIELD.has(a.kind) ? [left, b] : [right, a];
  if (other.kind === 'null') return isThere(node, field, field === left ? right : left, c);
  if (other.literal === '') return c.mark(node, EMPTY);
  if (other.literal === undefined) return c.mark(node, NOT_TEXT);
  const { reference } = c.of(field);
  if (reference && c.comparesSeveral(reference)) return c.mark(node, SEVERAL);
  return { ...joined(node, c.use(left, 'text'), c.use(right, 'text'), c), kind: 'boolean' };
}

/** Beside a text or number that is there, a missing value needs nothing in its place. */
function equalSide(node: Node, other: Value, c: Conversion): Value {
  const value = c.of(node);
  if (value.kind !== 'java' || value.bare === undefined) return c.use(node, 'value');
  const isThere = other.kind === 'number' || (other.literal !== undefined && other.literal !== '');
  return isThere || value.missing === 'null' ? { ...value, text: value.bare } : value;
}

function equality(node: Node, c: Conversion): Value {
  const [left, right, a, b] = sides(node, c);
  if (a.kind === 'mirth' || b.kind === 'mirth') return { ...joined(node, c.use(left, 'value'), c.use(right, 'value'), c), kind: 'boolean' };
  if (IS_FIELD.has(a.kind) || IS_FIELD.has(b.kind)) return fieldEquals(node, c);
  return { ...joined(node, equalSide(left, b, c), equalSide(right, a, c), c), kind: 'boolean' };
}

const WHOLE_TEXT = 'the message is a String object in Mirth, which is never === to a text: use ==';

function isMessageText(node: Node, { kind }: Value): boolean {
  return kind === 'text' && nameOf(node) === 'msg';
}

function identity(node: Node, c: Conversion): Value {
  const [left, right, a, b] = sides(node, c);
  const isNull = a.kind === 'null' || b.kind === 'null';
  if (IS_FIELD.has(a.kind) || IS_FIELD.has(b.kind)) return c.mark(node, IDENTICAL);
  if (!isNull && (MAY_BE_JAVA.has(a.kind) || MAY_BE_JAVA.has(b.kind))) return c.mark(node, IDENTICAL);
  if (!isNull && (isMessageText(left, a) || isMessageText(right, b))) return c.mark(node, WHOLE_TEXT);
  return { ...joined(node, c.use(left, 'value'), c.use(right, 'value'), c), kind: 'boolean' };
}

const LIST = 'Mirth adds the XML of two fields up to a list and not to a text: put a text between them, or make text of one';

function sumKind(a: Kind, b: Kind): Kind {
  if (a === 'marked' || b === 'marked') return 'marked';
  if ([a, b].some((kind) => kind === 'text' || IS_FIELD.has(kind))) return 'text';
  if (a === 'index' || b === 'index') return 'index';
  return a === 'number' && b === 'number' ? 'number' : 'js';
}

function sum(node: Node, c: Conversion): Value {
  const [left, right, a, b] = sides(node, c);
  if (IS_FIELD.has(a.kind) && IS_FIELD.has(b.kind)) return c.mark(node, LIST);
  return { ...joined(node, c.use(left, 'text'), c.use(right, 'text'), c), kind: sumKind(a.kind, b.kind) };
}

const RELATIONS: ReadonlySet<string> = new Set(['<', '>', '<=', '>=']);

export function binaryValue(node: Node, c: Conversion): Value {
  const operator = String(node['operator']);
  if (operator === '==' || operator === '!=') return equality(node, c);
  if (operator === '===' || operator === '!==') return identity(node, c);
  if (operator === '+') return sum(node, c);
  const [left, right, a, b] = sides(node, c);
  if (operator === 'in' || operator === 'instanceof') {
    const isMirths = NOT_JAVASCRIPTS.has(a.kind) || NOT_JAVASCRIPTS.has(b.kind);
    return isMirths ? c.mark(node, `${operator} asks for something else in Mirth than here`) : { ...joined(node, a, b, c), kind: 'boolean' };
  }
  const side = (at: Node): Value => c.use(at, c.of(at).kind === 'date' ? 'value' : 'text');
  return { ...joined(node, side(left), side(right), c), kind: RELATIONS.has(operator) ? 'boolean' : 'number' };
}

/** Whether only the truth of an expression counts, so that it need not keep its value. */
export function isTest(node: Node, c: Conversion): boolean {
  let at = node;
  for (let parent = c.parent(at); parent !== undefined; parent = c.parent(at)) {
    if (parent['test'] === at || (parent.type === 'UnaryExpression' && parent['operator'] === '!')) return true;
    if (parent.type !== 'LogicalExpression') return false;
    at = parent;
  }
  return false;
}

const NO_NAME = 'whether this has a value is asked and the value used: put it in a variable first';

/** `a || b` and `a && b` of a value from a map, which is true in Mirth whenever it is there. */
function javaChoice(node: Node, c: Conversion): Value {
  const [left, right, a] = sides(node, c);
  const [isThere, second] = [c.use(left, 'test'), c.use(right, 'value')];
  const notes = [...isThere.notes, ...second.notes];
  const canBeEmpty = a.bare === undefined && a.missing === "''";
  if (canBeEmpty && !isName(a.text)) return c.mark(node, NO_NAME);
  if (node['operator'] === '||') {
    const text = canBeEmpty ? `(${isThere.text} ? ${a.text} : ${second.text})` : `(${a.bare ?? a.text} ?? ${second.text})`;
    return { ...valuePart(eitherOf({ kind: 'java' }, heldOf(second))), text, notes };
  }
  const absent = a.missing === undefined ? heldOf(second) : heldOf({ kind: a.missing === 'null' ? 'null' : 'text', literal: '' });
  return { ...valuePart(eitherOf(absent, heldOf(second))), text: `(${isThere.text} ? ${second.text} : ${canBeEmpty ? a.text : a.missing ?? 'null'})`, notes };
}

export function logicalValue(node: Node, c: Conversion): Value {
  const [left, right, a] = sides(node, c);
  if (isTest(node, c)) return { ...joined(node, c.use(left, 'test'), c.use(right, 'test'), c), kind: 'boolean' };
  if (a.kind === 'java') return javaChoice(node, c);
  const [first, second] = [IS_FIELD.has(a.kind) || a.kind === 'either' ? c.use(left, 'test') : c.use(left, 'value'), c.use(right, 'value')];
  return { ...joined(node, first, second, c), ...valuePart(eitherOf(heldOf(first), heldOf(second))) };
}

export function conditionalValue(node: Node, c: Conversion): Value {
  const [then, otherwise] = [c.use(nodeAt(node, 'consequent')!, 'value'), c.use(nodeAt(node, 'alternate')!, 'value')];
  return { ...c.rebuild(node, (child) => (child === node['test'] ? 'test' : 'value')), ...valuePart(eitherOf(heldOf(then), heldOf(otherwise))) };
}

export function unaryValue(node: Node, c: Conversion): Value {
  const argument = nodeAt(node, 'argument')!;
  const { kind } = c.of(argument);
  const operator = String(node['operator']);
  if (operator === 'typeof') {
    return NOT_JAVASCRIPTS.has(kind) ? c.mark(node, 'the type of this is xml or object in Mirth, and another here') : { ...plainOperand(node, argument, c), kind: 'text' };
  }
  if (operator === '!') return { ...c.rebuild(node, 'test'), kind: 'boolean' };
  if (operator === 'void') return { ...c.rebuild(node, 'keep'), kind: 'null' };
  return { ...c.rebuild(node, 'text'), kind: 'number' };
}

/** `typeof` asks for no value, so a name that is not there says nothing of a code template. */
function plainOperand(node: Node, argument: Node, c: Conversion): Value {
  return argument.type === 'Identifier' ? plain('text', c.slice(node)) : c.rebuild(node, 'value');
}
