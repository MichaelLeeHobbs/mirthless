import { type Hl7Encoding, encodingCharsString, withMissingEscape } from './hl7-encoding.js';
import type { Hl7Path } from './hl7-path.js';

/** Nested record: field → repetition → component → subComponent → value */
export type SegmentData = Record<string, unknown>;

/** Tells the receiver to delete what it has, where an empty value says nothing (HL7 v2 chapter 2). */
export const EXPLICIT_NULL = '""';

/** The first value at the depth the path names, as encoded. */
export function readFirst(segment: SegmentData, p: Hl7Path): string | undefined {
  if (p.field === undefined) return undefined;

  const fieldObj = segment[String(p.field)] as Record<string, unknown> | undefined;
  if (!fieldObj) return undefined;
  if (p.fieldRepetition === undefined) return asString(fieldObj);

  const repObj = fieldObj[String(p.fieldRepetition)] as Record<string, unknown> | undefined;
  if (!repObj) return undefined;
  if (p.component === undefined) return asString(repObj);

  const compObj = repObj[String(p.component)] as Record<string, unknown> | undefined;
  if (!compObj) return undefined;
  if (p.subComponent === undefined) return asString(compObj);

  const value = compObj[String(p.subComponent)];
  return asString(value);
}

/**
 * The value in each repetition of a field; a component is whole, with its subcomponents. A field that is
 * there but empty has one repetition, and one past the end of its segment none.
 */
export function valuesOf(segment: SegmentData, p: Hl7Path, enc: Hl7Encoding): ReadonlyArray<string | undefined> {
  const field = p.field ?? 0;
  if (field > highestKey(segment)) return [];
  const repetitions = (segment[String(field)] ?? {}) as Record<string, Record<string, Record<string, string>>>;
  if (p.segment === 'MSH' && field <= 2) return [asString(repetitions)];
  const count = Math.max(1, highestKey(repetitions));
  return Array.from({ length: count }, (_, at) => at + 1).map((key) => {
    const component = repetitions[String(key)]?.[String(p.component ?? 1)];
    if (!component) return undefined;
    return p.subComponent === undefined ? serializeSubComponents(component, enc) : component[String(p.subComponent)];
  });
}

/** The first of them that is not blank, or the one repetition the path names if that is not. */
export function firstText(values: ReadonlyArray<string | undefined>, p: Hl7Path, oneRepetition: boolean): string | undefined {
  const named = oneRepetition ? values.slice(p.fieldRepetition! - 1, p.fieldRepetition) : values;
  return named.find((text) => text !== undefined && text.trim() !== '');
}

/** Everything at the depth the path names, as encoded. */
export function readRaw(segment: SegmentData, p: Hl7Path, enc: Hl7Encoding): string | undefined {
  if (p.field === undefined) return serializeSegment(segment, enc);
  if (p.segment === 'MSH' && p.field <= 2) return asString(segment[String(p.field)]);

  const fieldObj = segment[String(p.field)] as Record<string, unknown> | undefined;
  if (!fieldObj) return undefined;
  if (p.fieldRepetition === undefined) return highestKey(fieldObj) === 0 ? undefined : serializeFieldRepetitions(fieldObj, enc);

  const repObj = fieldObj[String(p.fieldRepetition)] as Record<string, unknown> | undefined;
  if (!repObj) return undefined;
  if (p.component === undefined) return serializeComponents(repObj, enc);

  const compObj = repObj[String(p.component)] as Record<string, string> | undefined;
  if (!compObj) return undefined;
  if (p.subComponent === undefined) return serializeSubComponents(compObj, enc);
  return compObj[String(p.subComponent)];
}

/** Field 0 is where `SegmentData` keeps the name. */
function refuseName(p: Hl7Path): void {
  if (p.field === 0) throw new Error(`${p.segment}.0 is no field: fields count from 1, and a segment keeps its name`);
}

/** Replaces everything at the depth the path names; missing levels above it are created. */
export function writeAt(segment: SegmentData, p: Hl7Path, value: string, enc: Hl7Encoding): void {
  if (p.field === undefined) return;
  refuseName(p);

  const fieldKey = String(p.field);
  if (p.fieldRepetition === undefined) {
    segment[fieldKey] = parseFieldRepetitions(value, enc);
    return;
  }
  if (!segment[fieldKey]) segment[fieldKey] = {};
  const fieldObj = segment[fieldKey] as Record<string, unknown>;

  const repKey = String(p.fieldRepetition);
  if (p.component === undefined) {
    fieldObj[repKey] = parseComponents(value, enc);
    return;
  }
  if (!fieldObj[repKey]) fieldObj[repKey] = {};
  const repObj = fieldObj[repKey] as Record<string, unknown>;

  const compKey = String(p.component);
  if (p.subComponent === undefined) {
    repObj[compKey] = parseSubComponents(value, enc);
    return;
  }
  if (!repObj[compKey]) repObj[compKey] = {};
  (repObj[compKey] as Record<string, unknown>)[String(p.subComponent)] = value;
}

/** Deletes everything at the depth the path names, which is a field or below it. */
export function deleteAt(segment: SegmentData, p: Hl7Path): void {
  refuseName(p);
  if (p.fieldRepetition === undefined) {
    delete segment[String(p.field)];
    return;
  }

  const fieldObj = segment[String(p.field)] as Record<string, unknown> | undefined;
  if (!fieldObj) return;
  if (p.component === undefined) {
    delete fieldObj[String(p.fieldRepetition)];
    return;
  }

  const repObj = fieldObj[String(p.fieldRepetition)] as Record<string, unknown> | undefined;
  if (!repObj) return;
  if (p.subComponent === undefined) {
    delete repObj[String(p.component)];
    return;
  }

  const compObj = repObj[String(p.component)] as Record<string, unknown> | undefined;
  if (!compObj) return;
  delete compObj[String(p.subComponent)];
}

