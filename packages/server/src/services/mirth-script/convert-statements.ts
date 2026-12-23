// Assignments, declarations, loops and what a script returns.

import { boundValue } from './binding.js';
import type { Conversion } from './conversion.js';
import { mirths, plain } from './convert-member.js';
import type { Node } from './e4x-parser.js';
import { whyNotHere } from './mirth-names.js';
import { countNotes, isAnySegment, listAt, objectAt, placeNotes, positionOf, type Place } from './place.js';
import { nameOf, nodeAt, nodesAt, nodesIn } from './tree.js';
import { MAY_BE_JAVA, MAY_BE_READ, noteLines, type Kind, type Note, type Value } from './values.js';
import type { Variable } from './variables.js';

const WRITTEN_OUT = 'written out where it is used';

/** A value on its way into a variable. */
function intoVariable(node: Node, variable: Variable, c: Conversion): Value {
  const value = boundValue(node, variable, c);
  c.variables.learn(variable, value);
  return value;
}

function inComment(source: string): string {
  return source.replaceAll('*/', '* /').replace(/\s+/g, ' ');
}

export function declaratorValue(node: Node, c: Conversion): Value {
  const [id, init] = [nodeAt(node, 'id')!, nodeAt(node, 'init')];
  const variable = id.type === 'Identifier' ? c.variables.find(id) : undefined;
  if (init === null || variable === undefined) return c.rebuild(node, 'keep');
  const value = intoVariable(init, variable, c);
  if (value.kind === 'xml') return plain('js', `${variable.name} /* ${inComment(c.slice(init))}, ${WRITTEN_OUT} */`);
  return plain('js', `${c.source.slice(node.start, init.start)}${value.text}`, value.notes);
}

export function declarationValue(node: Node, c: Conversion): Value {
  const rebuilt = c.rebuild(node, 'keep');
  // Rhino gives a const the scope of a var, and steps that run as one script may name the same one.
  return node['kind'] === 'const' ? { ...rebuilt, text: rebuilt.text.replace(/^const/, 'var') } : rebuilt;
}

function isStatement(node: Node, c: Conversion): boolean {
  return c.parent(node)?.type === 'ExpressionStatement';
}

const FILTER_WRITES = 'a filter only accepts or rejects in GalvaniGraph, and what it changes in the message is lost: do this in the transformer';

function moved(node: Node, from: string, c: Conversion): Value {
  return c.mark(node, `Mirth puts the XML of the field itself there, which keeps its own name and number${from}: add .toString() to it if only its text is meant`);
}

function isField(kind: Kind): boolean {
  return kind === 'xml' || MAY_BE_READ.has(kind);
}

/** What is written to a field: text, as Mirth makes it. */
function writtenText(node: Node, place: Place, c: Conversion): Value {
  const raw = c.of(node);
  const about = place.shown;
  if (raw.kind === 'xml') {
    const from = c.place(raw.reference!);
    const isCopy = typeof from !== 'string' && place.levels.length === 2 && from.levels.length === 2 && !from.isText;
    if (isCopy && positionOf(from) !== positionOf(place)) return moved(node, `, ${from.shown}`, c);
    if (isCopy) return plain('text', `${from.object}.getRaw('${from.path}') ?? ''`, [...placeNotes(from, 'several'), { id: 'copy', about: from.shown }]);
  }
  const value = c.use(node, 'text');
  if (value.kind !== 'marked' && isField(raw.kind) && value.position !== positionOf(place)) return moved(node, '', c);
  if (MAY_BE_JAVA.has(value.kind)) {
    const isNeverNull = value.missing === undefined || (value.bare !== undefined && value.missing === "''");
    return { ...value, text: value.missing === 'null' ? value.bare ?? value.text : value.text, notes: isNeverNull ? value.notes : [...value.notes, { id: 'nullWrite', about }] };
  }
  return value.kind === 'boolean' ? { ...value, text: `String(${value.text})` } : value;
}

const XML_LIST = 'Mirth adds the XML of two fields up to a list and not to a text';

