import { detectEncoding, splitSegments, withMissingEscape, type Hl7Encoding } from './hl7-encoding.js';
import { batchEnvelope, splitHl7Batch } from './hl7-batch.js';

export interface Hl7OutlineSegment {
  readonly name: string;
  /** What a script names it by, such as `OBX[2]`; null for a line that no path can name. */
  readonly path: string | null;
  readonly text: string;
}

export interface Hl7OutlineMessage {
  readonly text: string;
  /** Null when `problem` says why the fields cannot be told apart. */
  readonly encoding: Hl7Encoding | null;
  readonly problem: string | null;
  readonly segments: readonly Hl7OutlineSegment[];
}

export interface Hl7Outline {
  /** The lines around the messages of a batch. */
  readonly envelope: readonly string[];
  readonly messages: readonly Hl7OutlineMessage[];
}

export interface Hl7Row {
  readonly path: string | null;
  /** As encoded, with every separator and escape sequence. */
  readonly value: string;
  /** More than one value: `getRaw` reads all of it, and `get` only the first. */
  readonly whole: boolean;
  readonly level: 'field' | 'repetition' | 'component' | 'subComponent';
  readonly field: number;
  readonly component: number | null;
  readonly subComponent: number | null;
}

const NAMEABLE = /^[A-Z][A-Z0-9]{2}$/;

/** `Hl7Message` reads each line that starts with MSH as a header. */
function segmentName(line: string, fieldSep: string): string {
  if (line.startsWith('MSH')) return 'MSH';
  const end = line.indexOf(fieldSep);
  return end < 0 ? line : line.slice(0, end);
}

function countNames(names: readonly string[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
}

function outlineSegments(text: string, encoding: Hl7Encoding): Hl7OutlineSegment[] {
  const lines = splitSegments(text, encoding);
  const names = lines.map((line) => segmentName(line, encoding.fieldSep));
  const totals = countNames(names);
  const seen = new Map<string, number>();
  return lines.map((line, i) => {
    const name = names[i]!;
    const nth = (seen.get(name) ?? 0) + 1;
    seen.set(name, nth);
    const index = totals.get(name) === 1 ? '' : `[${String(nth)}]`;
    // A second header with a separator of its own has no fields that a path could read.
    const isSplit = line.length === name.length || line.startsWith(encoding.fieldSep, name.length);
    return { name, path: isSplit && NAMEABLE.test(name) ? `${name}${index}` : null, text: line };
  });
}

function unreadable(text: string, cause: unknown): Hl7OutlineMessage {
  return { text, encoding: null, problem: cause instanceof Error ? cause.message : String(cause), segments: [] };
}

function outlineMessage(text: string): Hl7OutlineMessage {
  try {
    const encoding = detectEncoding(text);
    return { text, encoding, problem: null, segments: outlineSegments(text, encoding) };
  } catch (cause) {
    return unreadable(text, cause);
  }
}

/**
 * A stored HL7 v2 text as its messages and segments, read as `Hl7Message` and
 * the batch splitter read it. A message that they refuse has a `problem`.
 */
export function outlineHl7(raw: string): Hl7Outline {
  // Hl7Message leaves out the same: a byte order mark, blank lines.
  const text = raw.replace(/^\s+/, '');
  if (text.startsWith('MSH')) return { envelope: [], messages: [outlineMessage(text)] };
  try {
    return { envelope: batchEnvelope(text), messages: splitHl7Batch(text).map(outlineMessage) };
  } catch (cause) {
    return { envelope: [], messages: [unreadable(text, cause)] };
  }
}

type Place = Pick<Hl7Row, 'path' | 'level' | 'field' | 'component' | 'subComponent'>;

const below = (path: string | null, part: string): string | null => (path === null ? null : `${path}${part}`);

function componentRows(text: string, place: Place, encoding: Hl7Encoding): Hl7Row[] {
  const values = text.split(encoding.subComponentSep);
  const rows: Hl7Row[] = [{ ...place, value: text, whole: values.length > 1 }];
  if (values.length === 1) return rows;
  values.forEach((value, i) => {
    rows.push({ ...place, path: below(place.path, `.${String(i + 1)}`), level: 'subComponent', subComponent: i + 1, value, whole: false });
  });
  return rows;
}

/** A field that does not repeat, or one repetition of it. */
function repetitionRows(text: string, place: Place, encoding: Hl7Encoding): Hl7Row[] {
  const components = text.split(encoding.componentSep);
  const isOneValue = components.length === 1 && !text.includes(encoding.subComponentSep);
  const rows: Hl7Row[] = [{ ...place, value: text, whole: !isOneValue }];
  if (isOneValue) return rows;
  components.forEach((component, i) => {
    const at: Place = { ...place, path: below(place.path, `.${String(i + 1)}`), level: 'component', component: i + 1 };
    for (const row of componentRows(component, at, encoding)) rows.push(row);
  });
  return rows;
}

function fieldRows(text: string, place: Place, encoding: Hl7Encoding): Hl7Row[] {
  const repetitions = text.split(encoding.repetitionSep);
  if (repetitions.length === 1) return repetitionRows(text, place, encoding);
  const rows: Hl7Row[] = [{ ...place, value: text, whole: true }];
  repetitions.forEach((repetition, i) => {
    const at: Place = { ...place, path: below(place.path, `[${String(i + 1)}]`), level: 'repetition' };
    for (const row of repetitionRows(repetition, at, encoding)) rows.push(row);
  });
  return rows;
}

/** Every field of a segment, each followed by the values it is made of. */
export function outlineRows(segment: Hl7OutlineSegment, encoding: Hl7Encoding): Hl7Row[] {
  const fields = segment.text.split(encoding.fieldSep).slice(1);
  const isHeader = segment.name === 'MSH';
  // MSH-1 is the separator itself, and MSH-2 names the others, so neither is split by them.
  if (isHeader) fields.unshift(encoding.fieldSep);
  const rows: Hl7Row[] = [];
  fields.forEach((text, i) => {
    const place: Place = { path: below(segment.path, `.${String(i + 1)}`), level: 'field', field: i + 1, component: null, subComponent: null };
    if (isHeader && i < 2) rows.push({ ...place, value: i === 1 ? withMissingEscape(encoding.fieldSep, text) : text, whole: false });
    else for (const row of fieldRows(text, place, encoding)) rows.push(row);
  });
  return rows;
}
