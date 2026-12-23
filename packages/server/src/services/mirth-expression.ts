// The JavaScript expressions of Mirth's steps and rules, in GalvaniGraph's API. An expression is read
// token by token and refused, with the reason, at the first thing whose meaning here is not certain.

import { tokenize, type Token } from './mirth-expression-tokens.js';
import {
  fieldRead, fieldTarget, isLoopIndex, listRead, type FieldRead, type FieldTarget, type MessageView, type Part, type ValueKind,
} from './mirth-fields.js';
import { HTTP_ANSWER, HTTP_REQUEST } from './mirth-only-constructs.js';
import { wholeText } from './mirth-whole-text.js';

/** An Iterator around the expression. */
export interface Loop {
  readonly variable: string;
  readonly message: 'msg' | 'tmp';
  /** What it goes through, with its variable, as the `part` of a `Requirement` has it: that is always there. Null when nothing needs to know. */
  readonly part: string | null;
}

export interface MessageViews {
  readonly msg: MessageView;
  readonly tmp: MessageView;
  readonly loops?: readonly Loop[];
  /** Whether a field with several values is the text of them all, as in Mirth, and not the first. Such a script needs `withTextHelpers`. */
  readonly wholeText?: boolean;
}

export type ConvertedExpression =
  | { readonly kind: 'text'; readonly text: string }
  /** The whole expression is one field of `msg`. */
  | { readonly kind: 'field'; readonly path: string; readonly script: string; readonly canThrow: boolean }
  | { readonly kind: 'script'; readonly script: string; readonly canThrow: boolean }
  | { readonly kind: 'refused'; readonly why: string };

/** What becomes of an expression that names a segment or repetition that is not there, which fails in Mirth. */
export type OnMissing = 'empty' | 'throw';

export interface MessageTarget extends FieldTarget {
  readonly message: 'msg' | 'tmp';
  /** The names and numbers it has inside an Iterator, which makes what is not there; else null. */
  readonly loopParts: readonly Part[] | null;
}

export interface IteratedList {
  readonly loop: Loop;
  /** JavaScript of how many times. */
  readonly count: string;
  /** JavaScript of when Mirth fails before the first time, and the statement that does. */
  readonly failsWhen: readonly string[];
  readonly error: string;
}

const TEXT_METHODS: Readonly<Record<string, ValueKind>> = {
  toString: 'text' as const, trim: 'text', toUpperCase: 'text', toLowerCase: 'text', substring: 'text', substr: 'text', slice: 'text',
  charAt: 'text', concat: 'text', replace: 'text', split: 'list', indexOf: 'number', lastIndexOf: 'number', startsWith: 'other', endsWith: 'other',
};
const METHODS: Readonly<Record<ValueKind, Readonly<Record<string, ValueKind>>>> = {
  text: TEXT_METHODS,
  // Java's substring throws past the end, and its replace, split and length are not JavaScript's.
  java: { toString: 'java' as const, trim: 'java', toUpperCase: 'java', toLowerCase: 'java', concat: 'java', indexOf: 'number', lastIndexOf: 'number', startsWith: 'other', endsWith: 'other' },
  js: { ...TEXT_METHODS, join: 'text' },
  list: { join: 'text' },
  number: { toString: 'text' as const, toFixed: 'text' },
  other: {},
};
const HAS_LENGTH: ReadonlySet<ValueKind> = new Set(['text', 'js', 'list']);
const HAS_INDEX: ReadonlySet<ValueKind> = new Set(['list', 'js']);

const FUNCTIONS: Readonly<Record<string, ValueKind>> = { String: 'text', Number: 'number', parseInt: 'number', parseFloat: 'number', isNaN: 'other' };
const CONSTANTS: ReadonlySet<string> = new Set(['true', 'false', 'null', 'undefined']);
const OPERATORS: ReadonlySet<string> = new Set(['+', '-', '*', '/', '%', '==', '!=', '===', '!==', '<', '>', '<=', '>=', '&&', '||', '?', ':']);
const PREFIXES: ReadonlySet<string> = new Set(['!', '-', '+']);
/** A Java string is never `===` to text in Rhino, and always true, the empty one too. */
const WRONG_FOR_JAVA: ReadonlySet<string> = new Set(['===', '!==', '&&', '||', '?', '!']);
const CONDITIONAL: ReadonlySet<string> = new Set(['&&', '||', '?']);
/** Whose fields a loop can number. */
const NUMBERED: ReadonlySet<MessageView['kind']> = new Set(['hl7', 'xml', 'object', 'rows']);

