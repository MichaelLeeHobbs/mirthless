import { escapeRegex } from '../escape-regex.js';
import { loneSurrogate } from '../lone-surrogate.js';
import { trimEndOf } from '../trim-end-of.js';
import { decodeWindows1252 } from '../single-byte.js';

export interface Hl7Encoding {
  readonly fieldSep: string;
  readonly componentSep: string;
  readonly repetitionSep: string;
  readonly escapeChar: string;
  /**
   * The field separator when MSH-2 declares none (legacy three-character MSH-2):
   * a field never contains it, so nothing splits at subcomponent level.
   */
  readonly subComponentSep: string;
  readonly segmentSep: string;
}

/** Mirth takes the header `MSH|^~&|`, and no other of three characters, for one that lacks the escape character (MIRTH-1544, D-617). */
export function withMissingEscape(fieldSep: string, encodingChars: string): string {
  return fieldSep === '|' && encodingChars === '^~&' ? '^~\\&' : encodingChars;
}

/**
 * MSH-2 holds 4 distinct characters, or 5 from v2.7 (truncation). Legacy
 * senders send 3 with no subcomponent separator, read as Mirth reads it.
 * Anything else is refused: delimiters read from a malformed header would split
 * every field in the wrong place without an error.
 */
export function detectEncoding(mshSegment: string): Hl7Encoding {
  const fieldSep = /^MSH([^\r\n])/.exec(mshSegment)?.[1];
  if (fieldSep === undefined) {
    throw new Error('Invalid MSH segment — cannot detect encoding');
  }
  const chars = withMissingEscape(fieldSep, mshSegment.slice(4).split(fieldSep)[0]!.split(/[\r\n]/)[0]!);
  if (chars.length < 3 || chars.length > 5 || new Set(chars).size !== chars.length) {
    throw new Error('Invalid MSH-2 encoding characters: expected 3 to 5 distinct characters');
  }
  return {
    fieldSep,
    componentSep: chars[0]!,
    repetitionSep: chars[1]!,
    escapeChar: chars[2]!,
    subComponentSep: chars[3] ?? fieldSep,
    segmentSep: '\r',
  };
}

export function encodingCharsString(enc: Hl7Encoding): string {
  const sub = enc.subComponentSep === enc.fieldSep ? '' : enc.subComponentSep;
  return `${enc.componentSep}${enc.repetitionSep}${enc.escapeChar}${sub}`;
}

/** Whether a segment of one message can be read, or stand, in the other as it is written. */
export function isSameEncoding(a: Hl7Encoding, b: Hl7Encoding): boolean {
  return a.fieldSep === b.fieldSep && encodingCharsString(a) === encodingCharsString(b);
}

/**
 * A CR (with or without LF) always ends a segment. A bare LF ends one only
 * before a line that starts like a segment or is blank: files and HTTP bodies
 * arrive with LF endings, and some senders put raw LFs inside free text.
 */
export function* eachSegment(text: string, enc: Pick<Hl7Encoding, 'fieldSep'>): Generator<string, void, void> {
  const sep = escapeRegex(enc.fieldSep);
  const boundary = new RegExp(`\\r\\n?|\\n(?=[A-Z][A-Z0-9]{2}(?:${sep}|[\\r\\n]|$)|[\\r\\n])`, 'g');
  const lines = trimEndOf(text, '\r\n');
  let start = 0;
  for (const end of lines.matchAll(boundary)) {
    const line = lines.slice(start, end.index);
    start = end.index + end[0].length;
    if (line.trim() !== '') yield line;
  }
  const last = lines.slice(start);
  if (last.trim() !== '') yield last;
}

export function splitSegments(text: string, enc: Pick<Hl7Encoding, 'fieldSep'>): string[] {
  return [...eachSegment(text, enc)];
}

