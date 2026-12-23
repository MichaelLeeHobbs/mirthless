// Mirth scripts run in Rhino, whose JavaScript has XML in it (E4X) and `for each`. acorn reads the
// rest; this teaches it those, so that a script is read whole or not at all.

import * as acorn from 'acorn';

/** An ESTree node, or one of E4X: `E4XMember` (`a..b`, `a.@b`, `a.*`), `E4XFilter` (`a.(b)`), `E4XLiteral` (`<a/>`) and `E4XNamespace`. A `ForInStatement` with `each` is a `for each`. */
export interface Node {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly [key: string]: unknown;
}

type Building = { -readonly [key in keyof Node]: Node[key] };

/** acorn's own methods, which it leaves out of its types and documents for plugins like this one. */
interface Internals {
  readonly input: string;
  type: acorn.TokenType;
  value: unknown;
  pos: number;
  start: number;
  end: number;
  lastTokEnd: number;
  exprAllowed: boolean;
  next(): void;
  nextToken(): void;
  eat(type: acorn.TokenType): boolean;
  expect(type: acorn.TokenType): void;
  semicolon(): void;
  raise(at: number, message: string): never;
  startNode(): Building;
  startNodeAt(start: number, location: unknown): Building;
  finishNode(node: Building, type: string): Node;
  finishNodeAt(node: Building, type: string, at: number): Node;
  finishToken(type: acorn.TokenType, value?: unknown): void;
  getTokenFromCode(code: number): void;
  parseExpression(): Node;
  parseIdent(liberal: boolean): Node;
  parseStatement(context: unknown, topLevel?: boolean, exports?: unknown): Node;
  parseForStatement(node: Building): Node;
  parseExprAtom(errors: unknown, forInit: unknown, forNew: unknown): Node;
  parseSubscript(base: Node, start: number, location: unknown, ...rest: readonly unknown[]): Node;
}