/** `msg['PID']['PID.5']['PID.5.1'] = value`, also with `+=`. */
function fieldWrite(node: Node, left: Node, right: Node, c: Conversion): Value {
  const reference = c.of(left).reference!;
  if (!isStatement(node, c)) return c.mark(node, 'an assignment to a field inside of an expression: write it as a statement of its own');
  if (c.context.role === 'filter') return c.mark(node, FILTER_WRITES);
  const place = c.place(reference);
  if (typeof place === 'string') return c.mark(node, place);
  if (place.levels.length === 1 || place.levels.length === place.held) return c.mark(node, 'a whole segment is replaced: use segment.remove() and msg.insertSegment');
  const operator = String(node['operator']);
  if (operator !== '=' && operator !== '+=') return c.mark(node, 'this changes a field by calculating with it: read it, calculate, and write it');
  if (operator === '+=' && isField(c.of(right).kind)) return c.mark(node, XML_LIST);
  const value = writtenText(right, place, c);
  const before = operator === '+=' ? c.use(left, 'text') : null;
  if (before?.kind === 'marked') return c.mark(node, 'a whole field is XML in Mirth: name the component');
  c.variables.changeField(place.shown);
  const text = before === null ? value.text : `${before.text} + ${value.text}`;
  return plain('js', `${place.object}.set('${place.path}', ${text})`, [...value.notes, ...placeNotes(place, 'severalWrite')]);
}

/** `msg = value`. A message that is text or an object here is one in Mirth too. */
function messageWrite(node: Node, right: Node, c: Conversion): Value {
  const name = nameOf(nodeAt(node, 'left'))!;
  if (c.context.role === 'filter') return c.mark(node, FILTER_WRITES);
  const { kind } = c.view(name);
  const value = c.use(right, 'keep');
  const isSame = kind === 'object' ? !MAY_BE_JAVA.has(value.kind) && value.kind !== 'read' : kind === 'text' && ['text', 'js'].includes(value.kind);
  const hasMessage = c.context.role === 'transformer' || c.context.role === 'response';
  if (!isSame || !hasMessage || node['operator'] !== '=') return c.mark(node, `the whole of ${name} is replaced: return the new text at the end of the script, or change ${name}`);
  return { ...value, text: c.source.slice(node.start, right.start) + value.text };
}

function variableWrite(node: Node, left: Node, right: Node, c: Conversion): Value {
  const name = nameOf(left)!;
  const variable = c.variables.find(left);
  if (['msg', 'tmp'].includes(name) && variable?.isUndeclared !== false) return messageWrite(node, right, c);
  const why = c.context.elsewhere.get(name) ?? (variable?.isUndeclared === true ? whyNotHere(name) : null);
  if (variable === undefined || why !== null) return c.mark(node, why ?? 'a name that is not known');
  if (variable.isConst) return c.mark(node, 'Mirth ignores an assignment to a const, and here it stops the script');
  const start = c.source.slice(node.start, right.start);
  if (node['operator'] === '=') {
    const value = intoVariable(right, variable, c);
    if (value.kind !== 'xml') return { ...value, text: start + value.text };
    return isStatement(node, c) ? plain('js', `/* ${inComment(c.slice(node))}, ${WRITTEN_OUT} */`) : c.mark(node, 'an assignment inside of an expression');
  }
  const [before, added] = [c.of(left), c.use(right, 'text')];
  if (isField(before.kind) && isField(c.of(right).kind)) return c.mark(node, XML_LIST);
  const isNumber = before.kind === 'number' && added.kind === 'number' || node['operator'] !== '+=';
  const isText = [before, added].some(({ kind }) => kind === 'text' || isField(kind));
  const kind = isNumber ? 'number' : isText ? 'text' : 'js';
  c.variables.learn(variable, { kind });
  return { kind, text: start + added.text, notes: added.notes };
}

/** The whole assignment is marked, so what the parts of its value say would be lost. */
function hintsOf(right: Node, c: Conversion): ReadonlySet<string> {
  const reads = nodesIn(right).filter((node) => ['CallExpression', 'MemberExpression'].includes(node.type) && c.parent(node)?.['callee'] !== node).map((node) => c.of(node));
  const lookedUp = reads.flatMap(({ notes }) => notes.filter(({ id }) => id === 'lookedUp'));
  return new Set([...reads.flatMap(({ why }) => why ?? []), ...noteLines(lookedUp)]);
}