export function parseSegment(line: string, enc: Hl7Encoding): SegmentData {
  // A line such as `MSH#^~\&#` in a message with other delimiters is no header of it, and has to be kept as it is.
  if (line.startsWith(`MSH${enc.fieldSep}`)) {
    return parseMshSegment(line, enc);
  }
  const fields = line.split(enc.fieldSep);
  const name = fields.shift() ?? '';
  const result: SegmentData = { '0': name };

  for (let i = 0; i < fields.length; i++) {
    result[String(i + 1)] = parseField(fields[i]!, enc);
  }

  return result;
}

export function parseMshSegment(line: string, enc: Hl7Encoding): SegmentData {
  const fields = line.split(enc.fieldSep);
  fields.shift();

  const result: SegmentData = { '0': 'MSH' };

  result['1'] = { '1': { '1': { '1': enc.fieldSep } } };
  // Otherwise kept as sent: HL7 2.7 adds a fifth (truncation) character after the four delimiters.
  const encodingField = withMissingEscape(enc.fieldSep, fields.shift()!);
  result['2'] = { '1': { '1': { '1': encodingField } } };

  for (let i = 0; i < fields.length; i++) {
    result[String(i + 3)] = parseField(fields[i]!, enc);
  }

  return result;
}

/** An empty field has no value to read, but keeps its place, so that a trailing one is written back. */
export function parseField(fieldStr: string, enc: Hl7Encoding): Record<string, unknown> {
  return fieldStr === '' ? {} : parseFieldRepetitions(fieldStr, enc);
}

export function parseFieldRepetitions(fieldStr: string, enc: Hl7Encoding): Record<string, unknown> {
  const repetitions = fieldStr.split(enc.repetitionSep);
  const result: Record<string, unknown> = {};
  for (let i = 0; i < repetitions.length; i++) {
    result[String(i + 1)] = parseComponents(repetitions[i]!, enc);
  }
  return result;
}

export function parseComponents(fieldStr: string, enc: Hl7Encoding): Record<string, unknown> {
  const components = fieldStr.split(enc.componentSep);
  const result: Record<string, unknown> = {};
  for (let i = 0; i < components.length; i++) {
    result[String(i + 1)] = parseSubComponents(components[i]!, enc);
  }
  return result;
}

export function parseSubComponents(compStr: string, enc: Hl7Encoding): Record<string, string> {
  const subs = compStr.split(enc.subComponentSep);
  const result: Record<string, string> = {};
  for (let i = 0; i < subs.length; i++) {
    result[String(i + 1)] = subs[i]!;
  }
  return result;
}

export function serializeSegment(segment: SegmentData, enc: Hl7Encoding): string {
  const name = segment['0'] as string;
  const isMsh = name === 'MSH';

  const maxField = highestKey(segment);
  if (maxField === 0) return name;

  const startField = isMsh ? 1 : 1;
  const parts: string[] = [name];

  for (let f = startField; f <= maxField; f++) {
    if (isMsh && f === 1) {
      // MSH.1 is the field separator itself — already used as the join char
      continue;
    }
    if (isMsh && f === 2) {
      parts.push(asString(segment['2']) ?? encodingCharsString(enc));
      continue;
    }
    const fieldObj = segment[String(f)] as Record<string, unknown> | undefined;
    if (!fieldObj) {
      parts.push('');
      continue;
    }
    parts.push(serializeFieldRepetitions(fieldObj, enc));
  }

  return parts.join(enc.fieldSep);
}

export function serializeFieldRepetitions(fieldObj: Record<string, unknown>, enc: Hl7Encoding): string {
  const maxRep = highestKey(fieldObj);
  const reps: string[] = [];
  for (let r = 1; r <= maxRep; r++) {
    const repObj = fieldObj[String(r)] as Record<string, unknown> | undefined;
    reps.push(repObj ? serializeComponents(repObj, enc) : '');
  }
  return reps.join(enc.repetitionSep);
}

export function serializeComponents(repObj: Record<string, unknown>, enc: Hl7Encoding): string {
  const maxComp = highestKey(repObj);
  const comps: string[] = [];
  for (let c = 1; c <= maxComp; c++) {
    const compObj = repObj[String(c)] as Record<string, string> | undefined;
    comps.push(compObj ? serializeSubComponents(compObj, enc) : '');
  }
  return comps.join(enc.componentSep);
}

export function serializeSubComponents(compObj: Record<string, string>, enc: Hl7Encoding): string {
  const maxSub = highestKey(compObj);
  const subs: string[] = [];
  for (let s = 1; s <= maxSub; s++) {
    subs.push(compObj[String(s)] ?? '');
  }
  return subs.join(enc.subComponentSep);
}

/** The last field, repetition, component or subcomponent there is, or 0. An empty field is a key too. */
export function highestKey(obj: Record<string, unknown>): number {
  let highest = 0;
  // Not Math.max(...keys): a call takes only so many arguments, and a field can hold more values.
  for (const key of Object.keys(obj)) highest = Math.max(highest, Number(key));
  return highest;
}

export function asString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const first = obj['1'];
    if (first !== undefined) return asString(first);
  }
  return undefined;
}
