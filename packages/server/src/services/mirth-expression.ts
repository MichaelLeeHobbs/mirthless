// The JavaScript expressions of Mirth's Mapper steps, in GalvaniGraph's API. An expression is read
// token by token and refused, with the reason, at the first thing whose meaning here is not certain.

import { singleQuoted, tokenize, type Token } from './mirth-expression-tokens.js';

/** What `msg` or `tmp` is here, where Mirth reads it as E4X XML or a JavaScript object. */
export type MessageView =
  | { readonly kind: 'hl7' | 'object' | 'row' | 'rows' | 'text' }
  /** Mirth's `msg` is the root element, and here it holds the root element. */
  | { readonly kind: 'xml'; readonly root: string }
  | { readonly kind: 'unreadable'; readonly why: string };

export interface MessageViews {
  readonly msg: MessageView;
  readonly tmp: MessageView;
}

export type ConvertedExpression =
  | { readonly kind: 'text'; readonly text: string }
  /** The whole expression is one field of `msg`: `script` is null where only a step can read it. */
  | { readonly kind: 'field'; readonly path: string; readonly script: string | null }
  | { readonly kind: 'script'; readonly script: string; readonly canThrow: boolean }
  | { readonly kind: 'refused'; readonly why: string };

/** `java` is a value from a map, which is a Java string in Mirth and stays one; `js` a value out of a JSON message. */
type ValueKind = 'text' | 'java' | 'js' | 'list' | 'number' | 'other';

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

const FUNCTIONS: Readonly<Record<string, ValueKind>> = { String: 'text', Number: 'number', parseInt: 'number', parseFloat: 'number', isNaN: 'other' };
const CONSTANTS: ReadonlySet<string> = new Set(['true', 'false', 'null', 'undefined']);
const OPERATORS: ReadonlySet<string> = new Set(['+', '-', '*', '/', '%', '==', '!=', '===', '!==', '<', '>', '<=', '>=', '&&', '||', '?', ':']);
const PREFIXES: ReadonlySet<string> = new Set(['!', '-', '+']);
/** A Java string is never `===` to text in Rhino, and always true, the empty one too. */
const WRONG_FOR_JAVA: ReadonlySet<string> = new Set(['===', '!==', '&&', '||', '?', '!']);
const CONDITIONAL: ReadonlySet<string> = new Set(['&&', '||', '?']);

const MAP_SHORTCUTS: Readonly<Record<string, string>> = {
  $: '$', $c: '$c', $co: '$co', $g: '$g', $gc: '$gc', $r: '$r', $s: '$s', $cfg: '$cfg',
};
const MAP_OBJECTS: Readonly<Record<string, string>> = {
  channelMap: '$c', connectorMap: '$co', globalMap: '$g', globalChannelMap: '$gc', responseMap: '$r', sourceMap: '$s', configurationMap: '$cfg',
};

/** Source map names that mean the same here. */
const SHARED_SOURCE_NAMES: ReadonlySet<string> = new Set(['originalFilename', 'fileSize', 'remoteAddress', 'remotePort', 'localPort', 'method']);
/** Those that Mirth's connectors set and GalvaniGraph's do not, or set to something else. */
const MIRTH_SOURCE_NAMES: ReadonlySet<string> = new Set([
  'contextPath', 'fileDirectory', 'fileLastModified', 'headers', 'localAddress', 'parameters', 'pollComplete', 'pollId', 'pollSequenceId', 'protocol', 'query', 'uri', 'url',
]);

type Part = string | number;

interface FieldRead {
  /** For a Mapper step; null when it has no path for the field. */
  readonly path: string | null;
  readonly script: string | null;
  readonly kind: ValueKind;
  /** What must be in the message: without it Mirth's whole expression fails, and not only this field is empty. */
  readonly requires?: readonly string[];
}

const HL7_SEGMENT = /^[A-Z][A-Z0-9]{2}$/;

/**
 * The path of `['PID']['PID.3'][1]['PID.3.1']`, whose indexes count from 0 and a path's from 1.
 * Where Mirth's names match several fields it reads all of them, as XML; the path reads the first.
 */
