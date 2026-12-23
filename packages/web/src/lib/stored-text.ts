import { codePointName } from '@galvanigraph/core-util';

/** The Unicode picture of an ASCII control character: U+2400 is that of NUL. */
function controlPicture(char: string): string {
  const code = char.charCodeAt(0);
  if (code < 0x20) return String.fromCharCode(0x2400 + code);
  return code === 0x7F ? '\u2421' : `[${codePointName(char)}]`;
}

/** Control characters, which a browser leaves out, as something to see. Tabs and line feeds show as they are. */
export function showControls(text: string): string {
  return text.replace(/\p{Cc}/gu, (char) => (char === '\t' || char === '\n' ? char : controlPicture(char)));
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
