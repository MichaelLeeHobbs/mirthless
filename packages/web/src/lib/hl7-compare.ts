import { outlineHl7, unescapeValue, type Hl7Encoding, type Hl7OutlineSegment } from '@galvanigraph/core-util';
import { isHl7, namedRows, segmentTitle, type NamedRow } from './hl7-view.js';

export interface Hl7Change {
  /** In the later text, or in the earlier one for what only that has. Null for a line that no path can name. */
  readonly path: string | null;
  /** The segment's path in the earlier text, when it has another number there. */
  readonly was: string | null;
  readonly name: string;
  /** As encoded. Null when the text does not have the segment. */
  readonly before: string | null;
  readonly after: string | null;
}

interface Side {
  readonly encoding: Hl7Encoding;
  readonly segments: readonly Hl7OutlineSegment[];
}

/** Null for what is not one message with fields: a batch, or a header that names no separators. */
function sideOf(content: string): Side | null {
  if (!isHl7(content)) return null;
  const { envelope, messages } = outlineHl7(content);
  const message = messages[0];
  return message?.encoding && messages.length === 1 && envelope.length === 0 ? { encoding: message.encoding, segments: message.segments } : null;
}

interface Candidate {
  readonly segment: Hl7OutlineSegment;
  /** Its name and then its fields. A line that no path can name is only like itself. */
  readonly parts: readonly string[];
}

const candidatesOf = (segments: readonly Hl7OutlineSegment[], { fieldSep }: Hl7Encoding): Candidate[] =>
  segments.map((segment) => ({ segment, parts: segment.path === null ? [segment.text] : [segment.name, ...segment.text.split(fieldSep).slice(1)] }));

/** 0 for two kinds of segment, and more for two of one kind, however different. */
function likeness({ parts: a }: Candidate, { parts: b }: Candidate): number {
  if (a[0] !== b[0]) return 0;
  let same = 0;
  let filled = 0;
  for (let i = 1; i < Math.max(a.length, b.length); i += 1) {
    const [left = '', right = ''] = [a[i], b[i]];
    if (left === '' && right === '') continue;
    // Mostly the segment's number, which changes when one before it goes.
    const weight = i === 1 ? 0.5 : 1;
    filled += weight;
    if (left === right) same += weight;
  }
  return 0.1 + (filled === 0 ? 1 : same / filled);
}

type Pair = readonly [before: Hl7OutlineSegment | null, after: Hl7OutlineSegment | null];

const STEP = { PAIR: 0, REMOVED: 1, ADDED: 2 } as const;

/** For each place in both lists, the step that leads to the most alike pairs from there on. */
function bestSteps(before: readonly Candidate[], after: readonly Candidate[]): Uint8Array {
  const width = after.length + 1;
  const steps = new Uint8Array((before.length + 1) * width).fill(STEP.ADDED);
  let next = new Float64Array(width);
  for (let i = before.length - 1; i >= 0; i -= 1) {
    const row = new Float64Array(width);
    steps[i * width + after.length] = STEP.REMOVED;
    for (let j = after.length - 1; j >= 0; j -= 1) {
      const alike = likeness(before[i]!, after[j]!);
      const paired = alike === 0 ? -1 : alike + next[j + 1]!;
      const best = Math.max(paired, next[j]!, row[j + 1]!);
      row[j] = best;
      if (best === paired) steps[i * width + j] = STEP.PAIR;
      else if (best === next[j]!) steps[i * width + j] = STEP.REMOVED;
    }
    next = row;
  }
  return steps;
}

function pairUp(before: readonly Candidate[], after: readonly Candidate[]): Pair[] {
  const steps = bestSteps(before, after);
  const pairs: Pair[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    const step = steps[i * (after.length + 1) + j];
    pairs.push([step === STEP.ADDED ? null : before[i]!.segment, step === STEP.REMOVED ? null : after[j]!.segment]);
    if (step !== STEP.ADDED) i += 1;
    if (step !== STEP.REMOVED) j += 1;
  }
  return pairs;
}

/** Pairs to weigh in a tenth of a second or so. */
const MAX_PAIRS = 1_000_000;