const token = acorn.tokTypes;
// acorn's types leave the constructor's parameters out.
const AT = new (acorn.TokenType as unknown as new (label: string) => acorn.TokenType)('@');
const AT_CODE = 64;
const EACH = /^\s+each(?=\s*\()/;
const DEFAULT_NAMESPACE = /^default\s+xml\s+namespace\s*=/;

/** Where the tag that starts at `from` ends, past the `>` that is in no quotes and no `{}`. */
function tagEnd(source: string, from: number): number {
  let quote = '';
  let braces = 0;
  for (let at = from + 1; at < source.length; at++) {
    const char = source.charAt(at);
    if (quote !== '') quote = char === quote ? '' : quote;
    else if (char === '{') braces++;
    else if (char === '}') braces--;
    else if (braces > 0) continue;
    else if (char === '"' || char === "'") quote = char;
    else if (char === '>') return at + 1;
  }
  return -1;
}

const WHOLE_PARTS = [['<!--', '-->'], ['<![CDATA[', ']]>'], ['<?', '?>']] as const;

/** Where the XML that starts at `from` ends, or -1. */
function xmlEnd(source: string, from: number): number {
  let depth = 0;
  let at = from;
  do {
    const part = WHOLE_PARTS.find(([open]) => source.startsWith(open, at));
    if (part) {
      const close = source.indexOf(part[1], at);
      if (close === -1) return -1;
      at = close + part[1].length;
    } else if (source[at] === '<') {
      const end = tagEnd(source, at);
      if (end === -1) return -1;
      if (source[at + 1] === '/') depth--;
      else if (source[end - 2] !== '/') depth++;
      at = end;
    } else {
      at++;
    }
  } while (depth > 0 && at < source.length);
  return depth > 0 ? -1 : at;
}

function withE4x(Base: typeof acorn.Parser): typeof acorn.Parser {
  const Parser = class extends (Base as unknown as new (...args: unknown[]) => Internals) {
    override getTokenFromCode(code: number): void {
      if (code !== AT_CODE) { super.getTokenFromCode(code); return; }
      this.pos++;
      this.finishToken(AT);
    }

    override parseStatement(context: unknown, topLevel?: boolean, exports?: unknown): Node {
      if (this.type !== token._default || !DEFAULT_NAMESPACE.test(this.input.slice(this.start, this.start + 200))) return super.parseStatement(context, topLevel, exports);
      const node = this.startNode();
      for (let word = 0; word < 3; word++) this.next();
      this.expect(token.eq);
      node['value'] = this.parseExpression();
      this.semicolon();
      return this.finishNode(node, 'E4XNamespace');
    }

    override parseForStatement(node: Building): Node {
      const each = EACH.exec(this.input.slice(this.end, this.end + 200));
      if (each) {
        node['each'] = true;
        this.pos = this.end + each[0].length;
      }
      return super.parseForStatement(node);
    }

    override parseExprAtom(errors: unknown, forInit: unknown, forNew: unknown): Node {
      if (this.type === token.relational && this.value === '<') return this.xmlLiteral();
      if (this.type === AT) {
        const node = this.startNode();
        return this.e4xName(node);
      }
      return super.parseExprAtom(errors, forInit, forNew);
    }

    override parseSubscript(base: Node, start: number, location: unknown, ...rest: readonly unknown[]): Node {
      if (this.type !== token.dot) return super.parseSubscript(base, start, location, ...rest);
      const node = this.startNodeAt(start, location);
      node['object'] = base;
      this.next();
      if (this.eat(token.parenL)) {
        node['test'] = this.parseExpression();
        this.expect(token.parenR);
        return this.finishNode(node, 'E4XFilter');
      }
      const isPlain = this.type !== token.dot && this.type !== AT && this.type !== token.star && this.type !== token.bracketL;
      if (!isPlain) return this.e4xName(node);
      node['property'] = this.parseIdent(true);
      node['computed'] = false;
      return this.input.startsWith('::', this.start) ? this.e4xNamespaced(node) : this.finishNode(node, 'MemberExpression');
    }

    /** What follows `a.` in E4X: `.b`, `@b`, `*`, `@*` or `@[b]`. */
    private e4xName(node: Building): Node {
      this.eat(token.dot);
      this.eat(AT);
      if (this.eat(token.bracketL)) {
        node['name'] = this.parseExpression();
        this.expect(token.bracketR);
      } else if (!this.eat(token.star)) {
        this.parseIdent(true);
      }
      return this.input.startsWith('::', this.start) ? this.e4xNamespaced(node) : this.finishNode(node, 'E4XMember');
    }

    private e4xNamespaced(node: Building): Node {
      this.expect(token.colon);
      this.expect(token.colon);
      if (!this.eat(token.star)) this.parseIdent(true);
      return this.finishNode(node, 'E4XMember');
    }

    private xmlLiteral(): Node {
      const node = this.startNode();
      const end = xmlEnd(this.input, this.start);
      if (end === -1) this.raise(this.start, 'The XML has no end');
      this.pos = end;
      this.exprAllowed = false;
      this.nextToken();
      this.lastTokEnd = end;
      return this.finishNodeAt(node, 'E4XLiteral', end);
    }
  };
  return Parser as unknown as typeof acorn.Parser;
}

const MirthParser = acorn.Parser.extend(withE4x);
const OPTIONS = { ecmaVersion: 2022, sourceType: 'script', allowReturnOutsideFunction: true } as const;

/** The program of a Mirth script. Throws a `SyntaxError` for one that it cannot read whole. */
export function parseMirthScript(source: string): Node {
  return MirthParser.parse(source, OPTIONS) as unknown as Node;
}

/** Whether a script is JavaScript as GalvaniGraph runs it, in strict mode. */
export function isPlainScript(source: string): boolean {
  try {
    acorn.parse(`(async function () { 'use strict';\n${source}\n})`, { ...OPTIONS, ecmaVersion: 'latest' });
    return true;
  } catch {
    return false;
  }
}
