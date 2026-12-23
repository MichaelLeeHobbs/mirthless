// What a piece of a Mirth script is worth there, and what it reads as here.

import { singleQuoted } from '../mirth-expression-tokens.js';

/**
 * - `text`: JavaScript text, the same in both.
 * - `java`: what a map or one of Mirth's classes gave, a Java object there: never `===` to anything, true in a test, and with Java's methods.
 * - `xml`: a field or segment that nothing has read yet. `read`: the text of one, where Mirth has the XML itself.
 * - `javas`: a list of Java text, that Java's `split` gave.
 * - `either`: Java's on one way through the script, and JavaScript's on another. `eitherField`: Java's or the XML of a field.
 * - `empty`: only of a variable or a function, that so far holds nothing but empty text.
 * - `segment`: a segment or repetition as an object of its own.
 * - `index`: a number, or the text of one that `for (i in list)` gives.
 * - `mirth`: something of Mirth's that does not exist here; whatever uses it is marked with it.
 * - `marked`: nothing more can be said of it. `none`: not known yet.
 */
export type Kind = 'none' | 'empty' | 'text' | 'java' | 'javas' | 'either' | 'eitherField' | 'xml' | 'read' | 'segment' | 'number' | 'index' | 'boolean' | 'null' | 'date' | 'js' | 'mirth' | 'marked';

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

export type Missing = 'null' | "''";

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
  /** Of `java` and the either kinds: what Mirth has when there is no value. A variable of which it is `''` can be null too. */
  readonly missing?: Missing;
  /** Of `read` and `eitherField`: the depth and number of the element it is in Mirth. */
  readonly position?: string;
  /** Of `mirth`: why it does not exist here, and what does. Of `marked`: what the mark says. */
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
  emptyTest: (about: string) => `${about}: empty text that is in the map is true in Mirth, and here it counts as not there`,
  javaPart: (about: string) => `${about}: Mirth fails the message when the text is shorter than that, and this gives what there is`,
  subcomponent: (about: string) => `${about}: where the component has no subcomponents Mirth has nothing under it, and this gives its text`,
  subcomponentWrite: (about: string) => `${about}: where the component has no subcomponents yet Mirth sends its text with line ends in it, and this writes the subcomponent`,
  lookedUp: (about: string) => `${about}: the script looks a map up by a name that is not written out there. If it is this one, nothing is found here: an HTTP answer has $r('<destination>').statusCode and .headers, an HTTP request sourceMap.headers and sourceMap.queryString, and the others do not exist or mean something else`,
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
  return { kind: 'marked', text: `notConverted(${quoted(shown)}, ${quoted(why)})`, notes: [], why };
}

/** What Mirth may have as a Java object. */
export const MAY_BE_JAVA: ReadonlySet<Kind> = new Set(['java', 'either', 'eitherField']);
/** What Mirth may have as the XML of a field, of which here is only the text. */
export const MAY_BE_READ: ReadonlySet<Kind> = new Set(['read', 'eitherField']);
/** What is known here to be something else in Mirth. */
export const NOT_JAVASCRIPTS: ReadonlySet<Kind> = new Set(['xml', 'read', 'java', 'either', 'eitherField', 'segment', 'mirth']);

const KEPT: Readonly<Partial<Record<Kind, ReadonlySet<Kind>>>> = {
  null: new Set<Kind>(['java', 'javas', 'either', 'eitherField', 'read']),
  empty: new Set<Kind>(['java', 'either', 'eitherField', 'read', 'text']),
};

function eitherKind(a: Kind, b: Kind): Kind {
  if (a === b || b === 'none') return a;
  if (a === 'none') return b;
  // A mark says nothing, and may stand only because of what else is known.
  if (a === 'marked') return b;
  if (b === 'marked') return a;
  if (KEPT[a]?.has(b) === true) return b;
  if (KEPT[b]?.has(a) === true) return a;
  const isRead = MAY_BE_READ.has(a) || MAY_BE_READ.has(b);
  const isJava = [a, b].some((kind) => MAY_BE_JAVA.has(kind) || kind === 'javas');
  if (isJava) return isRead ? 'eitherField' : 'either';
  return isRead ? 'read' : 'js';
}

/** What a variable or a function of the script is known to hold. */
export interface Held {
  readonly kind: Kind;
  readonly missing?: Missing | undefined;
  readonly position?: string | undefined;
}

/** Of a field of a message that is no HL7, or of one of several fields: never the position of another. */
export const NO_POSITION = '';

export function heldOf({ kind, missing, position, literal }: Held & Pick<Value, 'literal'>): Held {
  if (kind === 'null') return { kind, missing: 'null' };
  if (literal === '') return { kind: 'empty', missing: "''" };
  return { kind, missing: MAY_BE_JAVA.has(kind) ? missing : undefined, position: MAY_BE_READ.has(kind) ? position ?? NO_POSITION : undefined };
}

/** What is one of two. */
export function eitherOf(a: Held, b: Held): Held {
  const position = a.position === undefined || a.position === b.position ? b.position : b.position === undefined ? a.position : NO_POSITION;
  return { kind: eitherKind(a.kind, b.kind), missing: a.missing === "''" ? a.missing : b.missing ?? a.missing, position };
}

/** The same as part of a value. */
export function valuePart({ kind, missing, position }: Held): Pick<Value, 'kind' | 'missing' | 'position' | 'literal'> {
  if (kind === 'empty') return { kind: 'text', literal: '' };
  return {
    kind,
    ...(missing === undefined || !MAY_BE_JAVA.has(kind) ? {} : { missing }),
    ...(position === undefined || !MAY_BE_READ.has(kind) ? {} : { position }),
  };
}

export function isStaticSteps(steps: readonly Step[]): steps is readonly (string | number)[] {
  return steps.every((step) => typeof step !== 'object');
}
