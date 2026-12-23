// The methods of Java text, whose arguments are Java's regular expressions where JavaScript has text.

import { singleQuoted } from '../mirth-expression-tokens.js';
import { convertReplacement } from '../mirth-regex.js';
import type { Conversion } from './conversion.js';
import type { Node } from './e4x-parser.js';
import { nameOf, nodeAt, nodesAt } from './tree.js';

function replaceCall(java: string, replacement: string, flags: 'g' | ''): string | { readonly why: string } {
  const converted = convertReplacement(java, replacement);
  return typeof converted === 'string' ? { why: converted } : `.replace(${String(new RegExp(converted.pattern, flags))}, ${singleQuoted(converted.replacement)})`;
}

/** `new Array(...)` and `[...]`: their elements. Null for anything else. */
function elementsOf(node: Node): readonly Node[] | null {
  if (node.type === 'ArrayExpression') return nodesAt(node, 'elements');
  const isArray = node.type === 'NewExpression' && nameOf(nodeAt(node, 'callee')) === 'Array';
  const args = nodesAt(node, 'arguments');
  return isArray && !(args.length === 1 && args[0]!.type === 'Literal') ? args : null;
}

/** The replacements of Mirth's `validate` as calls to put after a text, or why not: empty where they are not all quoted text. */
export function convertedReplacements(list: Node, c: Conversion): readonly string[] | string {
  const pairs = elementsOf(list);
  if (pairs === null) return '';
  const calls: string[] = [];
  for (const pair of pairs) {
    const [from, to] = (elementsOf(pair) ?? []).map((node) => c.of(node).literal);
    if (from === undefined || to === undefined) return '';
    const converted = replaceCall(from, to, 'g');
    if (typeof converted !== 'string') return converted.why;
    calls.push(converted);
  }
  return calls;
}

/** Text that Java reads as a regular expression and that means only itself; null for any other. */
export function literalOfPattern(pattern: string): string | null {
  const escaped = /^\\([^A-Za-z0-9])$/.exec(pattern)?.[1];
  if (escaped !== undefined) return escaped;
  return /^[^\\^$.|?*+()[\]{}]+$/.test(pattern) ? pattern : null;
}

/** `.replaceAll` and `.replaceFirst` of Java text, or why they have no equivalent. */
export function javaReplace(method: 'replaceAll' | 'replaceFirst', args: readonly Node[], c: Conversion): string | { readonly why: string } {
  const [from, to] = args.map((node) => c.of(node).literal);
  if (from === undefined || to === undefined) return { why: 'a Java regular expression that is not quoted text: write it as a JavaScript one' };
  const converted = replaceCall(from, to, method === 'replaceAll' ? 'g' : '');
  return typeof converted === 'string' ? converted : { why: `it ${converted.why}` };
}