export const MAP_SHORTCUTS: Readonly<Record<string, string>> = {
  $: '$', $c: '$c', $co: '$co', $g: '$g', $gc: '$gc', $r: '$r', $s: '$s', $cfg: '$cfg',
};
export const MAP_OBJECTS: Readonly<Record<string, string>> = {
  channelMap: '$c', connectorMap: '$co', globalMap: '$g', globalChannelMap: '$gc', responseMap: '$r', sourceMap: '$s', configurationMap: '$cfg',
};

/** Source map names that mean the same here. */
const SHARED_SOURCE_NAMES: ReadonlySet<string> = new Set(['originalFilename', 'fileSize', 'remoteAddress', 'remotePort', 'localPort', 'method']);
/** Those that Mirth's connectors set and GalvaniGraph's do not, or set to something else. */
const MIRTH_SOURCE_NAMES: ReadonlySet<string> = new Set([
  'contextPath', 'fileDirectory', 'fileLastModified', 'headers', 'localAddress', 'parameters', 'pollComplete', 'pollId', 'pollSequenceId', 'protocol', 'query', 'uri', 'url',
]);

const HTTP_REQUEST_NAMES: ReadonlySet<string> = new Set(['headers', 'parameters']);
/** What an HTTP Sender puts in the connector map. */
const HTTP_ANSWER_NAMES: ReadonlySet<string> = new Set(['responseHeaders', 'responseStatusLine']);

function isLookup(name: string): boolean {
  return Object.hasOwn(MAP_SHORTCUTS, name) || Object.hasOwn(MAP_OBJECTS, name);
}

/** Whether an expression has a meaning of its own for the name. */
export function isKnownName(name: string): boolean {
  return isLookup(name) || Object.hasOwn(FUNCTIONS, name) || CONSTANTS.has(name);
}

/** Why a map does not have here what Mirth's connectors put in it under the name, or null. */
export function whyNotInMap(shortcut: string, variable: string): string | null {
  if ((shortcut === '$' || shortcut === '$co') && HTTP_ANSWER_NAMES.has(variable)) return HTTP_ANSWER;
  const isMirths = shortcut === '$s' ? !SHARED_SOURCE_NAMES.has(variable) : shortcut === '$' && MIRTH_SOURCE_NAMES.has(variable);
  if (!isMirths) return null;
  return HTTP_REQUEST_NAMES.has(variable) ? HTTP_REQUEST : "GalvaniGraph's source map does not have it, or means something else by it";
}

/** Whether the operator beside an E4X element and quoted text makes text of the element. A missing one is not `==` to empty text. */
function joinsText(operator: Token | undefined, text: Token | undefined): boolean {
  if (text?.type !== 'string') return false;
  return operator?.text === '+' || ((operator?.text === '==' || operator?.text === '!=') && text.value !== '');
}

interface Frame {
  readonly call: boolean;
  readonly result: ValueKind;
}

interface NamedField {
  readonly parts: readonly Part[];
  /** How many tokens name it, `msg` included. */
  readonly length: number;
}

class ExpressionReader {
  private at = 0;
  private wantsValue = true;
  private why: string | null = null;
  private field: string | null = null;
  private canThrow = false;
  /** Conditions under which Mirth's expression fails. */
  private readonly failsWhen = new Set<string>();
  private readonly frames: Frame[] = [];
  private readonly out: string[] = [];

  constructor(
    private readonly tokens: readonly Token[],
    private readonly source: string,
    private readonly views: MessageViews,
    private readonly onMissing: OnMissing,
  ) {}

  private get loops(): readonly Loop[] {
    return this.views.loops ?? [];
  }

  /** The field that the whole expression is, to be set. */
  target(): MessageTarget | string {
    const message = this.tokens[0]?.text;
    if (message !== 'msg' && message !== 'tmp') return `is ${this.source}, which is no field of msg or tmp`;
    const { parts, length } = this.namedField();
    if (length !== this.tokens.length) return `is ${this.source}, which is not only a field`;
    const view = this.views[message];
    // Inside an Iterator, Mirth makes the objects above a field of JSON too.
    if (NUMBERED.has(view.kind) && (parts.some(isLoopIndex) || (this.loops.length > 0 && view.kind === 'object'))) return { message, path: null, isOnlyRow: false, loopParts: parts };
    const target = fieldTarget(view, parts, this.source);
    return typeof target === 'string' ? target : { message, loopParts: null, ...target };
  }

