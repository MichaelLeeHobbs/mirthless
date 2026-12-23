// Where in GalvaniGraph's message a place in Mirth's is.

import { HL7_SEGMENT, isBelow } from '../mirth-fields.js';
import type { Note, Reference } from './values.js';

interface Level {
  readonly name: string;
  /** A number counts from 0, and text is the script that gives one. */
  readonly index: number | string | null;
}

export interface Place {
  /** The message, segment or repetition to ask, as script. */
  readonly object: string;
  /** What to ask it for. */
  readonly path: string;
  /** The segment, then the field, component and subcomponent. */
  readonly levels: readonly Level[];
  /** How many of the levels `object` stands for: 0 for a message, 1 for a segment, 2 for a repetition. */
  readonly held: number;
  /** Whether it holds text, and no further fields or components. */
  readonly isText: boolean;
  /** For a note. */
  readonly shown: string;
}

/** The segments an HL7 v2 message has once. */
const ONCE: ReadonlySet<string> = new Set(['MSH', 'EVN', 'PID', 'PD1', 'PV1', 'PV2', 'MSA', 'QRD', 'QRF', 'SCH', 'TXA', 'MRG', 'BHS', 'BTS', 'FHS', 'FTS']);

function levelsOf({ root, steps }: Reference): readonly Level[] | null {
  const levels: Level[] = root.map((name) => ({ name, index: null }));
  // A variable holds one segment or repetition, so an index right after it counts nothing.
  let canCount = false;
  for (const step of steps) {
    if (typeof step === 'string') {
      levels.push({ name: step, index: null });
      canCount = true;
      continue;
    }
    const last = levels.at(-1);
    if (last === undefined || !canCount) return null;
    levels[levels.length - 1] = { name: last.name, index: typeof step === 'number' ? step : step.index };
    canCount = false;
  }
  return levels;
}

/** `OBX[2].5.1`; the levels the asked object stands for have no number. */
function pathOf(levels: readonly Level[], held: number): string {
  return levels.map(({ name, index }, depth) => {
    const own = depth === 0 ? name : name.slice(levels[depth - 1]!.name.length);
    return index === null || depth < held ? own : `${own}[${String(Number(index) + 1)}]`;
  }).join('');
}

function isHl7(levels: readonly Level[]): boolean {
  return levels.length > 0 && levels.length <= 4 && HL7_SEGMENT.test(levels[0]!.name)
    && levels.every(({ name, index }, depth) => (depth === 0 || isBelow(name, levels[depth - 1]!.name)) && (depth < 2 || index === null || index === 0));
}

/** Null for what is no place in an HL7 v2 message. */
export function placeOf(reference: Reference): Place | null {
  const named = levelsOf(reference);
  if (named === null || !isHl7(named)) return null;
  // The first and only component of a repetition is the component.
  const levels = named.map((level, depth) => (depth < 2 ? level : { name: level.name, index: null }));
  let object = reference.base;
  let held = reference.root.length;
  const [segment, field] = levels;
  if (held === 0 && typeof segment?.index === 'string') {
    object = `${object}.segments('${segment.name}')[${segment.index}]`;
    held = 1;
  }
  if (held < 2 && typeof field?.index === 'string') {
    object = `${object}.repetitions('${pathOf([segment!, { name: field.name, index: null }], held)}')[${field.index}]`;
    held = 2;
  }
  const last = levels.at(-1)!.name;
  return { object, path: pathOf(levels, held), levels, held, isText: levels.length >= 3 || last === 'MSH.1' || last === 'MSH.2', shown: last };
}

/** Whether the segment can be there more than once and the script does not say which. */
export function isAnySegment({ levels: [segment], held }: Place): boolean {
  return held === 0 && segment!.index === null && !ONCE.has(segment!.name);
}

function isAnyField({ levels: [segment, field], held }: Place): boolean {
  return held < 2 && field?.index === null && segment!.name !== 'MSH';
}

/** The depth and number of an element, by which Mirth puts it in its place when it writes the message. */
export function positionOf({ levels, shown }: Place): string {
  return `${String(levels.length)}:${shown.slice(shown.lastIndexOf('.') + 1)}`;
}

/** What differs where a component has no subcomponents. */
function subcomponentNotes({ levels, shown }: Place, several: 'several' | 'severalWrite'): readonly Note[] {
  if (levels.length !== 4) return [];
  if (several === 'severalWrite') return [{ id: 'subcomponentWrite', about: shown }];
  return shown.endsWith('.1') ? [{ id: 'subcomponent', about: shown }] : [];
}

export function placeNotes(place: Place, several: 'several' | 'severalWrite'): readonly Note[] {
  const counted = place.levels.some(({ index }, depth) => typeof index === 'number' && depth >= place.held);
  return [
    ...(isAnySegment(place) || isAnyField(place) ? [{ id: several, about: place.shown }] : []),
    ...(counted ? [{ id: 'absent' as const, about: place.path }] : []),
    ...subcomponentNotes(place, several),
  ];
}

/** The segments, or the repetitions of a field, that Mirth counts and goes through under one name; null for any other place. */
export function listAt(place: Place): string | null {
  const { object, path, levels, held } = place;
  if (levels.at(-1)!.index !== null || levels.length <= held) return null;
  if (levels.length === 1) return `${object}.segments('${path}')`;
  return levels.length === 2 && !isAnySegment(place) ? `${object}.repetitions('${path}')` : null;
}

/** An empty field has no repetitions here, and one in Mirth. */
export function countNotes(place: Place): readonly Note[] {
  return place.levels.length === 2 ? [{ id: 'counted', about: place.shown }] : [];
}

/** One segment or repetition as an object, for a variable; null where Mirth's variable holds a list or text. */
export function objectAt(place: Place): string | null {
  const { object, levels, held } = place;
  if (levels.length === held) return object;
  const last = levels.at(-1)!;
  if (levels.length > 2 || typeof last.index !== 'number') return null;
  const list = listAt({ ...place, levels: [...levels.slice(0, -1), { ...last, index: null }], path: pathOf([...levels.slice(0, -1), { ...last, index: null }], held) });
  return list === null ? null : `${list}[${String(last.index)}]`;
}

export function rootOf(place: Place): readonly string[] {
  return place.levels.map(({ name }) => name);
}
