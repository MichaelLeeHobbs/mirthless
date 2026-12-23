// The tokens of a JavaScript expression in a Mirth step.

export interface Token {
  readonly type: 'name' | 'string' | 'number' | 'regex' | 'punctuation';
  /** As written. */
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** The text a string stands for. */
  readonly value?: string;
}

const SPACE = /\s*/y;
const PATTERNS: ReadonlyArray<readonly [Token['type'], RegExp]> = [
  ['name', /[A-Za-z_$][\w$]*/y],
  ['string', /'(?:[^'\\\n\r]|\\[^\n\r])*'|"(?:[^"\\\n\r]|\\[^\n\r])*"/y],
  ['number', /(?:0|[1-9]\d*)(?:\.\d+)?(?![\w.])/y],
  ['punctuation', /===|!==|==|!=|<=|>=|&&|\|\||[-+*/%()[\].,?:!<>]/y],
];
const REGEX = /\/(?![*/])(?:[^\\/[\n\r]|\\[^\n\r]|\[(?:[^\]\\\n\r]|\\[^\n\r])*\])+\/[gim]*(?!\w)/y;

const ESCAPED: Readonly<Record<string, string>> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' };

/** The text of a quoted JavaScript string. */
function stringValue(literal: string): string {
  return literal.slice(1, -1).replace(/\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([^]))/g, (_all, unicode?: string, hex?: string, char?: string) => {
    const code = unicode ?? hex;
    return code === undefined ? ESCAPED[char ?? ''] ?? char ?? '' : String.fromCharCode(parseInt(code, 16));
  });
}

/** An octal escape such as `'\101'`, which strict code refuses. */
function isOctal(literal: string): boolean {
  return /^(?:[^\\]|\\(?![1-9]|0\d)[^])*$/.exec(literal) === null;
}

export function singleQuoted(text: string): string {
  return `'${JSON.stringify(text).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'`;
}

function match(pattern: RegExp, source: string, at: number): string | null {
  pattern.lastIndex = at;
  return pattern.exec(source)?.[0] ?? null;
}

function tokenAt(source: string, start: number, previous: Token | undefined): Token | null {
  // A slash after a value divides; at the start of an argument it begins a regular expression.
  const startsArgument = previous?.type === 'punctuation' && (previous.text === '(' || previous.text === ',');
  const patterns = startsArgument ? [['regex', REGEX] as const, ...PATTERNS] : PATTERNS;
  for (const [type, pattern] of patterns) {
    const text = match(pattern, source, start);
    if (text === null || (type === 'string' && isOctal(text))) continue;
    return { type, text, start, end: start + text.length, ...(type === 'string' ? { value: stringValue(text) } : {}) };
  }
  return null;
}

/** The tokens, or why the expression has something this does not read. */
export function tokenize(source: string): readonly Token[] | string {
  const tokens: Token[] = [];
  let at = 0;
  while (at < source.length) {
    at += match(SPACE, source, at)?.length ?? 0;
    if (at >= source.length) break;
    const token = tokenAt(source, at, tokens.at(-1));
    if (token === null) return `has ${source.slice(at, at + 12)}, which GalvaniGraph cannot check`;
    tokens.push(token);
    at = token.end;
  }
  return tokens;
}
