export function toLf(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** The one line end a text has, LF when it has none, or null when it mixes them. */
function lineEndOf(text: string): string | null {
  const ends = new Set(text.match(/\r\n|\r|\n/g));
  return ends.size > 1 ? null : [...ends][0] ?? '\n';
}

export const mixesLineEnds = (text: string): boolean => lineEndOf(text) === null;

export const MIXED_LINE_ENDS_NOTE = 'This text mixes line ends. Once you change it, all of them are saved as LF.';

/** What to save for a text edited in a `textarea`, which gives every line end as LF whatever `stored` has (#646). */
export function typedOver(stored: string, typed: string): string {
  if (toLf(typed) === toLf(stored)) return stored;
  return toLf(typed).replaceAll('\n', lineEndOf(stored) ?? '\n');
}
