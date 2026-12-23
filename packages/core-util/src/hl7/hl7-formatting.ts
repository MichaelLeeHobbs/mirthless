import { escapeRegex } from '../escape-regex.js';
import { unescapeValue, type Hl7Encoding, type HexEscapeCharset } from './hl7-encoding.js';

/** An escape sequence that lays text out instead of standing for characters. `getText` keeps these as written, but for the line break `\.br\`. */
export interface Hl7Formatting {
  readonly kind: 'formatting';
  readonly written: string;
  readonly meaning: string;
  readonly lineBreaks: number;
}

export type Hl7Piece = Hl7Formatting | { readonly kind: 'text'; readonly text: string };

const FIXED: Readonly<Record<string, readonly [meaning: string, lineBreaks: number]>> = {
  'H': ['highlighting starts', 0],
  'N': ['highlighting ends', 0],
  '.br': ['line break', 1],
  '.fi': ['word wrap on', 0],
  '.nf': ['word wrap off', 0],
  '.ce': ['new line, centred', 1],
};

const COUNTED: Readonly<Record<string, (n: string) => string>> = {
  '.in': (n) => `indent ${n}`,
  '.ti': (n) => `indent the next line ${n}`,
  '.sk': (n) => `${n} spaces`,
};

/** More blank lines than this would only push the rest of the text off the screen. */
const MAX_LINE_BREAKS = 5;

function formattingOf(written: string): Hl7Formatting {
  const code = written.slice(1, -1);
  const fixed = FIXED[code];
  if (fixed) return { kind: 'formatting', written, meaning: fixed[0], lineBreaks: fixed[1] };
  const command = code.slice(0, 3);
  if (command === '.sp') {
    const lines = Number(code.slice(3)) || 1;
    return { kind: 'formatting', written, meaning: lines === 1 ? 'line break' : `${String(lines)} line breaks`, lineBreaks: Math.min(lines, MAX_LINE_BREAKS) };
  }
  const counted = COUNTED[command];
  if (counted) return { kind: 'formatting', written, meaning: counted(code.slice(3)), lineBreaks: 0 };
  return { kind: 'formatting', written, meaning: code.startsWith('Z') ? 'defined by the sender' : 'character set change', lineBreaks: 0 };
}

/**
 * One value for a person to read: text decoded as `getText` decodes it, and
 * what the formatting sequences between it stand for, `\.br\` among them.
 */
export function readablePieces(value: string, enc: Hl7Encoding, charset?: HexEscapeCharset, codePoints = false): Hl7Piece[] {
  const e = escapeRegex(enc.escapeChar);
  // The first alternative keeps the `\E\` of `\E\.br\E\` whole, so that no command is seen in it.
  const pattern = new RegExp(`${e}(?:[EFSTR]|X[0-9A-Fa-f]*)${e}|(${e}(?:[HN]|\\.(?:br|fi|nf|ce)|\\.sp\\+?\\d{0,4}|\\.(?:in|ti|sk)[+-]?\\d{1,4}|C[0-9A-Fa-f]{4}|M[0-9A-Fa-f]{4,6}|Z[^${e}]*)${e})`, 'g');
  const pieces: Hl7Piece[] = [];
  let from = 0;
  const addText = (to: number): void => {
    if (to > from) pieces.push({ kind: 'text', text: unescapeValue(value.slice(from, to), enc, charset, codePoints) });
  };
  for (const match of value.matchAll(pattern)) {
    if (match[1] === undefined) continue;
    addText(match.index);
    pieces.push(formattingOf(match[1]));
    from = match.index + match[1].length;
  }
  addText(value.length);
  return pieces;
}