function hl7Path(parts: readonly Part[]): string | null {
  const segment = parts[0];
  if (typeof segment !== 'string' || !HL7_SEGMENT.test(segment)) return null;
  let path = segment;
  let name = segment;
  let depth = 0;
  let indexed = false;
  for (const part of parts.slice(1)) {
    if (typeof part === 'number') {
      if (indexed || depth > 1) return null;
      indexed = true;
      path += `[${String(part + 1)}]`;
      continue;
    }
    if (!part.startsWith(`${name}.`) || !/^[1-9]\d*$/.test(part.slice(name.length + 1))) return null;
    path += part.slice(name.length);
    name = part;
    depth += 1;
    indexed = false;
  }
  // A field holds components, so it is XML in Mirth and not a value; the two that hold the delimiters are.
  return (depth > 1 && depth < 4) || name === 'MSH.1' || name === 'MSH.2' ? path : null;
}

/** The segments and repetitions a path names by index, as in `OBX[2]` and `PID.3[1]`. */
function indexedParts(path: string): readonly string[] {
  return [...path.matchAll(/\]/g)].map((end) => path.slice(0, end.index + 1));
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function memberChain(base: string, parts: readonly Part[]): string {
  return parts.reduce<string>((chain, part) => {
    if (typeof part === 'number') return `${chain}[${String(part)}]`;
    return IDENTIFIER.test(part) ? `${chain}.${part}` : `${chain}[${singleQuoted(part)}]`;
  }, base);
}

/** A dotted path, or null where a name of it holds a dot. */
function dotted(parts: readonly Part[]): string | null {
  return parts.some((part) => part === '' || String(part).includes('.')) ? null : parts.join('.');
}

function xmlPath(root: string, parts: readonly Part[]): string | null {
  const names = parts.map((part) => (typeof part === 'string' && part.startsWith('@') ? `@_${part.slice(1)}` : part));
  return parts.length === 0 || names.some((name) => /[:*]/.test(String(name))) ? null : dotted([root, ...names]);
}

/** `['row'][1]['name']` of a Delimited message; without an index, the first row. */
function rowRead(name: string, parts: readonly Part[]): FieldRead | null {
  const [row, index, column] = parts.length === 2 ? [parts[0], null, parts[1]] : parts;
  if (parts.length > 3 || row !== 'row' || typeof index === 'string' || index === undefined || typeof column !== 'string') return null;
  const read = `[${singleQuoted(column)}]`;
  // A row that is not there fails the expression in Mirth when it is named by its index.
  return { path: dotted([index ?? 0, column]), script: `(${name}${index === null ? '[0]?.' : `[${String(index)}]`}${read} ?? '').trim()`, kind: 'text' };
}

/** Mirth has the names of the columns in lower case, whatever the database calls them. */
function columnRead(name: string, parts: readonly Part[]): FieldRead | null {
  const [column] = parts;
  if (parts.length > 1 || typeof column !== 'string') return null;
  const found = `Object.entries(${name}).find(([column]) => column.toLowerCase() === ${singleQuoted(column)})`;
  return { path: null, script: `String(${found}?.[1] ?? '').trim()`, kind: 'text' };
}

function hl7Read(name: string, parts: readonly Part[]): FieldRead | null {
  const path = hl7Path(parts);
  return path === null ? null : { path, script: `(${name}.get('${path}') ?? '').trim()`, kind: 'text', requires: indexedParts(path) };
}

/** A field as GalvaniGraph reads it, or why it cannot. `source` is the expression as Mirth has it. */
function fieldRead(name: string, view: MessageView, parts: readonly Part[], source: string): FieldRead | string {
  if (view.kind === 'unreadable') return view.why;
  if (view.kind === 'text') return parts.length === 0 ? { path: null, script: name, kind: 'text' } : 'reads a field of a message that is text here';
  if (parts.length === 0) return 'uses the whole message';
  switch (view.kind) {
    case 'object':
      return { path: dotted(parts), script: memberChain(name, parts), kind: 'js' };
    case 'hl7':
      return hl7Read(name, parts) ?? `reads ${source}, which is not one value of an HL7 message`;
    case 'row':
      return columnRead(name, parts) ?? `reads ${source}, which is not a column of a row`;
    case 'rows':
      return rowRead(name, parts) ?? `reads ${source}, which is not a column of a row`;
    case 'xml': {
      const path = xmlPath(view.root, parts);
      return path === null ? `reads ${source}, which has no path here` : { path, script: null, kind: 'text' };
    }
  }
}

