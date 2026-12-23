// The nodes of a script in the order they are converted, and which name is which variable.

import type { Node } from './e4x-parser.js';

function isNode(value: unknown): value is Node {
  return value instanceof Object && 'type' in value && 'start' in value;
}

export function childNodes(node: Node): readonly Node[] {
  return Object.values(node).flatMap((value) => (Array.isArray(value) ? value.filter(isNode) : isNode(value) ? [value] : []))
    .sort((a, b) => a.start - b.start || a.end - b.end);
}

export function nodeAt(node: Node, key: string): Node | null {
  const value = node[key];
  return isNode(value) ? value : null;
}

export function nodesAt(node: Node, key: string): ReadonlyArray<Node> {
  const value = node[key];
  return Array.isArray(value) ? value.filter(isNode) : [];
}

/** The quoted texts in a piece of a script. */
/** A piece and all that is in it. */
export function nodesIn(piece: Node): readonly Node[] {
  const nodes = [piece];
  for (const node of nodes) nodes.push(...childNodes(node));
  return nodes;
}

export function quotedTexts(piece: Node): ReadonlySet<string> {
  return new Set(nodesIn(piece).flatMap((node) => (node.type === 'Literal' && typeof node['value'] === 'string' ? [node['value']] : [])));
}

export function nameOf(node: Node | null): string | null {
  return node?.type === 'Identifier' ? String(node['name']) : null;
}

export interface Tree {
  /** Each node after those in it. */
  readonly order: readonly Node[];
  readonly parentOf: ReadonlyMap<Node, Node>;
  /** The function a node is in; none for the script's own level. A function's name is outside of it and its parameters are in it. */
  readonly functionOf: ReadonlyMap<Node, Node>;
}

const FUNCTIONS: ReadonlySet<string> = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

export function isFunction(node: Node): boolean {
  return FUNCTIONS.has(node.type);
}

export function treeOf(program: Node): Tree {
  const parentOf = new Map<Node, Node>();
  const functionOf = new Map<Node, Node>();
  const order: Node[] = [];
  const open: Node[] = [program];
  while (open.length > 0) {
    const node = open.pop()!;
    order.push(node);
    const inside = isFunction(node) ? node : functionOf.get(node);
    for (const child of childNodes(node)) {
      parentOf.set(child, node);
      const isItsName = node.type === 'FunctionDeclaration' && child === node['id'];
      const owner = isItsName ? functionOf.get(node) : inside;
      if (owner) functionOf.set(child, owner);
      open.push(child);
    }
  }
  return { order: order.reverse(), parentOf, functionOf };
}

/** The names a declaration or parameter binds, also those in `{ a, b: [c] }`. */
export function boundNames(pattern: Node): readonly Node[] {
  const names: Node[] = [];
  const open: Node[] = [pattern];
  while (open.length > 0) {
    const node = open.pop()!;
    if (node.type === 'Identifier') names.push(node);
    else if (node.type === 'Property') open.push(...[nodeAt(node, 'value')].filter((n) => n !== null));
    else if (node.type === 'AssignmentPattern') open.push(...[nodeAt(node, 'left')].filter((n) => n !== null));
    else if (node.type === 'RestElement') open.push(...[nodeAt(node, 'argument')].filter((n) => n !== null));
    else open.push(...nodesAt(node, 'elements'), ...nodesAt(node, 'properties'));
  }
  return names;
}

function isPropertyName(node: Node, parent: Node): boolean {
  if (parent['computed'] === true) return false;
  if (parent.type === 'MemberExpression') return parent['property'] === node;
  return ['Property', 'MethodDefinition', 'PropertyDefinition'].includes(parent.type) && parent['key'] === node && parent['value'] !== node;
}

/** Whether an identifier is a name in the syntax and stands for no value: a property, a label or what a declaration names. */
export function isOnlyName(node: Node, parent: Node | undefined): boolean {
  if (parent === undefined) return false;
  if (isPropertyName(node, parent)) return true;
  if (['LabeledStatement', 'BreakStatement', 'ContinueStatement', 'MetaProperty'].includes(parent.type)) return true;
  return isFunction(parent) && (parent['id'] === node || nodesAt(parent, 'params').includes(node))
    || parent.type === 'VariableDeclarator' && parent['id'] === node
    || parent.type === 'CatchClause' && parent['param'] === node
    || parent.type === 'ClassDeclaration' && parent['id'] === node;
}