  /** What an Iterator goes through, which is the whole expression, with the Iterator's `variable`. */
  list(variable: string): IteratedList | string {
    const message = this.tokens[0]?.text;
    if (message !== 'msg' && message !== 'tmp') return `is ${this.source}, which is no part of msg or tmp`;
    const { parts, length } = this.namedField();
    if (length !== this.tokens.length) return `is ${this.source}, which is not only a part of the message`;
    const list = listRead(message, this.views[message], parts, variable, this.source);
    if (typeof list === 'string') return list;
    this.require(message, list);
    return { loop: { variable, message, part: list.part }, count: list.count, failsWhen: [...this.failsWhen], error: this.missingError() };
  }

  read(): ConvertedExpression {
    while (this.at < this.tokens.length && this.why === null) {
      if (this.wantsValue) this.value();
      else this.operator();
    }
    if (this.why === null && (this.wantsValue || this.frames.length > 0)) this.why = 'is not a complete expression';
    this.why ??= this.operatorProblem();
    return this.why === null ? this.result() : { kind: 'refused', why: this.why };
  }

  private result(): ConvertedExpression {
    const script = this.guarded(this.out.join('').trim());
    if (this.field !== null) return { kind: 'field', path: this.field, script, canThrow: this.canThrow };
    return { kind: 'script', script, canThrow: this.canThrow };
  }

  private missingError(): string {
    return `throw new Error(${JSON.stringify(`The message has not all that ${this.source} names`)});`;
  }

  private guarded(script: string): string {
    if (this.failsWhen.size === 0) return script;
    const missing = this.onMissing === 'empty' ? "''" : `(() => { ${this.missingError()} })()`;
    return `${[...this.failsWhen].join(' || ')} ? ${missing} : ${script}`;
  }

  /** What an operator is refused for, whatever stands beside it. */
  private operatorProblem(): string | null {
    const has = (texts: ReadonlySet<string>): string | undefined => this.tokens.find(({ type, text }) => type === 'punctuation' && texts.has(text))?.text;
    const wrong = this.tokens.some((token) => this.readsJava(token)) ? has(WRONG_FOR_JAVA) : undefined;
    if (wrong !== undefined) return `uses ${wrong} with a map variable or a text message, which are objects in Mirth and so always true and never equal to text`;
    const conditional = this.failsWhen.size > 0 ? has(CONDITIONAL) : undefined;
    return conditional === undefined ? null : `uses ${conditional} with a segment or repetition named by its index`;
  }

  private readsJava({ type, text }: Token): boolean {
    if (type !== 'name') return false;
    return isLookup(text) || ((text === 'msg' || text === 'tmp') && this.views[text].kind === 'text');
  }

  private refuse(why: string): null {
    this.why = why;
    return null;
  }

  private is(offset: number, text: string): boolean {
    const token = this.tokens[this.at + offset];
    return token?.type === 'punctuation' && token.text === text;
  }

  private isName(offset: number, text: string): boolean {
    return this.tokens[this.at + offset]?.text === text;
  }

  /** The next `count` tokens, as written or as `text`, with the space before them. */
  private emit(count: number, text?: string): void {
    const first = this.tokens[this.at]!;
    const last = this.tokens[this.at + count - 1]!;
    const before = this.at === 0 ? '' : this.source.slice(this.tokens[this.at - 1]!.end, first.start);
    this.out.push(before, text ?? this.source.slice(first.start, last.end));
    this.at += count;
  }

  private value(): void {
    const token = this.tokens[this.at]!;
    if (token.type === 'name') { this.name(token.text); return; }
    if (token.type === 'string') { this.emit(1); this.after('text'); return; }
    if (token.type === 'number' || (token.type === 'regex' && this.frames.at(-1)?.call === true)) {
      this.emit(1);
      this.wantsValue = false;
      return;
    }
    if (this.is(0, '(')) { this.frames.push({ call: false, result: 'other' }); this.emit(1); return; }
    if (PREFIXES.has(token.text)) { this.emit(1); return; }
    this.why = `has ${token.text} where a value belongs`;
  }

  private name(name: string): void {
    if (name === 'msg' || name === 'tmp') { this.message(name); return; }
    if (isLookup(name)) { this.lookup(name); return; }
    if (CONSTANTS.has(name)) { this.emit(1); this.wantsValue = false; return; }
    if (this.isLoopVariable(name)) { this.emit(1); this.after('number'); return; }
    if (Object.hasOwn(FUNCTIONS, name) && this.is(1, '(')) {
      this.frames.push({ call: true, result: FUNCTIONS[name]! });
      this.emit(2);
      return;
    }
    this.why = `uses ${name}, which GalvaniGraph does not have or cannot check`;
  }