interface Frame {
  readonly call: boolean;
  readonly result: ValueKind;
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

  constructor(private readonly tokens: readonly Token[], private readonly source: string, private readonly views: MessageViews) {}

  /** What an operator is refused for, whatever stands beside it. */
  private operatorProblem(): string | null {
    const has = (texts: ReadonlySet<string>): string | undefined => this.tokens.find(({ type, text }) => type === 'punctuation' && texts.has(text))?.text;
    const readsJava = this.tokens.some(({ type, text }) => type === 'name'
      && (Object.hasOwn(MAP_SHORTCUTS, text) || Object.hasOwn(MAP_OBJECTS, text) || ((text === 'msg' || text === 'tmp') && this.views[text].kind === 'text')));
    const wrong = readsJava ? has(WRONG_FOR_JAVA) : undefined;
    if (wrong !== undefined) return `uses ${wrong} with a map variable or a text message, which are objects in Mirth and so always true and never equal to text`;
    const conditional = this.failsWhen.size > 0 ? has(CONDITIONAL) : undefined;
    return conditional === undefined ? null : `uses ${conditional} with a segment or repetition named by its index`;
  }

  private guarded(script: string): string {
    return this.failsWhen.size === 0 ? script : `${[...this.failsWhen].join(' || ')} ? '' : ${script}`;
  }

  read(): ConvertedExpression {
    while (this.at < this.tokens.length && this.why === null) {
      if (this.wantsValue) this.value();
      else this.operator();
    }
    if (this.why === null && (this.wantsValue || this.frames.length > 0)) this.why = 'is not a complete expression';
    this.why ??= this.operatorProblem();
    if (this.why !== null) return { kind: 'refused', why: this.why };
    const script = this.out.join('').trim();
    if (this.field !== null) return { kind: 'field', path: this.field, script: script === '' ? null : script };
    return { kind: 'script', script: this.guarded(script), canThrow: this.canThrow };
  }

  private is(offset: number, text: string): boolean {
    const token = this.tokens[this.at + offset];
    return token?.type === 'punctuation' && token.text === text;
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
    if (Object.hasOwn(MAP_SHORTCUTS, name) || Object.hasOwn(MAP_OBJECTS, name)) { this.lookup(name); return; }
    if (CONSTANTS.has(name)) { this.emit(1); this.wantsValue = false; return; }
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
    if (isObject && !(this.is(1, '.') && this.tokens[this.at + 2]?.text === 'get')) { this.why = `uses ${name} for something else than get`; return; }
    const open = isObject ? 3 : 1;
    const key = this.tokens[this.at + open + 1];
    if (!this.is(open, '(') || key?.type !== 'string' || !this.is(open + 2, ')')) { this.why = `does not look up one name with ${name}`; return; }
    const shortcut = isObject ? MAP_OBJECTS[name]! : MAP_SHORTCUTS[name]!;
    const variable = key.value ?? '';
    if ((shortcut === '$s' && !SHARED_SOURCE_NAMES.has(variable)) || (shortcut === '$' && MIRTH_SOURCE_NAMES.has(variable))) {
      this.why = `reads "${variable}", which GalvaniGraph's source map does not have or means something else by`;
      return;
    }
    this.emit(open + 3, `(${shortcut}(${key.text}) ?? ${shortcut === '$' ? "''" : 'null'})`);
    this.after('java');
  }

  private message(name: 'msg' | 'tmp'): void {
    const view = this.views[name];
    const start = this.at;
    const parts: Part[] = [];
    let length = 1;
    for (let part = this.part(length); part !== null; part = this.part(length)) {
      parts.push(part.value);
      length += part.tokens;
    }
    const source = this.source.slice(this.tokens[start]!.start, this.tokens[start + length - 1]!.end);
    const read = fieldRead(name, view, parts, source);
    if (typeof read === 'string') { this.why = read; return; }
    const asText = this.is(length, '.') && this.tokens[start + length + 1]?.text === 'toString' && this.is(length + 2, '(') && this.is(length + 3, ')');
    // E4X, which without toString() is a list of elements and not its text.
    const isXml = view.kind !== 'object' && view.kind !== 'text';
    const total = asText && isXml ? length + 4 : length;
    if (isXml && !asText && !this.readAsText(length)) { this.why = `uses ${source} as XML; Mirth reads its text only with toString()`; return; }
    const whole = start === 0 && total === this.tokens.length;
    if (whole && name === 'msg') this.field = read.path;
    if (read.script === null && this.field === null) { this.why = `reads ${source} of an XML message inside a larger expression`; return; }
    if (!whole) this.require(name, read.requires ?? [], source);
    this.canThrow ||= view.kind === 'object' || view.kind === 'rows';
    this.emit(total, read.script ?? '');
    this.after(read.kind);
  }

