// What each variable of the scripts that Mirth runs as one holds. It is found by converting them again
// until nothing new is learned.

import type { Node } from './e4x-parser.js';
import { boundNames, isFunction, nameOf, nodeAt, nodesAt, type Tree } from './tree.js';
import { eitherOf, heldOf, type Held, type Kind, type Missing, type Reference, type Value } from './values.js';

export interface Variable {
  readonly name: string;
  /** Assigned without `var`, which Mirth allows and strict mode does not. */
  readonly isUndeclared: boolean;
  readonly isConst: boolean;
  /** How many places of the scripts give it a value. */
  writes: number;
  kind: Kind;
  /** Of `segment`. */
  root?: readonly string[];
  /** Of `xml`: the place it stands for, written out where it is used. */
  alias?: Reference;
  missing?: Missing | undefined;
  position?: string | undefined;
  /** What a function of the script gives. */
  returns: Held;
  /** The function of the script it names. */
  declaration?: Node;
}

type Names = Map<string, Variable>;

export class Variables {
  private readonly scopes = new Map<Node | null, Names>([[null, new Map()]]);
  private readonly functionOf = new Map<Node, Node>();
  private readonly functions = new Map<Node, Variable>();
  private readonly written = new Set<string>();
  private learned = 0;

  constructor(trees: readonly Tree[]) {
    for (const { order, functionOf } of trees) {
      for (const [node, owner] of functionOf) this.functionOf.set(node, owner);
      for (const node of order) this.declareIn(node);
    }
    for (const node of trees.flatMap(({ order }) => order)) this.countWrite(node);
  }

  /** What has been learned so far, which stops growing when all is known. */
  get knowledge(): number {
    return this.learned;
  }

  /** The variables the scripts give a value without declaring them. */
  get undeclared(): readonly string[] {
    return [...this.scopes.get(null)!.values()].filter(({ isUndeclared }) => isUndeclared).map(({ name }) => name);
  }

  /** The variable an identifier names, or undefined for one that the scripts do not have. */
  find(identifier: Node): Variable | undefined {
    return this.lookup(nameOf(identifier) ?? '', identifier);
  }

  /** What a name is at a node. */
  lookup(name: string, node: Node): Variable | undefined {
    let scope: Node | null = this.functionOf.get(node) ?? null;
    while (scope !== null) {
      const found = this.scopes.get(scope)?.get(name);
      if (found) return found;
      scope = this.functionOf.get(scope) ?? null;
    }
    return this.scopes.get(null)!.get(name);
  }

  learn(variable: Variable, value: Pick<Value, 'kind' | 'root' | 'missing' | 'position' | 'literal' | 'reference'>): void {
    const { kind, missing, position } = this.joined(variable, value);
    if (kind === variable.kind && missing === variable.missing && position === variable.position) return;
    Object.assign(variable, { kind, missing, position });
    if (kind === 'segment' && value.root) variable.root = value.root;
    if (kind === 'xml' && value.reference) variable.alias = value.reference;
    this.learned++;
  }

  learnReturn(variable: Variable, value: Value): void {
    const before = variable.returns;
    const joined = eitherOf(before, heldOf(value));
    if (joined.kind === before.kind && joined.missing === before.missing && joined.position === before.position) return;
    variable.returns = joined;
    this.learned++;
  }

  /** The function of the script that a node belongs to, by the name it has. */
  ownerOf(node: Node): Variable | undefined {
    const owner = this.functionOf.get(node);
    return owner && this.functions.get(owner);
  }

  /** A field that the scripts change. */
  changeField(name: string): void {
    if (this.written.has(name)) return;
    this.written.add(name);
    this.learned++;
  }

  changesField(name: string): boolean {
    return this.written.has(name);
  }

  private nameFunction(id: Node, scope: Node | null, declaration: Node): void {
    this.functions.set(declaration, this.declare(id, scope, { kind: 'js', declaration }));
  }

  private joined(variable: Variable, value: Pick<Value, 'kind' | 'root' | 'missing' | 'position' | 'literal'>): Held {
    const { kind: before } = variable;
    const { kind, root } = value;
    if (before !== 'segment' && kind !== 'segment') return eitherOf(variable, heldOf(value));
    if (before === 'none' || before === 'null') return { kind };
    if (kind === 'none' || kind === 'null') return { kind: before };
    // One name for two kinds of segment has no fields of its own.
    return { kind: before === kind && variable.root?.join() === root?.join() ? kind : 'mirth' };
  }

  private declare(name: Node, scope: Node | null, more: Partial<Variable> = {}): Variable {
    const names = this.scopes.get(scope) ?? new Map<string, Variable>();
    this.scopes.set(scope, names);
    const text = nameOf(name) ?? '';
    const found = names.get(text);
    if (found) return Object.assign(found, more.declaration ? { declaration: more.declaration, kind: 'js' } : {});
    const variable: Variable = { name: text, isUndeclared: false, isConst: false, writes: 0, kind: 'none', returns: { kind: 'none' }, ...more };
    names.set(text, variable);
    return variable;
  }

  private declareIn(node: Node): void {
    const scope = this.functionOf.get(node) ?? null;
    const id = nodeAt(node, 'id');
    if (node.type === 'VariableDeclaration') {
      const isConst = node['kind'] === 'const';
      for (const declarator of nodesAt(node, 'declarations')) this.declarePattern(nodeAt(declarator, 'id'), scope, isConst);
    } else if (node.type === 'VariableDeclarator' && id?.type === 'Identifier' && nodeAt(node, 'init')?.type.includes('Function')) {
      this.nameFunction(id, scope, nodeAt(node, 'init')!);
    } else if (node.type === 'CatchClause') {
      this.declarePattern(nodeAt(node, 'param'), scope, false, 'js');
    } else if (isFunction(node)) {
      if (id) this.nameFunction(id, node.type === 'FunctionDeclaration' ? scope : node, node);
      for (const parameter of nodesAt(node, 'params')) this.declarePattern(parameter, node, false);
    } else if (node.type === 'ClassDeclaration' && id) {
      this.declare(id, scope, { kind: 'js' });
    }
  }

  private declarePattern(pattern: Node | null, scope: Node | null, isConst: boolean, kind?: Kind): void {
    if (pattern === null) return;
    const known = pattern.type === 'Identifier' ? kind ?? 'none' : 'js';
    for (const name of boundNames(pattern)) this.declare(name, scope, { isConst, kind: known });
  }

  private countWrite(node: Node): void {
    for (const target of writtenNames(node)) {
      const variable = this.find(target) ?? this.declare(target, null, { isUndeclared: true });
      variable.writes++;
    }
  }
}

function writtenNames(node: Node): readonly Node[] {
  const left = nodeAt(node, 'left');
  if (node.type === 'AssignmentExpression' && left) return left.type === 'MemberExpression' ? [] : boundNames(left);
  if (node.type === 'UpdateExpression') return boundNames(nodeAt(node, 'argument')!);
  if (node.type === 'VariableDeclarator') return node['init'] ? boundNames(nodeAt(node, 'id')!) : [];
  if ((node.type !== 'ForInStatement' && node.type !== 'ForOfStatement') || left === null) return [];
  return left.type === 'VariableDeclaration' ? nodesAt(left, 'declarations').flatMap((declarator) => boundNames(nodeAt(declarator, 'id')!)) : boundNames(left);
}
