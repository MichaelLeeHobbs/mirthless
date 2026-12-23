// The header of an email, or of a part of a multipart body.

import { isUtf8 } from 'node:buffer';
import { trimEndOf } from '@galvanigraph/core-util';

const LINE_FEED = 0x0a;
const MAX_VALUE_LENGTH = 200;
export const MAX_MIME_PARTS = 1_000;
/** Of all parts together. */
export const MAX_MIME_HEADER_BYTES = 1_048_576;

export interface HeaderFields {
  /** By name in lower case, the first of each. Each character a byte, a fold and its white space one space. */
  readonly fields: ReadonlyMap<string, string>;
  readonly bodyAt: number;
}

export interface HeaderLimits {
  /** Null is returned for a header longer than this. */
  readonly maxBytes: number;
  /** A line that ends the header, and is no part of it. */
  readonly endsBefore: (line: string) => boolean;
}

export function lineEnd(source: Buffer, at: number): number {
  const end = source.indexOf(LINE_FEED, at);
  return end === -1 ? source.length : end;
}

/** The fields of these names in the header at `start`. Linear in its bytes: anyone can send an email. */
export function readFields(source: Buffer, start: number, names: ReadonlySet<string>, limits?: HeaderLimits): HeaderFields | null {
  const lines = new Map<string, string[]>();
  let current: string[] | undefined;
  let at = start;
  let bodyAt = source.length;
  while (at < source.length) {
    const end = lineEnd(source, at);
    if (limits !== undefined && end + 1 - start > limits.maxBytes) return null;
    const line = source.toString('latin1', at, end).replace(/\r$/, '');
    if (line === '') { bodyAt = end + 1; break; }
    if (limits?.endsBefore(line) === true) { bodyAt = at; break; }
    if (line.startsWith(' ') || line.startsWith('\t')) {
      current?.push(` ${line.trimStart()}`);
    } else {
      const colon = line.indexOf(':');
      const name = line.slice(0, Math.max(colon, 0)).trim().toLowerCase();
      current = undefined;
      if (names.has(name) && !lines.has(name)) {
        current = [line.slice(colon + 1)];
        lines.set(name, current);
      }
    }
    at = end + 1;
  }
  return { fields: new Map([...lines].map(([name, parts]) => [name, parts.join('')])), bodyAt };
}

export interface Field {
  /** In lower case. Empty when there is none, or it is none. */
  readonly value: string;
  readonly parameters: ReadonlyMap<string, string>;
}

function isBlank(character: string | undefined): boolean {
  return character === ' ' || character === '\t' || character === '\r';
}

/** The value of a parameter at `at`, quoted or not, and where it ends. */
function parameterValue(text: string, at: number, escaped: string | undefined): { readonly value: string; readonly end: number } {
  if (text[at] !== '"') {
    const semicolon = text.indexOf(';', at);
    const end = semicolon === -1 ? text.length : semicolon;
    // Not `trim`, which takes a byte of 0xA0 for a blank.
    return { value: trimEndOf(text.slice(at, end), ' \t\r'), end };
  }
  let value = '';
  let from = at + 1;
  let i = from;
  for (; i < text.length && text[i] !== '"'; i += 1) {
    if (text[i] === '\\' && (escaped?.includes(text.charAt(i + 1)) ?? true)) {
      value += text.slice(from, i);
      i += 1;
      from = i;
    }
  }
  return { value: value + text.slice(from, i), end: i + 1 };
}

/**
 * The first of its name counts. `name*0` and `name*1` are its pieces, and `name*` names a charset first and writes its bytes
 * as `%FC` (RFC 2231). Those are kept as `name*`: a sender that writes both means the plain one for old readers (RFC 6266).
 */
function addParameter(parameters: Map<string, string>, name: string, value: string): void {
  const [base = '', piece = ''] = name.split('*');
  const text = name.endsWith('*')
    ? value.replace(/^[^']{0,40}'[^']{0,40}'/, '').replace(/%([0-9a-f]{2})/gi, (_, byte: string) => String.fromCharCode(Number.parseInt(byte, 16)))
    : value;
  const key = name.includes('*') ? `${base}*` : base;
  if (text === '') return;
  if (Number(piece) > 0) parameters.set(key, (parameters.get(key) ?? '') + text);
  else if (!parameters.has(key)) parameters.set(key, text);
}

/**
 * The value of a header field and its parameters: `form-data; name="a"`. Linear in its text: anyone can send one.
 * `escaped` is what a backslash in quotes escapes, any character when left out; before another it is itself.
 */
export function parseField(text: string, escaped?: string): Field {
  const parameters = new Map<string, string>();
  let at = text.indexOf(';');
  // A comment may be within it, and white space around its slash.
  const value = (at === -1 ? text : text.slice(0, at)).slice(0, MAX_VALUE_LENGTH).replace(/\([^)]*\)/g, ' ').trim().toLowerCase();
  while (at !== -1) {
    let equals = at + 1;
    while (equals < text.length && text[equals] !== '=' && text[equals] !== ';') equals += 1;
    if (text[equals] !== '=') {
      at = equals < text.length ? equals : -1;
      continue;
    }
    let start = equals + 1;
    while (isBlank(text[start])) start += 1;
    const parameter = parameterValue(text, start, escaped);
    addParameter(parameters, text.slice(at + 1, equals).trim().toLowerCase(), parameter.value);
    at = text.indexOf(';', parameter.end);
  }
  for (const [key, extended] of [...parameters]) {
    if (!key.endsWith('*')) continue;
    parameters.delete(key);
    parameters.set(key.slice(0, -1), extended);
  }
  return { value, parameters };
}

/** Text of a header, whose characters are its bytes: UTF-8, or ISO-8859-1 when it is not. */
export function headerText(text: string): string {
  const bytes = Buffer.from(text, 'latin1');
  return bytes.toString(isUtf8(bytes) ? 'utf-8' : 'latin1');
}