  private require(name: string, paths: readonly string[], source: string): void {
    for (const path of paths) {
      // An empty first repetition is there in Mirth and a field past the end of its segment is not; here they look the same.
      if (path.endsWith('[1]') && path.includes('.')) this.why = `reads ${source} by the index of its first repetition inside a larger expression`;
      this.failsWhen.add(`${name}.getRaw('${path}') === undefined`);
    }
  }

  /** The name or index at `offset` that goes one level deeper. A name that is called is a method. */
  private part(offset: number): { readonly value: Part; readonly tokens: number } | null {
    const next = this.tokens[this.at + offset + 1];
    if (this.is(offset, '[') && this.is(offset + 2, ']')) {
      if (next?.type === 'string') return { value: next.value ?? '', tokens: 3 };
      if (next?.type === 'number' && /^\d+$/.test(next.text)) return { value: Number(next.text), tokens: 3 };
    }
    if (this.is(offset, '.') && next?.type === 'name' && next.text !== 'length' && !this.is(offset + 2, '(')) return { value: next.text, tokens: 2 };
    return null;
  }

  /**
   * Whether E4X makes text of the element at this place: alone, in `String()`, or beside quoted
   * text. A missing element is not `==` to empty text.
   */
  private readAsText(length: number): boolean {
    const end = this.at + length;
    if (this.at === 0 && end === this.tokens.length) return true;
    if (this.is(-1, '(') && this.tokens[this.at - 2]?.text === 'String' && this.is(length, ')')) return true;
    const joins = (operator: Token | undefined, text: Token | undefined): boolean =>
      text?.type === 'string' && (operator?.text === '+' || ((operator?.text === '==' || operator?.text === '!=') && text.value !== ''));
    return joins(this.tokens[end], this.tokens[end + 1]) || joins(this.tokens[this.at - 1], this.tokens[this.at - 2]);
  }

  /** What follows a value: methods, `length` and an index. */
  private after(kind: ValueKind): void {
    let now = kind;
    this.wantsValue = false;
    while (this.is(0, '.') || this.is(0, '[')) {
      const next = this.tokens[this.at + 1];
      if (this.is(0, '[')) {
        if ((now !== 'list' && now !== 'js') || next?.type !== 'number' || !this.is(2, ']')) { this.why = 'has an index GalvaniGraph cannot check'; return; }
        this.emit(3);
        now = 'text';
        this.canThrow = true;
      } else if (next?.text === 'length' && !this.is(2, '(') && HAS_LENGTH.has(now)) {
        this.emit(2);
        now = 'number';
      } else {
        const result = Object.hasOwn(METHODS[now], next?.text ?? '') ? METHODS[now][next?.text ?? ''] : undefined;
        if (result === undefined || !this.is(2, '(')) { this.why = `uses .${next?.text ?? ''} on a value where it may not do what it does in Mirth`; return; }
        this.canThrow = true;
        const empty = this.is(3, ')');
        this.emit(empty ? 4 : 3);
        if (!empty) { this.frames.push({ call: true, result }); this.wantsValue = true; return; }
        now = result;
      }
    }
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

export function convertExpression(expression: string, views: MessageViews): ConvertedExpression {
  const source = expression.trim().replace(/;$/, '').trimEnd();
  if (source === '') return { kind: 'text', text: '' };
  const tokens = tokenize(source);
  if (typeof tokens === 'string') return { kind: 'refused', why: tokens };
  const [only] = tokens;
  if (tokens.length === 1 && only?.type === 'string') return { kind: 'text', text: only.value ?? '' };
  return new ExpressionReader(tokens, source, views).read();
}
