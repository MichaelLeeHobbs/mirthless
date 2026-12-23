import { isHl7 } from './hl7-view.js';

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
export const MIXED_HL7_LINE_ENDS_NOTE = 'This message mixes line ends. Once you change it, all of them are saved as CR.';

/** What to save for a text edited in a `textarea`, which gives every line end as LF whatever `stored` has (#646). */
export function typedOver(stored: string, typed: string): string {
  return typedAs(stored, typed, '\n');
}

function typedAs(stored: string, typed: string, otherwise: string): string {
  if (toLf(typed) === toLf(stored)) return stored;
  const end = /[\r\n]/.test(stored) ? lineEndOf(stored) : null;
  return toLf(typed).replaceAll('\n', end ?? otherwise);
}

/** The same for a text that may be an HL7 message, whose segments end with CR (#183): one that is typed or pasted gets it, and one that is stored with another line end keeps that. */
export function typedMessage(stored: string, typed: string): string {
  if (!isHl7(typed)) return typedOver(stored, typed);
  return typedAs(isHl7(stored) ? stored : '', typed, '\r');
}
