// A Mirth script that the import turned into a GalvaniGraph script and nobody has accepted yet (D-519,
// D-532). It is kept as text in the script's own place, so that a copy, an export, a backup and a
// revision carry it: the mark, what differs, the converted script, and Mirth's script as a comment.

import { scriptLines } from './script-check.js';

const OPEN_MARK = '// MIRTH DRAFT';
const FIRST_LINE = `${OPEN_MARK}: made from the Mirth script below, and not in use until someone has checked and accepted it.`;
const NOTES_LINE = '// What differs from Mirth:';
const NOTE = '// - ';
const ORIGINAL_LINE = '// The script in Mirth:';
/** Its own, so that no line of Mirth's script or of the converted one passes for another part. */
const ORIGINAL = '//| ';

const IS_OPEN = /^\/\/ MIRTH DRAFT\b/m;
const OPEN_LINES = /^\/\/ MIRTH DRAFT\b.*(?:\r\n|[\n\r\u2028\u2029])?/gm;

export interface MirthDraft {
  /** The script in GalvaniGraph's API. */
  readonly script: string;
  /** What differs from Mirth, each in one line. */
  readonly notes: readonly string[];
  /** Mirth's script, its lines ended by `\n`. */
  readonly original: string;
}

export function mirthDraftText({ script, notes, original }: MirthDraft): string {
  return [
    FIRST_LINE,
    ...(notes.length === 0 ? [] : [NOTES_LINE, ...notes.map((note) => NOTE + note)]),
    script,
    ORIGINAL_LINE,
    ...scriptLines(original).map((line) => (ORIGINAL + line).trimEnd()),
  ].join('\n');
}

/** Whether a script is a draft that nobody has accepted. */
export function isOpenMirthDraft(script: string): boolean {
  return IS_OPEN.test(script);
}

/** A draft, open or accepted, in its parts; null for a script that has no Mirth script with it. */
export function readMirthDraft(text: string): MirthDraft | null {
  const lines = scriptLines(text);
  const at = lines.lastIndexOf(ORIGINAL_LINE);
  if (at === -1) return null;
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((line) => !line.startsWith(ORIGINAL.trimEnd()));
  const original = (end === -1 ? rest : rest.slice(0, end)).map((line) => line.slice(ORIGINAL.length)).join('\n');
  const above = lines.slice(isOpenMirthDraft(lines[0] ?? '') ? 1 : 0, at);
  const notes: string[] = [];
  if (above[0] === NOTES_LINE) {
    above.shift();
    while (above[0]?.startsWith(NOTE)) notes.push(above.shift()!.slice(NOTE.length));
  }
  return { script: [...above, ...(end === -1 ? [] : rest.slice(end))].join('\n'), notes, original };
}

/** The script without the mark that keeps it from being deployed. What differs and Mirth's script stay. */
export function acceptMirthDraft(text: string): string {
  return text.replace(OPEN_LINES, '');
}

/** A script without Mirth's, for whoever looks for something in what runs. */
export function withoutMirthScript(text: string): string {
  return readMirthDraft(text)?.script ?? text;
}

/** How many pieces of a script the import could not convert, each a call that stops the script. */
export function notConvertedCount(text: string): number {
  return withoutMirthScript(text).match(/\bnotConverted\s*\(/g)?.length ?? 0;
}

/** Why a script may not be deployed or its channel enabled, to follow the name of the script; null when it may. */
export function mirthDraftRefusal(text: string): string | null {
  const left = notConvertedCount(text);
  const pieces = `${String(left)} ${left === 1 ? 'piece' : 'pieces'} of Mirth's script that the import could not convert (notConverted)`;
  if (isOpenMirthDraft(text)) return `is a draft made from a Mirth script, which nobody has accepted${left === 0 ? '' : `, and has ${pieces}`}`;
  return left === 0 ? null : `still has ${pieces}`;
}
