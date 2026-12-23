// What a piece of a Mirth script is worth there, and what it reads as here.

import { singleQuoted } from '../mirth-expression-tokens.js';

/**
 * - `text`: JavaScript text, the same in both.
 * - `java`: what a map or one of Mirth's classes gave, a Java object there: never `===` to anything, true in a test, and with Java's methods.
 * - `xml`: a field or segment that nothing has read yet. `read`: the text of one, where Mirth has the XML itself.
 * - `segment`: a segment or repetition as an object of its own.
 * - `index`: a number, or the text of one that `for (i in list)` gives.
 * - `mirth`: something of Mirth's that does not exist here; whatever uses it is marked with it.
 * - `marked`: nothing more can be said of it. `none`: not known yet.
 */
export type Kind = 'none' | 'text' | 'java' | 'xml' | 'read' | 'segment' | 'number' | 'index' | 'boolean' | 'null' | 'date' | 'js' | 'mirth' | 'marked';

export type NoteId = keyof typeof NOTES;

export interface Note {
  readonly id: NoteId;
  /** The field, name or function it is about. */
  readonly about: string;
}

export type Step = string | number | { readonly index: string };

/** A place in a message as Mirth names it, `msg['PID']['PID.3'][0]`. */
export interface Reference {
  /** `msg`, `tmp`, or the variable of a segment or repetition. */
  readonly base: string;
  /** The names that lead to what the variable holds; none for a message. */
  readonly root: readonly string[];
  readonly steps: readonly Step[];
}

export interface Value {
  readonly kind: Kind;
  /** The converted source. It can stand wherever the piece stood. */
  readonly text: string;
  readonly notes: readonly Note[];
  /** Of `xml`. */
  readonly reference?: Reference;
  /** Of `segment`: the names that lead to it, as `['OBX']`. */
  readonly root?: readonly string[];
  /** Of `java`: the source without what stands in for a value that is not there. */
  readonly bare?: string;
  /** Of `java`: what Mirth gives when there is no value. */
  readonly missing?: 'null' | "''";
  /** Of `mirth`: why it does not exist here, and what does. */
  readonly why?: string;
  /** The text of quoted text. */
  readonly literal?: string;
}

function list(about: readonly string[]): string {
  return about.length > 6 ? `${about.slice(0, 6).join(', ')} and ${String(about.length - 6)} more` : about.join(', ');
}

/** What is different where the conversion is right only for the messages that Mirth handled well. One line for all it is about. */
const NOTES = {
  several: (about: string) => `${about}: where the field or its segment is there more than once, or has subcomponents, Mirth has the XML of all of it, and this the first text that is not blank`,
  severalWrite: (about: string) => `${about}: Mirth fails the message when it is there more than once, and this writes the first`,
  counted: (about: string) => `${about}: a field that is there but empty counts as one in Mirth, and as none here`,
  absent: (about: string) => `${about}: Mirth fails the message when there is none, and this reads nothing or adds it`,
  method: (about: string) => `${about}: Mirth fails the message when the field is not there, and this goes on with empty text`,
  nullWrite: (about: string) => `${about}: a value that is not set is written as the word null in Mirth, and empties the field here`,
  javaText: (about: string) => `${about}: a value of a map is a Java object in Mirth, and plain text or a number here; a comparison with === or a test for empty text further on can come out differently`,
  xmlText: (about: string) => `${about}: Mirth passes the XML of the field on, and this its text`,
  number: (about: string) => `${about}: Mirth writes a number from a map with its decimals, as 1.0, and GalvaniGraph as 1`,
  javaTest: (about: string) => `${about}: a value of a map is true in Mirth whenever it is there, also empty text, 0 and false, and so it is here`,
  template: (about: string) => `${about}: a code template, or nothing of this script; the import does not convert code templates`,
  javaSplit: (about: string) => `${about}: Java leaves out empty parts at the end`,
  follows: (about: string) => `${about}: in Mirth the variable holds the field itself and shows what the script writes to it later, and here the text it had`,
  copy: (about: string) => `${about}: a copy of the whole field, with every repetition`,
  returned: (about: string) => `${about}: only true accepts a message, in Mirth as here`,
} as const;

/** One line for each kind of note, which names everything it is about once. */
export function noteLines(notes: readonly Note[]): readonly string[] {
  const about = new Map<NoteId, Set<string>>();
  for (const note of notes) about.set(note.id, (about.get(note.id) ?? new Set()).add(note.about));
  return [...about].map(([id, names]) => NOTES[id](list([...names].map((name) => name.replace(/\s+/g, ' ').slice(0, 80)))));
}

const LONGEST_SOURCE = 300;

function quoted(source: string): string {
  return source.includes("'") && !source.includes('"') ? JSON.stringify(source) : singleQuoted(source);
}

/** In the place of a piece that is not converted: a call that stops the script. The whole of Mirth's script is in the draft. */
export function markedAs(source: string, why: string): Value {
  const shown = source.length > LONGEST_SOURCE ? `${source.slice(0, LONGEST_SOURCE)}...` : source;
  return { kind: 'marked', text: `notConverted(${quoted(shown)}, ${quoted(why)})`, notes: [] };
}

const SPREADS: readonly Kind[] = ['marked', 'java', 'read'];

/** The kind of what is one of two. */
export function eitherKind(a: Kind, b: Kind): Kind {
  if (a === b || b === 'none') return a;
  if (a === 'none') return b;
  return SPREADS.find((kind) => a === kind || b === kind) ?? 'js';
}

export function isStaticSteps(steps: readonly Step[]): steps is readonly (string | number)[] {
  return steps.every((step) => typeof step !== 'object');
}