/** The segments that differ, those of one kind beside each other. Null when there are too many to weigh. */
function differingSegments(before: Side, after: Side): Pair[] | null {
  const [a, b] = [before.segments, after.segments];
  const isSame = (left: Hl7OutlineSegment | undefined, right: Hl7OutlineSegment | undefined): boolean => left !== undefined && left.text === right?.text;
  let start = 0;
  while (isSame(a[start], b[start])) start += 1;
  let end = 0;
  while (end < Math.min(a.length, b.length) - start && isSame(a[a.length - 1 - end], b[b.length - 1 - end])) end += 1;
  const [left, right] = [a.slice(start, a.length - end), b.slice(start, b.length - end)];
  if (left.length * right.length > MAX_PAIRS) return null;
  return pairUp(candidatesOf(left, before.encoding), candidatesOf(right, after.encoding));
}

type Place = readonly [field: number, repetition: number, component: number, subComponent: number];

const placeOf = (row: NamedRow): Place => [row.field, Number(/\.\d+\[(\d+)\]/.exec(row.path ?? '')?.[1] ?? 1), row.component ?? 1, row.subComponent ?? 1];

const inOrder = (a: Place, b: Place): number => a.map((part, i) => part - b[i]!).find((difference) => difference !== 0) ?? 0;

/** By place, as a script reads the only value of `PID.5` by `PID.5.1` too. */
const valuesOf = (segment: Hl7OutlineSegment, encoding: Hl7Encoding): ReadonlyMap<string, NamedRow> =>
  new Map(namedRows(segment, encoding).filter((row) => !row.whole).map((row) => [placeOf(row).join(), row]));

function changedValues(before: Hl7OutlineSegment, after: Hl7OutlineSegment, encodings: readonly [Hl7Encoding, Hl7Encoding]): Hl7Change[] {
  const [left, right] = [valuesOf(before, encodings[0]), valuesOf(after, encodings[1])];
  const [a, b] = encodings;
  const isOneEncoding = a.fieldSep === b.fieldSep && a.componentSep === b.componentSep && a.repetitionSep === b.repetitionSep
    && a.escapeChar === b.escapeChar && a.subComponentSep === b.subComponentSep;
  // MSH-1 and MSH-2 are the separators themselves.
  const read = (row: NamedRow | undefined, encoding: Hl7Encoding): string =>
    (row === undefined || isOneEncoding || (after.name === 'MSH' && row.field <= 2) ? row?.value ?? '' : unescapeValue(row.value, encoding));
  const changes: { readonly place: Place; readonly change: Hl7Change }[] = [];
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const [old, now] = [left.get(key), right.get(key)];
    if (read(old, a) === read(now, b)) continue;
    // The one with more parts says more of where the value is.
    const isOld = now === undefined || (old !== undefined && old.path!.length - before.path!.length > now.path!.length - after.path!.length);
    const { row, segment } = isOld ? { row: old!, segment: before } : { row: now, segment: after };
    const path = `${after.path!}${row.path!.slice(segment.path!.length)}`;
    changes.push({ place: placeOf(row), change: { path, was: before.path === after.path ? null : before.path, name: row.name, before: old?.value ?? '', after: now?.value ?? '' } });
  }
  return changes.sort((x, y) => inOrder(x.place, y.place)).map(({ change }) => change);
}

/**
 * What differs between two HL7 v2 messages, by path: a value on a line of its own, and an added or removed segment on one.
 * A value that is missing is the same as an empty one. Null when they cannot be compared by field.
 */
export function compareHl7(before: string, after: string): readonly Hl7Change[] | null {
  const [left, right] = [sideOf(before), sideOf(after)];
  const pairs = left === null || right === null ? null : differingSegments(left, right);
  if (pairs === null) return null;
  return pairs.flatMap(([old, now]) => {
    if (old?.path && now?.path) return changedValues(old, now, [left!.encoding, right!.encoding]);
    if (old !== null && now !== null) return [];
    const { path, name } = (now ?? old)!;
    return [{ path, was: null, name: path === null ? '' : segmentTitle(name), before: old?.text ?? null, after: now?.text ?? null }];
  });
}
