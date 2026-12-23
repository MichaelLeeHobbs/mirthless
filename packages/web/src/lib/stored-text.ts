import { codePointName } from '@galvanigraph/core-util';
import { indentJson } from './indent-json.js';

/** An ASCII control character has a picture in Unicode: U+2400 is that of NUL. */
function pictureOf(char: string): string {
  const code = char.charCodeAt(0);
  if (char.length === 1 && code < 0x20) return String.fromCharCode(0x2400 + code);
  return code === 0x7F ? '\u2421' : `[${codePointName(char)}]`;
}

/**
 * Characters that a browser does not draw, as something to see: control characters, a byte order mark, zero-width
 * characters, and those that turn the direction of the text after them. Tabs and line feeds show as they are.
 */
export function showControls(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => (char === '\t' || char === '\n' ? char : pictureOf(char)));
}

/** JSON with a line for each value, and any other text as it is. */
export function laidOut(text: string): string {
  const first = text.trimStart().charAt(0);
  return (first === '{' || first === '[' ? indentJson(text) : null) ?? text;
}

export interface StoredLine {
  readonly text: string;
  readonly end: '' | 'CR' | 'LF' | 'CRLF';
}

const ENDS = { '\r': 'CR', '\n': 'LF', '\r\n': 'CRLF' } as const;

/** The lines of a text by whichever line ends it has. The last is left out when it is empty. */
export function storedLines(text: string): StoredLine[] {
  const parts = text.split(/(\r\n|\r|\n)/);
  const lines: StoredLine[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const end = parts[i + 1] as keyof typeof ENDS | undefined;
    if (end === undefined && parts[i] === '' && i > 0) break;
    lines.push({ text: parts[i]!, end: end === undefined ? '' : ENDS[end] });
  }
  return lines;
}