export function assignmentValue(node: Node, c: Conversion): Value {
  const [left, right] = [nodeAt(node, 'left')!, nodeAt(node, 'right')!];
  if (left.type === 'Identifier') return variableWrite(node, left, right, c);
  const target = c.of(left);
  if (target.kind === 'xml') return fieldWrite(node, left, right, c);
  if (target.kind === 'mirth') return mirths([target.why ?? '', ...hintsOf(right, c)].join('; '));
  return { ...c.rebuild(node, (child) => (child === left ? 'value' : 'keep')), kind: c.of(right).kind === 'xml' ? 'read' : c.of(right).kind };
}

export function updateValue(node: Node, c: Conversion): Value {
  const argument = nodeAt(node, 'argument')!;
  const variable = argument.type === 'Identifier' ? c.variables.find(argument) : undefined;
  if (c.of(argument).kind === 'xml') return c.mark(node, 'this counts a field up or down: read it, calculate, and write it');
  if (variable) c.variables.learn(variable, { kind: 'number' });
  return { ...c.rebuild(node, 'value'), kind: 'number' };
}

/** Whether a loop goes through a list of Mirth's meanwhile, from which it also takes away what is deleted. */
function isInListLoop(node: Node, c: Conversion): boolean {
  for (let at = c.parent(node); at !== undefined; at = c.parent(at)) {
    if (at.type === 'ForInStatement') return true;
  }
  return false;
}

function removedSegments(node: Node, place: Place, c: Conversion): Value {
  if (isInListLoop(node, c)) return c.mark(node, 'segments are taken out while a loop goes through them, which can skip some in Mirth: collect them first, as in msg.segments(name).filter(...), then remove each');
  const list = listAt(place);
  if (list !== null) return plain('js', `${list}.forEach((segment) => segment.remove())`);
  return plain('js', `${objectAt(place) ?? ''}?.remove()`);
}

/** `delete msg['PID']['PID.19']`. */
export function deleteValue(node: Node, c: Conversion): Value {
  const argument = nodeAt(node, 'argument')!;
  const target = c.of(argument);
  if (target.kind !== 'xml') return target.kind === 'mirth' ? mirths(target.why ?? '') : { ...c.rebuild(node, 'value'), kind: 'boolean' };
  if (c.context.role === 'filter') return c.mark(node, FILTER_WRITES);
  if (!isStatement(node, c)) return c.mark(node, 'a field is deleted inside of an expression: write it as a statement of its own');
  const place = c.place(target.reference!);
  if (typeof place === 'string') return c.mark(node, place);
  c.variables.changeField(place.shown);
  if (place.levels.length === 1) return removedSegments(node, place, c);
  const [segment, field] = place.levels;
  if (place.levels.length !== 2 || field!.index !== null || place.held > 1) return c.mark(node, 'a part of a field is taken out, which moves nothing up in one of the two: write the whole field');
  if (isAnySegment(place)) return plain('js', `${place.object}.segments('${segment!.name}').forEach((segment) => segment.delete('${field!.name}'))`);
  return plain('js', `${place.object}.delete('${place.path}')`);
}

interface LoopList {
  readonly text: string;
  readonly item: Pick<Value, 'kind' | 'root'>;
  readonly notes: readonly Note[];
}

const ITEMS: Readonly<Partial<Record<Kind, Kind>>> = { javas: 'java', either: 'either', eitherField: 'either' };

/** What a loop goes through: `msg['OBX']`, or a list of the script's own. */
function loopList(right: Node, isEach: boolean, c: Conversion): LoopList {
  const value = c.of(right);
  if (value.kind === 'xml') {
    const place = c.place(value.reference!);
    const list = typeof place === 'string' ? null : listAt(place);
    if (list !== null && typeof place !== 'string') return { text: list, item: isEach ? { kind: 'segment', root: place.levels.map(({ name }) => name) } : { kind: 'index' }, notes: countNotes(place) };
    return { text: c.mark(right, typeof place === 'string' ? place : 'what this goes through: use msg.segments(name) or msg.repetitions(field)').text, item: { kind: 'marked' }, notes: [] };
  }
  const list = c.use(right, 'value');
  if (list.kind === 'marked') return { text: list.text, item: { kind: 'marked' }, notes: list.notes };
  if (!isEach) return { text: list.text, item: { kind: 'index' }, notes: list.notes };
  // Mirth goes through nothing where the map has no such value.
  const values = MAY_BE_JAVA.has(list.kind) ? `${list.bare ?? list.text} ?? {}` : list.text;
  return { text: `Object.values(${values})`, item: { kind: ITEMS[list.kind] ?? 'js' }, notes: list.notes };
}

