const QUOTED = /"[^"]*"|'[^']*'|["']/g;
const QUOTE_OR_END = /["'>]/g;

/** The place behind the next `end`, or the end of the text. */
export function past(text: string, end: string, from: number): number {
  const at = text.indexOf(end, from);
  return at < 0 ? text.length : at + end.length;
}

function pastTag(text: string, start: number): number {
  for (let at = start; at < text.length;) {
    QUOTE_OR_END.lastIndex = at;
    const mark = QUOTE_OR_END.exec(text);
    if (mark === null) return text.length;
    at = mark.index + 1;
    if (mark[0] === '>') return at;
    at = past(text, mark[0], at);
  }
  return text.length;
}

function pastMarkup(text: string, start: number): number {
  if (text.startsWith('<?', start)) return past(text, '?>', start + 1);
  if (text.startsWith('<!--', start)) return past(text, '-->', start + 4);
  if (text.startsWith('<![', start)) return past(text, ']]>', start);
  if (text.startsWith('</', start)) return past(text, '>', start);
  return pastTag(text, start);
}

/**
 * The same text for fast-xml-parser, which looks for the end of a processing instruction only outside
 * quotes, where XML ends one at the first `?>`. As long as the original, so a place in it holds.
 */
export function readableInstructions(text: string): string {
  if (!text.includes('<?')) return text;
  let readable = '';
  let copied = 0;
  for (let at = text.indexOf('<'); at >= 0;) {
    const end = pastMarkup(text, at);
    if (text.startsWith('<?', at)) {
      readable += text.slice(copied, at) + text.slice(at, end).replace(QUOTED, (quoted) => (quoted.length === 1 ? ' ' : quoted));
      copied = end;
    }
    at = text.indexOf('<', end);
  }
  return readable + text.slice(copied);
}
