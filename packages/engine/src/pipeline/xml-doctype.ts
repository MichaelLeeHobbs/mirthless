import { past, readableInstructions } from './xml-instructions.js';

/** The text a message is refused with. It quotes nothing of the message. */
export const DOCTYPE_NOT_FOUND = 'The DOCTYPE of the XML message is not before the root element, or its end is not clear, so a changed message cannot keep it';

const START = '<!DOCTYPE';
const ATTRIBUTES = '<!ATTLIST';
const NOT_SPACE = /\S/g;

export interface AroundDoctype {
  /** Only white space, comments and processing instructions. */
  readonly before: string;
  readonly doctype: string;
  readonly readable: string;
  readonly after: string;
}

function startOf(text: string): number {
  for (let at = 0; at < text.length;) {
    NOT_SPACE.lastIndex = at;
    at = NOT_SPACE.exec(text)?.index ?? text.length;
    if (text.startsWith('<!--', at)) at = past(text, '-->', at + 4);
    else if (text.startsWith('<?', at)) at = past(text, '?>', at + 2);
    else return text.startsWith(START, at) ? at : -1;
  }
  return -1;
}

/** The place behind the comment or processing instruction that starts here, or here. */
function pastHidden(text: string, at: number): number {
  if (text.startsWith('<!--', at)) return past(text, '-->', at + 4);
  return text.startsWith('<?', at) ? past(text, '?>', at + 2) : at;
}

interface Doctype {
  readonly end: number;
  /**
   * The same text for the library, which minds a `>` and the start of a comment in the default of an
   * attribute, refuses a processing instruction, and ends a comment such as `<!-->-->` too early.
   */
  readonly readable: string;
}

/** Minds quotes, comments, processing instructions and the part in brackets, each of which may hold a `>`. */
function readDoctype(text: string, start: number): Doctype {
  let inBrackets = false;
  let inAttributes = false;
  let copied = start;
  let readable = '';
  const blank = (from: number, to: number, marks: RegExp): void => {
    readable += text.slice(copied, from) + text.slice(from, to).replace(marks, (mark) => ' '.repeat(mark.length));
    copied = to;
  };
  for (let at = start + START.length; at < text.length;) {
    const character = text[at];
    if (character === '"' || character === "'") {
      const next = past(text, character, at + 1);
      if (inAttributes) blank(at, next, />|<!--/g);
      at = next;
      continue;
    }
    const hidden = inBrackets ? pastHidden(text, at) : at;
    if (hidden > at) {
      blank(at, hidden, /[^]+/g);
      at = hidden;
      continue;
    }
    if (character === '[') inBrackets = true;
    else if (character === ']') inBrackets = false;
    else if (character === '<') inAttributes = inBrackets && text.startsWith(ATTRIBUTES, at);
    else if (character === '>') {
      if (!inBrackets) return { end: at + 1, readable: readable + text.slice(copied, at + 1) };
      inAttributes = false;
    }
    at++;
  }
  throw new Error(DOCTYPE_NOT_FOUND);
}

/** One pass over the text, so a message made to be slow is not. Without a DOCTYPE all of it is `after`. */
export function splitAtDoctype(text: string): AroundDoctype {
  const start = startOf(text);
  if (start < 0) return { before: '', doctype: '', readable: '', after: text };
  const { end, readable } = readDoctype(text, start);
  return { before: text.slice(0, start), doctype: text.slice(start, end), readable, after: text.slice(end) };
}

/** An XML message as the library reads it right. A DOCTYPE without a clear end is left for the library to judge. */
export function readableXml(text: string): string {
  const start = startOf(text);
  if (start < 0) return readableInstructions(text);
  try {
    const { end, readable } = readDoctype(text, start);
    return readableInstructions(text.slice(0, start)) + readable + readableInstructions(text.slice(end));
  } catch {
    return text;
  }
}
