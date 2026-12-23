// What the server needs for a text from a script process. JSON of many small values takes many
// times its length once it is read, so its length alone says little.

const PER_CHARACTER = 2;
/** An entry of an array or an object, with a small value of its own. */
const PER_ENTRY = 24;
const PER_ARRAY_OR_OBJECT = 56;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const ENTRY_MARKS: ReadonlySet<number> = new Set([...',:'].map((c) => c.charCodeAt(0)));
const OPENING_MARKS: ReadonlySet<number> = new Set([...'[{'].map((c) => c.charCodeAt(0)));

function endOfString(json: string, from: number): number {
  for (let end = json.indexOf('"', from + 1); end !== -1; end = json.indexOf('"', end + 1)) {
    let escapes = 0;
    while (json.charCodeAt(end - 1 - escapes) === BACKSLASH) escapes += 1;
    if (escapes % 2 === 0) return end;
  }
  return json.length;
}

export function textBytes(text: string): number {
  return text.length * PER_CHARACTER;
}

/** About, and rather too many. */
export function jsonBytes(json: string): number {
  let bytes = textBytes(json);
  for (let i = 0; i < json.length; i += 1) {
    const code = json.charCodeAt(i);
    if (code === QUOTE) i = endOfString(json, i);
    else if (ENTRY_MARKS.has(code)) bytes += PER_ENTRY;
    else if (OPENING_MARKS.has(code)) bytes += PER_ARRAY_OR_OBJECT;
  }
  return bytes;
}