  /** `$('x')` is empty text in Mirth for a name in no map, and the map functions and `get` give null. */
  private lookup(name: string): void {
    const isObject = Object.hasOwn(MAP_OBJECTS, name);
    if (isObject && !(this.is(1, '.') && this.isName(2, 'get'))) { this.why = `uses ${name} for something else than get`; return; }
    const open = isObject ? 3 : 1;
    const key = this.onlyText(open);
    if (key === null) { this.why = `does not look up one name with ${name}`; return; }
    const shortcut = isObject ? MAP_OBJECTS[name]! : MAP_SHORTCUTS[name]!;
    const variable = key.value ?? '';
    const missing = whyNotInMap(shortcut, variable);
    if (missing !== null) { this.why = `reads "${variable}": ${missing}`; return; }
    this.emit(open + 3, `(${shortcut}(${key.text}) ?? ${shortcut === '$' ? "''" : 'null'})`);
    this.after('java');
  }

  /** The quoted text that is all there is in the parentheses at `offset`. */
  private onlyText(offset: number): Token | null {
    const key = this.tokens[this.at + offset + 1];
    return this.is(offset, '(') && key?.type === 'string' && this.is(offset + 2, ')') ? key : null;
  }

  private message(name: 'msg' | 'tmp'): void {
    const view = this.views[name];
    const { parts, length } = this.namedField();
    const source = this.source.slice(this.tokens[this.at]!.start, this.tokens[this.at + length - 1]!.end);
    const read = fieldRead(name, view, parts, source);
    if (typeof read === 'string') { this.why = read; return; }
    // E4X, which without toString() is a list of elements and not its text.
    const isXml = view.kind !== 'object' && view.kind !== 'text';
    const asText = isXml && this.callsToString(length);
    if (isXml && !asText && !this.readAsText(length)) { this.why = `uses ${source} as XML; Mirth reads its text only with toString()`; return; }
    this.canThrow ||= view.kind === 'object' || view.kind === 'rows';
    const script = (this.views.wholeText === true ? wholeText(name, view, parts) : null) ?? read.script;
    this.emitField(name, { ...read, script }, { source, count: asText ? length + 4 : length });
  }

  private emitField(name: 'msg' | 'tmp', read: FieldRead, { source, count }: { readonly source: string; readonly count: number }): void {
    const whole = this.at === 0 && count === this.tokens.length;
    if (whole && name === 'msg') this.field = read.path;
    // An element with elements in it has no text, and here the whole expression would be empty then and say nothing.
    if (!whole && this.onMissing === 'empty' && this.views[name].kind === 'xml') { this.why = `reads ${source} of an XML message inside a larger expression`; return; }
    // A field that is the whole expression is only empty when what it names is not there, unless that fails.
    if (!whole || this.onMissing === 'throw') this.require(name, read);
    this.emit(count, read.script);
    this.after(read.kind);
  }

  private isLoopVariable(name: string): boolean {
    return this.loops.some(({ variable }) => variable === name);
  }

  private require(name: 'msg' | 'tmp', { requires = [] }: Pick<FieldRead, 'requires'>): void {
    for (const { part, missing } of requires) {
      if (!this.loops.some((loop) => loop.message === name && loop.part === part)) this.failsWhen.add(missing);
    }
  }

  private namedField(): NamedField {
    const parts: Part[] = [];
    let length = 1;
    for (let part = this.part(length); part !== null; part = this.part(length)) {
      parts.push(part.value);
      length += part.tokens;
    }
    return { parts, length };
  }

  /** The name or index at `offset` that goes one level deeper. */
  private part(offset: number): { readonly value: Part; readonly tokens: number } | null {
    const next = this.tokens[this.at + offset + 1];
    if (next === undefined) return null;
    if (this.is(offset, '.')) return this.isMember(offset, next) ? { value: next.text, tokens: 2 } : null;
    const value = this.is(offset, '[') && this.is(offset + 2, ']') ? this.partInBrackets(next) : null;
    return value === null ? null : { value, tokens: 3 };
  }

  private partInBrackets({ type, text, value }: Token): Part | null {
    if (type === 'string') return value ?? '';
    if (type === 'name') return this.isLoopVariable(text) ? { variable: text } : null;
    return type === 'number' && /^\d+$/.test(text) ? Number(text) : null;
  }

  /** A name that is called is a method, and no field. */
  private isMember(offset: number, { type, text }: Token): boolean {
    return type === 'name' && text !== 'length' && !this.is(offset + 2, '(');
  }