export function escapeValue(value: string, enc: Hl7Encoding): string {
  let result = value;
  // Escape char first to prevent double-encoding
  result = result.replace(new RegExp(escapeRegex(enc.escapeChar), 'g'), `${enc.escapeChar}E${enc.escapeChar}`);
  result = result.replace(new RegExp(escapeRegex(enc.fieldSep), 'g'), `${enc.escapeChar}F${enc.escapeChar}`);
  result = result.replace(new RegExp(escapeRegex(enc.componentSep), 'g'), `${enc.escapeChar}S${enc.escapeChar}`);
  result = result.replace(new RegExp(escapeRegex(enc.subComponentSep), 'g'), `${enc.escapeChar}T${enc.escapeChar}`);
  result = result.replace(new RegExp(escapeRegex(enc.repetitionSep), 'g'), `${enc.escapeChar}R${enc.escapeChar}`);
  result = result.replace(/\r/g, `${enc.escapeChar}X0D${enc.escapeChar}`);
  result = result.replace(/\n/g, `${enc.escapeChar}X0A${enc.escapeChar}`);
  return result;
}

/**
 * How the bytes of a `\X..\` escape become text. `utf-8` decodes them as
 * UTF-8; `windows-1252` reads one character per byte, with 0x80 to 0x9F as
 * Windows-1252 and every other byte as Latin-1.
 */
export type HexEscapeCharset = 'utf-8' | 'windows-1252';

/** Fatal, so a run that is not valid UTF-8 is refused rather than turned into U+FFFD; `ignoreBOM` keeps an escaped BOM as U+FEFF. */
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * MSH-18 values are HL7 table 0211. Plain `UNICODE` (HL7 2.3) is read as UTF-8,
 * as HAPI and nHapi read it. Anything else, including no MSH-18, `ASCII` and
 * `8859/1`, is read as Windows-1252, as browsers read a `latin1` label.
 */
export function hexEscapeCharset(msh18: string | undefined): HexEscapeCharset {
  const name = (msh18 ?? '').toUpperCase().replace(/[\s_-]/g, '');
  return name === 'UNICODEUTF8' || name === 'UTF8' || name === 'UNICODE' ? 'utf-8' : 'windows-1252';
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return UTF8_DECODER.decode(bytes);
  } catch {
    // A fatal TextDecoder reports invalid bytes only by throwing a TypeError;
    // the caller then reads the run byte by byte, so no byte is lost.
    return undefined;
  }
}