export function forInValue(node: Node, c: Conversion): Value {
  const [left, right, body] = [nodeAt(node, 'left')!, nodeAt(node, 'right')!, nodeAt(node, 'body')!];
  const isEach = node['each'] === true;
  const list = loopList(right, isEach, c);
  const id = left.type === 'VariableDeclaration' ? nodeAt(nodesAt(left, 'declarations')[0]!, 'id') : left;
  const variable = id?.type === 'Identifier' ? c.variables.find(id) : undefined;
  if (variable) c.variables.learn(variable, list.item);
  const between = (from: Node, to: Node): string => c.source.slice(from.end, to.start);
  const head = c.source.slice(node.start, left.start).replace(/^for\s+each\b/, 'for');
  const word = isEach ? between(left, right).replace(/\bin\b/, 'of') : between(left, right);
  const inside = c.use(body, 'keep');
  return plain('js', `${head}${c.use(left, 'keep').text}${word}${list.text}${between(right, body)}${inside.text}`, [...list.notes, ...inside.notes]);
}

const NO_POST = "what a postprocessor returns becomes the channel's response in Mirth: choose the answer in the source settings";

/** At the script's own level, where the result means something to the engine. */
function resultOf(node: Node, argument: Node, c: Conversion): Value {
  switch (c.context.role) {
    case 'filter': {
      const value = c.of(argument).kind === 'xml' ? c.mark(argument, 'a field is never true in a filter: compare its text') : c.use(argument, 'value');
      const isAnswer = value.kind === 'boolean' || value.kind === 'marked';
      return isAnswer ? plain('js', `return ${value.text};`, value.notes) : plain('js', `return (${value.text}) == true;`, [...value.notes, { id: 'returned', about: c.slice(node) }]);
    }
    case 'transformer': case 'response': {
      const value = c.use(argument, 'keep');
      return ['boolean', 'null'].includes(value.kind) ? plain('js', `return ${value.text};`, value.notes) : plain('js', `{ ${value.text}; return; }`, value.notes);
    }
    case 'postprocessor': return plain('js', `${c.mark(argument, NO_POST).text};`);
    default: return c.rebuild(node, 'text');
  }
}

export function returnValue(node: Node, c: Conversion): Value {
  const argument = nodeAt(node, 'argument');
  if (c.tree.functionOf.has(node)) {
    const owner = c.variables.ownerOf(node);
    if (argument === null) return c.rebuild(node, 'keep');
    const value = owner ? c.use(argument, 'value') : c.use(argument, 'keep');
    if (owner) c.variables.learnReturn(owner, value);
    return plain('js', c.source.slice(node.start, argument.start) + value.text + c.source.slice(argument.end, node.end), value.notes);
  }
  if (argument === null) return c.context.role === 'filter' ? plain('js', 'return false;') : plain('js', c.slice(node));
  return resultOf(node, argument, c);
}

/**
 * A line that begins with a parenthesis or bracket goes on from the line above when that has no semicolon,
 * and a comment alone is no statement for the `if` before it.
 */
export function statementValue(node: Node, c: Conversion): Value {
  const rebuilt = c.rebuild(node, 'value');
  if (/^\/\*[^]*\*\/$/.test(rebuilt.text)) return { ...rebuilt, text: `${rebuilt.text};` };
  return /^[([]/.test(rebuilt.text) && !/^[([]/.test(c.slice(node)) ? { ...rebuilt, text: `;${rebuilt.text}` } : rebuilt;
}

const CHOICE = 'a field or a value from a map is never the same as a case in Mirth: use String(...) if you want to compare the text';

const NOT_THE_SAME: ReadonlySet<Kind> = new Set(['xml', 'read', 'java', 'either', 'eitherField']);

export function switchValue(node: Node, c: Conversion): Value {
  const choice = nodeAt(node, 'discriminant')!;
  if (!NOT_THE_SAME.has(c.of(choice).kind)) return c.rebuild(node, 'value');
  const cases = c.rebuild({ ...node, discriminant: null }, 'value');
  const [from, to] = [choice.start - node.start, choice.end - node.start];
  return { ...cases, text: cases.text.slice(0, from) + c.mark(choice, CHOICE).text + cases.text.slice(to) };
}
