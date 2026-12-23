// What the rules of the conversion share: the value of each node, and how a value is used.

import { fieldRead, type MessageView, type Part } from '../mirth-fields.js';
import type { MessageViews } from '../mirth-expression.js';
import type { Node } from './e4x-parser.js';
import { countNotes, isAnySegment, objectAt, placeNotes, placeOf, positionOf, type Place } from './place.js';
import { childNodes, type Tree } from './tree.js';
import { markedAs, NO_POSITION, type Note, type Reference, type Value } from './values.js';
import type { Variables } from './variables.js';

/** Which of Mirth's scripts it is, which decides what is in it and what its result means. */
export type ScriptRole = 'filter' | 'transformer' | 'response' | 'preprocessor' | 'postprocessor' | 'channel' | 'reader' | 'writer';

export interface ScriptContext {
  readonly role: ScriptRole;
  readonly views: MessageViews;
  /** Names that another script of the connector sets, and why this one does not see them. */
  readonly elsewhere: ReadonlyMap<string, string>;
  /** Names of the numbers that Mirth's Iterators around the script count with. */
  readonly counters?: ReadonlySet<string>;
  /** The quoted texts of all the scripts that share their variables. */
  readonly quoted?: ReadonlySet<string>;
}

/**
 * What a value is for. `text` and `test` are made of it at once; `value` goes into a variable or on in
 * an expression, whose kind is known; `keep` goes where its kind is no longer known.
 */
export type Use = 'text' | 'test' | 'value' | 'keep';

const ALWAYS_TRUE = 'a field is always true in Mirth, also when it is missing or empty: test its text, as in msg.find(path) !== undefined';
const EITHER_TEST = 'this is a value of a map or something else, and Mirth takes a value of a map as true whenever it is there, also empty text, 0 and false: write out what you mean, as in value != null, or value !== ""';
const WHOLE = 'a whole segment or field is XML in Mirth: name the component, or use getRaw for its HL7 text';
const WHOLE_MESSAGE = 'the message is XML as text in Mirth, and HL7 here: msg.toString() is its HL7 text';
const DATE_TEXT = 'the text of a date looks different here: use Dates.format(date, pattern)';
const LEFT_TOGETHER = 'a part of a component, which this Mirth channel does not take apart';
const NO_PLACE = 'this is not a field of an HL7 message as GalvaniGraph names them';

export class Conversion {
  private readonly values = new Map<Node, Value>();

  constructor(
    readonly source: string,
    readonly tree: Tree,
    readonly variables: Variables,
    readonly context: ScriptContext,
  ) {}

  set(node: Node, value: Value): void {
    this.values.set(node, value);
  }

  of(node: Node): Value {
    const value = this.values.get(node);
    if (value === undefined) throw new Error(`${node.type} was not converted before what it is in`);
    return value;
  }

  slice(node: Node): string {
    return this.source.slice(node.start, node.end);
  }

  mark(node: Node, why: string): Value {
    return markedAs(this.slice(node), why);
  }

  parent(node: Node): Node | undefined {
    return this.tree.parentOf.get(node);
  }

  /** The source of a node with its parts converted, each for its use. */
  rebuild(node: Node, use: Use | ((child: Node) => Use)): Value {
    const notes: Note[] = [];
    let text = '';
    let at = node.start;
    for (const child of childNodes(node)) {
      if (child.start < at) continue;
      const value = this.use(child, typeof use === 'string' ? use : use(child));
      text += this.source.slice(at, child.start) + value.text;
      notes.push(...value.notes);
      at = child.end;
    }
    return { kind: 'js', text: text + this.source.slice(at, node.end), notes };
  }

  use(node: Node, use: Use): Value {
    const value = this.of(node);
    switch (value.kind) {
      case 'mirth': return this.mark(node, value.why ?? '');
      case 'xml': return this.useField(node, value.reference!, use);
      case 'read': return use === 'test' ? this.mark(node, ALWAYS_TRUE) : { ...value, notes: use === 'keep' ? [...value.notes, { id: 'xmlText', about: this.slice(node) }] : value.notes };
      case 'java': return useJava(value, use, this.slice(node));
      case 'either': case 'eitherField': return use === 'test' ? this.mark(node, EITHER_TEST) : useEither(value, use, this.slice(node));
      case 'javas': return use === 'keep' ? useEither(value, use, this.slice(node)) : value;
      case 'date': return use === 'text' ? this.mark(node, DATE_TEXT) : value;
      default: return value;
    }
  }

  view(base: string): MessageView {
    return this.context.views[base === 'tmp' ? 'tmp' : 'msg'];
  }

