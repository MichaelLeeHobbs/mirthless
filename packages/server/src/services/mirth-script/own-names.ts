// Whether a script gives a name its value before it reads it. Mirth's scripts of a connector share the names
// they set without `var`, and such a script does not need what another one left in the name.

import type { Node } from './e4x-parser.js';
import { isOnlyName, nameOf, nodeAt, type Tree } from './tree.js';
import type { Variables } from './variables.js';

/** Where a name has the value that this script gave it. */
interface Region {
  readonly from: number;
  readonly to: number;
  readonly isWholeScript: boolean;
}

/** What is evaluated whenever the statement around it is. */
const PASSED_THROUGH: ReadonlySet<string> = new Set(['AssignmentExpression', 'SequenceExpression', 'ExpressionStatement', 'ForStatement']);

function runsAlways(node: Node, parent: Node): boolean {
  return PASSED_THROUGH.has(parent.type) && (parent.type !== 'ForStatement' || parent['init'] === node);
}

function regionOf(write: Node, { parentOf }: Tree): Region | null {
  if (write.type === 'ForInStatement' || write.type === 'ForOfStatement') {
    const body = nodeAt(write, 'body')!;
    return { from: body.start, to: body.end, isWholeScript: false };
  }
  let at = write;
  let around = parentOf.get(at);
  while (around !== undefined && runsAlways(at, around)) {
    at = around;
    around = parentOf.get(at);
  }
  return around?.type === 'Program' || around?.type === 'BlockStatement' ? { from: write.end, to: around.end, isWholeScript: around.type === 'Program' } : null;
}

function isPlainWrite(node: Node, name: string): boolean {
  if (nameOf(nodeAt(node, 'left')) !== name) return false;
  return node.type === 'ForInStatement' || node.type === 'ForOfStatement' || (node.type === 'AssignmentExpression' && node['operator'] === '=');
}

/** A function that has a name can be called above the place where it stands. */
function isInDeclaration(node: Node, { functionOf }: Tree): boolean {
  for (let owner = functionOf.get(node); owner !== undefined; owner = functionOf.get(owner)) {
    if (owner.type === 'FunctionDeclaration') return true;
  }
  return false;
}

function isRead(node: Node, name: string, { parentOf }: Tree, variables: Variables): boolean {
  if (nameOf(node) !== name || variables.find(node)?.isUndeclared === false) return false;
  const parent = parentOf.get(node);
  return !isOnlyName(node, parent) && !(parent && parent['left'] === node && isPlainWrite(parent, name));
}

/** `trees`: the scripts that run one after the other with the same variables. */
export function readsBeforeSetting(name: string, trees: readonly Tree[], variables: Variables): boolean {
  for (const tree of trees) {
    const regions = tree.order.filter((node) => isPlainWrite(node, name) && !tree.functionOf.has(node)).map((node) => regionOf(node, tree)).filter((region) => region !== null);
    const isSet = (node: Node): boolean => !isInDeclaration(node, tree) && regions.some(({ from, to }) => node.start >= from && node.end <= to);
    if (tree.order.some((node) => isRead(node, name, tree, variables) && !isSet(node))) return true;
    if (regions.some(({ isWholeScript }) => isWholeScript)) return false;
  }
  return false;
}