  private callsToString(offset: number): boolean {
    return this.is(offset, '.') && this.isName(offset + 1, 'toString') && this.is(offset + 2, '(') && this.is(offset + 3, ')');
  }

  /**
   * Whether E4X makes text of the element at this place: alone, in `String()`, or beside quoted
   * text.
   */
  private readAsText(length: number): boolean {
    const end = this.at + length;
    if (this.at === 0 && end === this.tokens.length) return true;
    if (this.is(-1, '(') && this.isName(-2, 'String') && this.is(length, ')')) return true;
    return joinsText(this.tokens[end], this.tokens[end + 1]) || joinsText(this.tokens[this.at - 1], this.tokens[this.at - 2]);
  }

  /** What follows a value: methods, `length` and an index. */
  private after(kind: ValueKind): void {
    this.wantsValue = false;
    let now: ValueKind | null = kind;
    while (now !== null && (this.is(0, '.') || this.is(0, '['))) now = this.is(0, '[') ? this.index(now) : this.member(now);
  }

  private index(kind: ValueKind): ValueKind | null {
    if (!HAS_INDEX.has(kind) || this.tokens[this.at + 1]?.type !== 'number' || !this.is(2, ']')) return this.refuse('has an index GalvaniGraph cannot check');
    this.emit(3);
    this.canThrow = true;
    return 'text';
  }

  private member(kind: ValueKind): ValueKind | null {
    const name = this.tokens[this.at + 1]?.text ?? '';
    const result = Object.hasOwn(METHODS[kind], name) ? METHODS[kind][name] : undefined;
    if (result !== undefined && this.is(2, '(')) return this.method(result);
    if (name !== 'length' || this.is(2, '(') || !HAS_LENGTH.has(kind)) return this.refuse(`uses .${name} on a value where it may not do what it does in Mirth`);
    this.emit(2);
    return 'number';
  }

  /** Null once the arguments of the method are to be read. */
  private method(result: ValueKind): ValueKind | null {
    this.canThrow = true;
    const empty = this.is(3, ')');
    this.emit(empty ? 4 : 3);
    if (empty) return result;
    this.frames.push({ call: true, result });
    this.wantsValue = true;
    return null;
  }

  private operator(): void {
    const token = this.tokens[this.at]!;
    if (this.is(0, ')') && this.frames.length > 0) {
      const frame = this.frames.pop()!;
      this.emit(1);
      this.after(frame.result);
      return;
    }
    if (token.type !== 'punctuation' || !(OPERATORS.has(token.text) || (token.text === ',' && this.frames.at(-1)?.call === true))) {
      this.why = `has ${token.text} where an operator belongs`;
      return;
    }
    this.emit(1);
    this.wantsValue = true;
  }
}

function withoutSemicolon(expression: string): string {
  return expression.trim().replace(/;$/, '').trimEnd();
}

/** The field left of a `=`, or what it is instead. */
export function convertTarget(expression: string, views: MessageViews): MessageTarget | string {
  const source = withoutSemicolon(expression);
  const tokens = tokenize(source);
  return typeof tokens === 'string' ? tokens : new ExpressionReader(tokens, source, views, 'throw').target();
}

/** What an Iterator with that variable goes through, or why GalvaniGraph cannot. */
export function convertList(expression: string, variable: string, views: MessageViews): IteratedList | string {
  const source = withoutSemicolon(expression);
  const tokens = tokenize(source);
  return typeof tokens === 'string' ? tokens : new ExpressionReader(tokens, source, views, 'throw').list(variable);
}

/** Whether an expression has an `&&`, `||` or `?` outside of parentheses, which groups with what is written beside it. */
export function isConditional(expression: string): boolean {
  const tokens = tokenize(expression);
  if (typeof tokens === 'string') return false;
  let depth = 0;
  for (const { type, text } of tokens) {
    if (type !== 'punctuation') continue;
    if (text === '(' || text === '[') depth += 1;
    if (text === ')' || text === ']') depth -= 1;
    if (depth === 0 && CONDITIONAL.has(text)) return true;
  }
  return false;
}

export function convertExpression(expression: string, views: MessageViews, onMissing: OnMissing = 'empty'): ConvertedExpression {
  const source = withoutSemicolon(expression);
  if (source === '') return { kind: 'text', text: '' };
  const tokens = tokenize(source);
  if (typeof tokens === 'string') return { kind: 'refused', why: tokens };
  const [only] = tokens;
  if (tokens.length === 1 && only?.type === 'string') return { kind: 'text', text: only.value ?? '' };
  return new ExpressionReader(tokens, source, views, onMissing).read();
}
