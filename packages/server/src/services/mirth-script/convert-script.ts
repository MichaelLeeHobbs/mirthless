// Turns the scripts of a Mirth connector into GalvaniGraph's API (#819, D-532). What a piece means here
// is either known, or it is marked in its place; nothing is guessed at.

import { mirthDraftText, notConvertedCount } from '@galvanigraph/core-models';
import { tryCatch } from 'stderr-lib';
import { Conversion, type ScriptContext } from './conversion.js';
import { callValue, newValue, quotedValue } from './convert-calls.js';
import { identifierValue, memberValue, mirths, plain } from './convert-member.js';
import { binaryValue, conditionalValue, logicalValue, unaryValue } from './convert-operators.js';
import {
  assignmentValue, declarationValue, declaratorValue, deleteValue, forInValue, returnValue, statementValue, switchValue, updateValue,
} from './convert-statements.js';
import { isPlainScript, parseMirthScript, type Node } from './e4x-parser.js';
import { whyNotHere } from './mirth-names.js';
import { readsBeforeSetting } from './own-names.js';
import { nodeAt, nodesAt, quotedTexts, treeOf, type Tree } from './tree.js';
import { markedAs, noteLines, type Note, type Value } from './values.js';
import { Variables } from './variables.js';

export type { ScriptContext, ScriptRole } from './conversion.js';

export interface ConvertedScript {
  /** As it is to be stored: Mirth's own text where it means the same here, else a draft. */
  readonly script: string;
  readonly isDraft: boolean;
  /** Pieces that someone has to write. */
  readonly marks: number;
}

type Rule = (node: Node, c: Conversion) => Value;

const E4X_QUERY = 'a search through the XML of the message: use msg.segments, msg.repetitions and msg.find';

function literalValue(node: Node, c: Conversion): Value {
  const value = node['value'];
  if (typeof value === 'string') return { ...quotedValue(value), text: c.slice(node) };
  if (typeof value === 'number') return plain('number', c.slice(node));
  if (typeof value === 'boolean') return plain('boolean', c.slice(node));
  return plain(value === null && !node['regex'] ? 'null' : 'js', c.slice(node));
}

function templateValue(node: Node, c: Conversion): Value {
  return nodesAt(node, 'expressions').length > 0
    ? c.mark(node, 'Mirth leaves ${...} in this text as it is: add the values with +, or keep it if they are meant to be filled in')
    : plain('text', c.slice(node));
}

function propertyValue(node: Node, c: Conversion): Value {
  if (node['shorthand'] !== true) return c.rebuild(node, 'keep');
  const value = c.use(nodeAt(node, 'value')!, 'keep');
  return plain('js', value.text === c.slice(node) ? value.text : `${c.slice(node)}: ${value.text}`, value.notes);
}

function sequenceValue(node: Node, c: Conversion): Value {
  const last = nodesAt(node, 'expressions').at(-1)!;
  return { ...c.rebuild(node, 'value'), kind: c.use(last, 'value').kind };
}

function markedStatement(why: string): Rule {
  return (node, c) => plain('js', `${c.mark(node, why).text};`);
}

const RULES: Readonly<Record<string, Rule>> = {
  Identifier: identifierValue,
  Literal: literalValue,
  TemplateLiteral: templateValue,
  TemplateElement: (node, c) => plain('js', c.slice(node)),
  TaggedTemplateExpression: (node, c) => c.mark(node, 'a tagged template'),
  MemberExpression: memberValue,
  CallExpression: callValue,
  NewExpression: newValue,
  BinaryExpression: binaryValue,
  LogicalExpression: logicalValue,
  ConditionalExpression: conditionalValue,
  UnaryExpression: (node, c) => (node['operator'] === 'delete' ? deleteValue(node, c) : unaryValue(node, c)),
  UpdateExpression: updateValue,
  AssignmentExpression: assignmentValue,
  SequenceExpression: sequenceValue,
  Property: propertyValue,
  VariableDeclaration: declarationValue,
  VariableDeclarator: declaratorValue,
  ExpressionStatement: statementValue,
  ForInStatement: forInValue,
  ReturnStatement: returnValue,
  SwitchStatement: switchValue,
  ThrowStatement: (node, c) => c.rebuild(node, 'text'),
  E4XMember: () => mirths(E4X_QUERY),
  E4XFilter: () => mirths(E4X_QUERY),
  E4XLiteral: () => mirths('XML in the script: build HL7 with msg.set and msg.insertSegment, or write the XML as text'),
  E4XNamespace: markedStatement('the namespace of XML in the script'),
  WithStatement: markedStatement('with, which strict mode does not have'),
};

function valueOf(node: Node, c: Conversion): Value {
  const rule = RULES[node.type];
  if (rule) return rule(node, c);
  return c.rebuild(node, (child) => (node['test'] === child ? 'test' : 'keep'));
}

/** What a filter rule gives when it ends without a `return`, which rejects the message in Mirth. */
function ending(program: Node, { role }: ScriptContext): string {
  if (role !== 'filter') return '';
  const last = nodesAt(program, 'body').at(-1);
  return last?.type === 'ReturnStatement' || last?.type === 'ThrowStatement' ? '' : '\nreturn false;';
}

