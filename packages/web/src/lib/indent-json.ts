/** Deeper levels stay at this one, so that the output of a deeply nested text does not grow with the square of its depth. */
const MAX_LEVELS = 100;
/** Below the longest string that any browser can make, so that laying out never throws. */
const MAX_LENGTH = 100_000_000;
const SPACE = ' \t\r\n';
const MARKS = '{}[],:';

/**
 * A JSON text laid out as `JSON.stringify` does, with every key, number and string as it is written:
 * parsing would round a long number and drop a repeated key. Null for what is not JSON or would get too long.
 */
export function indentJson(text: string): string | null {
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  return layOut(text);
}

function layOut(text: string): string | null {
  const out: string[] = [];
  let length = 0;
  const put = (piece: string): void => { out.push(piece); length += piece.length; };
  const newLine = (level: number): void => { put(`\n${'  '.repeat(Math.min(level, MAX_LEVELS))}`); };
  let level = 0;
  let opened = false;
  let end = 0;
  while (end < text.length) {
    if (length > MAX_LENGTH) return null;
    const start = end;
    const char = text.charAt(start);
    end = tokenEnd(text, start);
    if (SPACE.includes(char)) continue;
    const closes = char === '}' || char === ']';
    if (closes) level -= 1;
    if (opened !== closes) newLine(level);
    opened = char === '{' || char === '[';
    if (opened) level += 1;
    put(text.slice(start, end));
    if (char === ',') newLine(level);
    if (char === ':') put(' ');
  }
  return out.join('');
}

/** A string, a mark, a space, or a number or word. */
function tokenEnd(text: string, start: number): number {
  const char = text.charAt(start);
  if (char === '"') return stringEnd(text, start);
  let end = start + 1;
  if (SPACE.includes(char) || MARKS.includes(char)) return end;
  while (end < text.length && !SPACE.includes(text.charAt(end)) && !MARKS.includes(text.charAt(end))) end += 1;
  return end;
}

function stringEnd(text: string, start: number): number {
  let end = start + 1;
  while (text.charAt(end) !== '"') end += text.charAt(end) === '\\' ? 2 : 1;
  return end + 1;
}