  /** The place of a field of an HL7 message, or why there is none. */
  place(reference: Reference): Place | string {
    const view = this.view(reference.base);
    if (view.kind === 'unreadable') return view.why;
    if (view.kind !== 'hl7') return 'a message of this type is changed in another way in GalvaniGraph';
    const place = placeOf(reference);
    if (place === null) return NO_PLACE;
    return isLeftTogether(place, view) ? LEFT_TOGETHER : place;
  }

  /** The text of a field. */
  read(node: Node, reference: Reference): Value {
    const view = this.view(reference.base);
    if (view.kind !== 'hl7') return this.readOther(node, reference, view);
    const place = placeOf(reference);
    if (place === null) return this.mark(node, reference.steps.length === 0 ? WHOLE_MESSAGE : NO_PLACE);
    if (!place.isText) return this.mark(node, WHOLE);
    if (isLeftTogether(place, view)) return this.mark(node, LEFT_TOGETHER);
    // An empty field has one repetition in Mirth, whose text is empty, and none here.
    const isCounted = place.held === 2 && reference.root.length < 2;
    return {
      kind: 'read', position: positionOf(place), text: `(${place.object}${isCounted ? '?.' : '.'}find('${place.path}') ?? '').trim()`,
      notes: [...placeNotes(place, 'several'), ...(isCounted ? [{ id: 'absent' as const, about: place.shown }] : [])],
    };
  }

  private readOther(node: Node, { base, steps }: Reference, view: MessageView): Value {
    const parts = this.partsOf(steps);
    if (parts === null) return this.mark(node, 'a field that the script counts is read in another way in a message of this type');
    const read = fieldRead(base, view, parts, this.slice(node));
    if (typeof read === 'string' || read.script === null) return this.mark(node, typeof read === 'string' ? read : 'a field of this message has another name in a script here');
    return { kind: 'read', position: NO_POSITION, text: read.script, notes: (read.requires ?? []).length > 0 ? [{ id: 'absent', about: this.slice(node) }] : [] };
  }

  /** Null for steps that count with anything but an Iterator's number. */
  private partsOf(steps: Reference['steps']): readonly Part[] | null {
    const parts = steps.map((step) => {
      if (typeof step !== 'object') return step;
      return this.context.counters?.has(step.index) === true ? { variable: step.index } : null;
    });
    return parts.includes(null) ? null : parts.filter((part) => part !== null);
  }

  private useField(node: Node, reference: Reference, use: Use): Value {
    if (use === 'test') return this.numbered(reference, (object) => `(${object} !== undefined)`) ?? this.mark(node, ALWAYS_TRUE);
    const read = this.read(node, reference);
    if (read.kind === 'marked') return read;
    return { ...read, kind: use === 'text' ? 'text' : 'read', notes: use === 'keep' ? [...read.notes, { id: 'xmlText', about: this.slice(node) }] : read.notes };
  }

  /** A question to the one segment or repetition a number names, which Mirth has undefined for when it is not there. Null for a place without a number, which is always there. */
  numbered(reference: Reference, ask: (object: string) => string): Value | null {
    if (this.view(reference.base).kind !== 'hl7' || typeof reference.steps.at(-1) === 'string') return null;
    const place = placeOf(reference);
    const object = place && reference.steps.length > 0 ? objectAt(place) : null;
    return place === null || object === null ? null : { kind: 'boolean', text: ask(object), notes: countNotes(place) };
  }

  /** Whether Mirth would compare the XML of several segments, which is never equal to a text. */
  comparesSeveral(reference: Reference): boolean {
    if (this.view(reference.base).kind !== 'hl7') return false;
    const place = placeOf(reference);
    return place !== null && isAnySegment(place);
  }
}

function isLeftTogether({ levels }: Place, view: MessageView): boolean {
  return view.kind === 'hl7' && !view.hasSubcomponents && levels.length > 3;
}

function useEither(value: Value, use: Use, about: string): Value {
  const id = value.kind === 'eitherField' ? 'xmlText' : 'javaText';
  return use === 'keep' ? { ...value, notes: [...value.notes, { id, about }] } : value;
}

/** Whether a converted piece can be written twice. */
export function isName(text: string): boolean {
  return /^[\w$]+$/.test(text);
}

function javaTest({ text, bare, missing }: Value): string {
  if (bare !== undefined) return `(${bare} != null)`;
  if (missing !== "''") return `(${text} != null)`;
  return isName(text) ? `(${text} != null && ${text} !== '')` : `!['', null, undefined].includes(${text})`;
}

function useJava(value: Value, use: Use, about: string): Value {
  if (use !== 'test') return useEither(value, use, about);
  const id = value.bare === undefined && value.missing === "''" ? 'emptyTest' : 'javaTest';
  return { kind: 'boolean', text: javaTest(value), notes: [...value.notes, { id, about }] };
}