interface Script {
  readonly counters: ReadonlySet<string>;
  readonly source: string;
  readonly program: Node;
  readonly tree: Tree;
}

function convertOnce({ source, program, tree, counters }: Script, variables: Variables, context: ScriptContext): Value {
  const c = new Conversion(source, tree, variables, { ...context, counters });
  for (const node of tree.order) c.set(node, valueOf(node, c));
  const { text, notes } = c.of(program);
  // The program begins at its first token, and a comment before it is no part of it.
  return plain('js', source.slice(0, program.start) + text + source.slice(program.end) + ending(program, context), notes);
}

const MOST_ROUNDS = 25;

/** Converts until no variable is found to hold anything new; null for scripts where that has no end. */
function convertAll(scripts: readonly Script[], variables: Variables, context: ScriptContext): readonly Value[] | null {
  for (let round = 0; round < MOST_ROUNDS; round++) {
    const before = variables.knowledge;
    const converted = scripts.map((script) => convertOnce(script, variables, context));
    if (variables.knowledge === before) return converted;
  }
  return null;
}

function uses(tree: Tree, name: string, variables: Variables): boolean {
  return tree.order.some((node) => node.type === 'Identifier' && node['name'] === name && variables.find(node)?.isUndeclared !== false);
}

/** What a script needs before its first line: the variables Mirth made by themselves, and `message`. */
function opening(script: Script, undeclared: readonly string[], variables: Variables, { role }: ScriptContext): string {
  const lines = [
    ...(role === 'preprocessor' && uses(script.tree, 'message', variables) ? ['var message = rawData;'] : []),
    ...(undeclared.length > 0 ? [`var ${undeclared.join(', ')};`] : []),
  ];
  return lines.map((line) => `${line}\n`).join('');
}

const UNREADABLE = 'this script could not be read, or uses syntax of Mirth\'s old JavaScript throughout: write it anew';

/** `script` is null for one that could not be converted at all. */
function draftOf(source: string, script: string | null, notes: readonly Note[]): ConvertedScript {
  const text = script !== null && isPlainScript(script) ? script : `${markedAs(source, UNREADABLE).text};`;
  const draft = mirthDraftText({ script: text, notes: text === script ? noteLines(notes) : [], original: source });
  return { script: draft, isDraft: true, marks: notConvertedCount(draft) };
}

const NO_COUNTERS: ReadonlySet<string> = new Set();

function parsed(source: string, counters = NO_COUNTERS): Script | null {
  const read = tryCatch(() => parseMirthScript(source));
  return read.ok ? { counters, source, program: read.value, tree: treeOf(read.value) } : null;
}

/** Those of the undeclared variables that this script is the first to have. */
function firstNamed({ tree, counters }: Script, names: ReadonlySet<string>): readonly string[] {
  return [...new Set(tree.order.filter((node) => node.type === 'Identifier').map((node) => String(node['name'])))].filter((name) => names.has(name) && !counters.has(name));
}

const NEVER_DECLARED: ReadonlySet<string> = new Set(['msg', 'tmp', 'message']);

/**
 * Converts scripts that Mirth runs one after the other with the same variables, as the steps of a transformer.
 * `counters`: for each, the names that the Iterator it is in counts with.
 */
export function convertScripts(sources: readonly string[], given: Omit<ScriptContext, 'counters' | 'quoted'>, counters: ReadonlyArray<ReadonlySet<string> | undefined> = []): readonly ConvertedScript[] {
  const scripts = sources.map((source, at) => parsed(source, counters[at]));
  const readable = scripts.filter((script) => script !== null);
  const trees = readable.map(({ tree }) => tree);
  const variables = new Variables(trees);
  const quoted = new Set(readable.flatMap(({ program }) => [...quotedTexts(program)]));
  const context = { ...given, quoted, elsewhere: new Map([...given.elsewhere].filter(([name]) => readsBeforeSetting(name, trees, variables))) };
  const converted = convertAll(readable, variables, context);
  const open = new Set(variables.undeclared.filter((name) => !NEVER_DECLARED.has(name) && !context.elsewhere.has(name) && whyNotHere(name) === null));
  return sources.map((source, at) => {
    const script = scripts[at];
    const value = script && converted?.[readable.indexOf(script)];
    if (!script || !value) return draftOf(source, null, []);
    const first = firstNamed(script, open);
    for (const name of first) open.delete(name);
    const text = opening(script, first, variables, context) + value.text;
    return text === source && value.notes.length === 0 && isPlainScript(text) ? { script: source, isDraft: false, marks: 0 } : draftOf(source, text, value.notes);
  });
}

/** The names that a script gives a value without declaring them, which Mirth's other scripts of the connector then see. */
export function namesLeftBehind(source: string): readonly string[] {
  const script = parsed(source);
  return script === null ? [] : new Variables([script.tree]).undeclared.filter((name) => !NEVER_DECLARED.has(name));
}
