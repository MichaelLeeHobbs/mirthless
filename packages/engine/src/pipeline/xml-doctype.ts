/** The text a message is refused with. It quotes nothing of the message. */
export const DOCTYPE_NOT_FOUND = 'The DOCTYPE of the XML message is not before the root element, or its end is not clear, so a changed message cannot keep it';

const START = '<!DOCTYPE';
const NOT_SPACE = /\S/g;

export interface AroundDoctype {
  /** Only white space, comments and processing instructions. */
  readonly before: string;
  readonly doctype: string;
  readonly after: string;
}

function past(text: string, end: string, from: number): number {
  const at = text.indexOf(end, from);
  return at < 0 ? text.length : at + end.length;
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

/** Minds quotes, comments and the part in brackets, each of which may hold a `>`. */
function endOf(text: string, start: number): number {
  let inBrackets = false;
  for (let at = start + START.length; at < text.length;) {
    const character = text[at];
    if (character === '"' || character === "'") { at = past(text, character, at + 1); continue; }
    if (inBrackets && text.startsWith('<!--', at)) { at = past(text, '-->', at + 4); continue; }
    if (character === '[') inBrackets = true;
    else if (character === ']') inBrackets = false;
    else if (character === '>' && !inBrackets) return at + 1;
    at++;
  }
  throw new Error(DOCTYPE_NOT_FOUND);
}

/** One pass over the text, so a message made to be slow is not. Without a DOCTYPE all of it is `after`. */
export function splitAtDoctype(text: string): AroundDoctype {
  const start = startOf(text);
  if (start < 0) return { before: '', doctype: '', after: text };
  const end = endOf(text, start);
  return { before: text.slice(0, start), doctype: text.slice(start, end), after: text.slice(end) };
}