function hexBytes(digits: string): Uint8Array {
  const bytes = new Uint8Array(digits.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(digits.substring(i * 2, i * 2 + 2), 16);
  return bytes;
}

function decodeBytes(digits: string, charset: HexEscapeCharset): string {
  const bytes = hexBytes(digits);
  const utf8 = charset === 'utf-8' ? decodeUtf8(bytes) : undefined;
  return utf8 ?? decodeWindows1252(bytes);
}

/** HAPI, and the libraries that descend from it, write a carriage return as `\X000d\`. */
const WIDE_LINE_BREAKS = /^(?:000[AaDd])+$/;
const LINE_BREAKS = /^(?:0[AaDd])+$/;

interface HexEscapeReading {
  readonly charset: HexEscapeCharset;
  readonly codePoints: boolean;
}

interface HexPiece {
  /** The escape as it stands in the message. */
  readonly written: string;
  readonly digits: string;
  /** Null when the digits can only be bytes: not in fours, a line break, or the sender writes bytes. */
  readonly units: readonly number[] | null;
}

function hexPieces(run: string, escapeChar: string, codePoints: boolean): HexPiece[] {
  return run.split(escapeChar).filter((p) => p !== '').map((piece) => {
    const given = piece.slice(1);
    const digits = WIDE_LINE_BREAKS.test(given) ? given.replace(/00(0[AaDd])/g, '$1') : given;
    const inFours = codePoints && digits.length % 4 === 0 && !LINE_BREAKS.test(digits);
    const units = inFours ? (digits.match(/.{4}/g) ?? []).map((h) => parseInt(h, 16)) : null;
    return { written: `${escapeChar}${piece}${escapeChar}`, digits, units };
  });
}

const isHighSurrogate = (unit: number): boolean => unit >= 0xD800 && unit <= 0xDBFF;
const isLowSurrogate = (unit: number): boolean => unit >= 0xDC00 && unit <= 0xDFFF;

/**
 * The pieces that hold half of a surrogate pair whose other half is in the
 * same piece or the one beside it. A quarter of surrogate halves are also
 * valid UTF-8 on their own, and must not be read as such (#194 review).
 */
function pairedPieces(pieces: readonly HexPiece[]): ReadonlySet<number> {
  const paired = new Set<number>();
  let highIn: number | null = null;
  pieces.forEach((piece, i) => {
    for (const unit of piece.units ?? []) {
      if (highIn !== null && isLowSurrogate(unit)) {
        paired.add(highIn);
        paired.add(i);
      }
      highIn = isHighSurrogate(unit) ? i : null;
    }
    if (piece.units === null) highIn = null;
  });
  return paired;
}

/** A code-point sender's escape that is UTF-8 bytes all the same (#194, D-392). */
function isUtf8Bytes(digits: string, charset: HexEscapeCharset): boolean {
  if (charset !== 'utf-8') return false;
  const bytes = hexBytes(digits);
  return bytes.some((b) => b >= 0x80) && decodeUtf8(bytes) !== undefined;
}

/**
 * `\XC3\\XA9\` is the bytes C3 A9. Bytes next to each other decode together;
 * code points next to each other too, and when they would leave half a
 * surrogate pair they are kept as written rather than replaced.
 */
function decodeHexRun(run: string, escapeChar: string, reading: HexEscapeReading): string {
  const pieces = hexPieces(run, escapeChar, reading.codePoints);
  const paired = pairedPieces(pieces);
  let text = '';
  let bytes = '';
  let units = '';
  let unitsWritten = '';
  const endUnits = (): void => {
    text += loneSurrogate(units) === null ? units : unitsWritten;
    units = '';
    unitsWritten = '';
  };
  pieces.forEach((piece, i) => {
    if (piece.units !== null && (paired.has(i) || !isUtf8Bytes(piece.digits, reading.charset))) {
      text += decodeBytes(bytes, reading.charset);
      bytes = '';
      units += piece.units.map((unit) => String.fromCharCode(unit)).join('');
      unitsWritten += piece.written;
    } else {
      endUnits();
      bytes += piece.digits;
    }
  });
  endUnits();
  return text + decodeBytes(bytes, reading.charset);
}

/**
 * One pass, so a decoded escape character never joins what follows into a
 * second sequence (`\E\F\E\` must decode to the text `\F\`). Unknown sequences
 * and formatting other than a line break, such as `\H\`, are kept. Adjacent escapes read
 * as bytes decode as one run, so a UTF-8 character split across two of them still decodes.
 */
export function unescapeValue(value: string, enc: Hl7Encoding, charset: HexEscapeCharset = 'windows-1252', codePoints = false): string {
  const e = escapeRegex(enc.escapeChar);
  const single: Readonly<Record<string, string>> = {
    E: enc.escapeChar, F: enc.fieldSep, S: enc.componentSep, T: enc.subComponentSep, R: enc.repetitionSep, '.br': '\n',
  };
  const pattern = new RegExp(`${e}([EFSTR]|\\.br)${e}|(?:${e}X(?:[0-9A-Fa-f]{2})+${e})+`, 'g');
  return value.replace(pattern, (match: string, code: string | undefined) => {
    // The second alternative is the only other way to match, so a match without a code is a hex run.
    if (code !== undefined) return single[code] ?? match;
    return decodeHexRun(match, enc.escapeChar, { charset, codePoints });
  });
}

/**
 * Escapes only what can never be part of a value (field separator, line
 * breaks), for a value that may be a deliberate composite (`CODE^Text`).
 */
export function escapeStructural(value: string, enc: Hl7Encoding): string {
  const x = enc.escapeChar;
  return value
    .split(enc.fieldSep).join(`${x}F${x}`)
    .replace(/\r/g, `${x}X0D${x}`)
    .replace(/\n/g, `${x}X0A${x}`);
}
