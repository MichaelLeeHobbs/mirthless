import {
  type Hl7Encoding, detectEncoding, encodingCharsString, splitSegments, escapeValue, unescapeValue, escapeStructural,
  hexEscapeCharset,
} from './hl7-encoding.js';
import { numbered, parsePath, type Hl7Path } from './hl7-path.js';
import { refuseFarPosition } from '../written-position.js';

/** Nested record: field → repetition → component → subComponent → value */
type SegmentData = Record<string, unknown>;

export interface Hl7ParseOptions {
  /** The sender writes a hex escape of 4, 8, 12… digits as Unicode code points (a channel's HL7 v2 setting, D-392). */
  readonly hexCodePoints?: boolean | undefined;
}

export class Hl7Message {
  private readonly segments: SegmentData[];
  private readonly _encoding: Hl7Encoding;
  private readonly hexCodePoints: boolean;

  private constructor(segments: SegmentData[], encoding: Hl7Encoding, hexCodePoints: boolean) {
    this.segments = segments;
    this._encoding = encoding;
    this.hexCodePoints = hexCodePoints;
  }

  get encoding(): Hl7Encoding {
    return this._encoding;
  }

  /** MSH.9 message type (e.g. 'ADT^A01'). */
  get messageType(): string {
    return this.get('MSH.9') ?? '';
  }

  get messageControlId(): string {
    return this.get('MSH.10') ?? '';
  }

  static parse(raw: string, options: Hl7ParseOptions = {}): Hl7Message {
    if (!raw || typeof raw !== 'string') {
      throw new Error('HL7 message must be a non-empty string');
    }
    // A byte order mark or blank lines before the header are not part of the message.
    const text = raw.replace(/^\s+/, '');
    if (!text.startsWith('MSH')) {
      throw new Error('HL7 message must start with MSH');
    }

    const encoding = detectEncoding(text);
    const segmentLines = splitSegments(text, encoding);
    const segments: SegmentData[] = [];

    for (const line of segmentLines) {
      segments.push(parseSegment(line, encoding));
    }

    return new Hl7Message(segments, encoding, options.hexCodePoints === true);
  }

  /**
   * As encoded (escape sequences such as `\\T\\` are not decoded). A path that
   * stops above a single value returns the FIRST value below it: `PID.5` on
   * `DOE^JOHN` is `DOE`. Use {@link getRaw} for everything at that depth and
   * {@link getText} to read free text.
   */
  get(path: string): string | undefined {
    const p = parsePath(path, true);

    const segment = this.findSegment(p.segment, p.segmentIndex);
    if (!segment) return undefined;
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
   * The first value that is not blank in the segments and repetitions the path does not number, as
   * encoded: `OBX.5.1` goes through every OBX, `OBX[2].5.1` through one. A component is whole,
   * with its subcomponents. A repetition with a number, of a segment without one, is counted over all of them.
   */
  find(path: string): string | undefined {
    const p = parsePath(path, false);
    const only = numbered(path);
    if (p.field === undefined) return undefined;
    const values = this.segmentsAt(p, only.segment).flatMap((segment) => this.valuesOf(segment, p.field!, p));
    const named = only.repetition ? values.slice(p.fieldRepetition! - 1, p.fieldRepetition) : values;
    return named.find((text) => text !== undefined && text.trim() !== '');
  }

  /**
   * How many repetitions the field has, in every segment the path does not number. A field that is
   * there but empty has one, and one past the end of its segment none.
   */
  getRepetitionCount(path: string): number {
    const p = parsePath(path, false);
    if (p.field === undefined) throw new Error(`"${path}" names no field`);
    return this.segmentsAt(p, numbered(path).segment).reduce((count, segment) => count + this.valuesOf(segment, p.field!, p).length, 0);
  }

  private segmentsAt(p: Hl7Path, one: boolean): readonly SegmentData[] {
    const segments = this.segments.filter((segment) => segment['0'] === p.segment);
    return one ? segments.slice(p.segmentIndex - 1, p.segmentIndex) : segments;
  }

  /** The value in each repetition of a field. */
  private valuesOf(segment: SegmentData, field: number, p: Hl7Path): ReadonlyArray<string | undefined> {
    if (field > numericKeys(segment).reduce((max, key) => Math.max(max, key), 0)) return [];
    const repetitions = (segment[String(field)] ?? {}) as Record<string, Record<string, Record<string, string>>>;
    if (p.segment === 'MSH' && field <= 2) return [asString(repetitions)];
    const count = numericKeys(repetitions).reduce((max, key) => Math.max(max, key), 1);
    return Array.from({ length: count }, (_, at) => at + 1).map((key) => {
      const component = repetitions[String(key)]?.[String(p.component ?? 1)];
      if (!component) return undefined;
      return p.subComponent === undefined ? serializeSubComponents(component, this._encoding) : component[String(p.subComponent)];
    });
  }

  /** Hex escapes (`\\X..\\`) decode in the charset MSH-18 names at the time of the call. */
  getText(path: string): string | undefined {
    const raw = this.get(path);
    if (raw === undefined) return undefined;
    const hasHex = raw.includes(`${this._encoding.escapeChar}X`);
    return unescapeValue(raw, this._encoding, hasHex ? hexEscapeCharset(this.get('MSH.18')) : undefined, this.hexCodePoints);
  }

  /**
   * Everything at the depth the path names, as encoded: `PID.5` is the whole
   * field with every repetition and component.
   */
  getRaw(path: string): string | undefined {
    const p = parsePath(path, false);
    const segment = this.findSegment(p.segment, p.segmentIndex);
    if (!segment) return undefined;
    if (p.field === undefined) return serializeSegment(segment, this._encoding);
    if (p.segment === 'MSH' && p.field <= 2) return asString(segment[String(p.field)]);

    const fieldObj = segment[String(p.field)] as Record<string, unknown> | undefined;
    if (!fieldObj || numericKeys(fieldObj).length === 0) return undefined;
    if (p.fieldRepetition === undefined) return serializeFieldRepetitions(fieldObj, this._encoding);

    const repObj = fieldObj[String(p.fieldRepetition)] as Record<string, unknown> | undefined;
    if (!repObj) return undefined;
    if (p.component === undefined) return serializeComponents(repObj, this._encoding);

    const compObj = repObj[String(p.component)] as Record<string, string> | undefined;
    if (!compObj) return undefined;
    if (p.subComponent === undefined) return serializeSubComponents(compObj, this._encoding);
    return compObj[String(p.subComponent)];
  }

  /**
   * Replaces everything at the depth the path names; missing levels above it
   * are created. Component, repetition and subcomponent separators in the value
   * are kept, so a composite can be set in one call (`set('OBX.3', 'CODE^Text')`).
   * A field separator or line break is always encoded: it would otherwise add
   * fields or segments. Use {@link setText} to store free text.
   */
  set(path: string, value: string): void {
    const p = parsePath(path, false);
    const isDelimiterField = p.segment === 'MSH' && p.field !== undefined && p.field <= 2;
    if (isDelimiterField) {
      this.segmentFor(p)[String(p.field)] = { '1': { '1': { '1': value } } };
      return;
    }
    this.store(path, p, escapeStructural(value, this._encoding));
  }

  /** Replace whatever the path names with free text, encoding every delimiter so it stays one value. */
  setText(path: string, value: string): void {
    this.store(path, parsePath(path, false), escapeValue(value, this._encoding));
  }

  private segmentFor(p: ReturnType<typeof parsePath>): SegmentData {
    let segment = this.findSegment(p.segment, p.segmentIndex);
    if (!segment) {
      segment = { '0': p.segment };
      this.segments.push(segment);
    }
    return segment;
  }

  private store(path: string, p: ReturnType<typeof parsePath>, value: string): void {
    if (p.field !== undefined) refuseFarPosition(path, p.field, [p.fieldRepetition, p.component, p.subComponent]);
    const segment = this.segmentFor(p);
    if (p.field === undefined) return;
    const enc = this._encoding;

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

  /** Deletes everything at the depth the path names: `PID` removes the segment, `PID.5` the whole field. */
  delete(path: string): void {
    // No auto-resolve: the indices the caller left out say how much to delete.
    const p = parsePath(path, false);

    if (p.field === undefined) {
      const idx = this.findSegmentIndex(p.segment, p.segmentIndex);
      if (idx !== -1) {
        this.segments.splice(idx, 1);
      }
      return;
    }

    const segment = this.findSegment(p.segment, p.segmentIndex);
    if (!segment) return;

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

  getSegmentString(name: string, index = 1): string | undefined {
    const segment = this.findSegment(name, index);
    if (!segment) return undefined;
    return serializeSegment(segment, this._encoding);
  }

  getSegmentCount(name: string): number {
    let count = 0;
    for (const seg of this.segments) {
      if (seg['0'] === name) count++;
    }
    return count;
  }

  toString(): string {
    return this.segments
      .map((seg) => serializeSegment(seg, this._encoding))
      .join(this._encoding.segmentSep);
  }

  private findSegment(name: string, index: number): SegmentData | undefined {
    let count = 0;
    for (const seg of this.segments) {
      if (seg['0'] === name) {
        count++;
        if (count === index) return seg;
      }
    }
    return undefined;
  }

  private findSegmentIndex(name: string, index: number): number {
    let count = 0;
    for (let i = 0; i < this.segments.length; i++) {
      if (this.segments[i]!['0'] === name) {
        count++;
        if (count === index) return i;
      }
    }
    return -1;
  }
}

function parseSegment(line: string, enc: Hl7Encoding): SegmentData {
  if (line.startsWith('MSH')) {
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

function parseMshSegment(line: string, enc: Hl7Encoding): SegmentData {
  const fields = line.split(enc.fieldSep);
  fields.shift();

  const result: SegmentData = { '0': 'MSH' };

  result['1'] = { '1': { '1': { '1': enc.fieldSep } } };
  // Kept as sent: HL7 2.7 adds a fifth (truncation) character after the four delimiters.
  const encodingField = fields.shift() ?? encodingCharsString(enc);
  result['2'] = { '1': { '1': { '1': encodingField } } };

  for (let i = 0; i < fields.length; i++) {
    result[String(i + 3)] = parseField(fields[i]!, enc);
  }

  return result;
}

/** An empty field has no value to read, but keeps its place, so that a trailing one is written back. */
function parseField(fieldStr: string, enc: Hl7Encoding): Record<string, unknown> {
  return fieldStr === '' ? {} : parseFieldRepetitions(fieldStr, enc);
}

function parseFieldRepetitions(fieldStr: string, enc: Hl7Encoding): Record<string, unknown> {
  const repetitions = fieldStr.split(enc.repetitionSep);
  const result: Record<string, unknown> = {};
  for (let i = 0; i < repetitions.length; i++) {
    result[String(i + 1)] = parseComponents(repetitions[i]!, enc);
  }
  return result;
}

function parseComponents(fieldStr: string, enc: Hl7Encoding): Record<string, unknown> {
  const components = fieldStr.split(enc.componentSep);
  const result: Record<string, unknown> = {};
  for (let i = 0; i < components.length; i++) {
    result[String(i + 1)] = parseSubComponents(components[i]!, enc);
  }
  return result;
}

function parseSubComponents(compStr: string, enc: Hl7Encoding): Record<string, string> {
  const subs = compStr.split(enc.subComponentSep);
  const result: Record<string, string> = {};
  for (let i = 0; i < subs.length; i++) {
    result[String(i + 1)] = subs[i]!;
  }
  return result;
}

function serializeSegment(segment: SegmentData, enc: Hl7Encoding): string {
  const name = segment['0'] as string;
  const isMsh = name === 'MSH';

  // Not Math.max(...keys): a call takes only so many arguments, and an empty field is a key too.
  const maxField = numericKeys(segment).reduce((max, key) => Math.max(max, key), 0);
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

function serializeFieldRepetitions(fieldObj: Record<string, unknown>, enc: Hl7Encoding): string {
  const keys = numericKeys(fieldObj);
  if (keys.length === 0) return '';
  const maxRep = Math.max(...keys);
  const reps: string[] = [];
  for (let r = 1; r <= maxRep; r++) {
    const repObj = fieldObj[String(r)] as Record<string, unknown> | undefined;
    reps.push(repObj ? serializeComponents(repObj, enc) : '');
  }
  return reps.join(enc.repetitionSep);
}

function serializeComponents(repObj: Record<string, unknown>, enc: Hl7Encoding): string {
  const keys = numericKeys(repObj);
  if (keys.length === 0) return '';
  const maxComp = Math.max(...keys);
  const comps: string[] = [];
  for (let c = 1; c <= maxComp; c++) {
    const compObj = repObj[String(c)] as Record<string, string> | undefined;
    comps.push(compObj ? serializeSubComponents(compObj, enc) : '');
  }
  return comps.join(enc.componentSep);
}

function serializeSubComponents(compObj: Record<string, string>, enc: Hl7Encoding): string {
  const keys = numericKeys(compObj);
  if (keys.length === 0) return '';
  const maxSub = Math.max(...keys);
  const subs: string[] = [];
  for (let s = 1; s <= maxSub; s++) {
    subs.push(compObj[String(s)] ?? '');
  }
  return subs.join(enc.subComponentSep);
}

function numericKeys(obj: Record<string, unknown>): number[] {
  const keys: number[] = [];
  for (const k of Object.keys(obj)) {
    const n = parseInt(k, 10);
    if (!isNaN(n) && n > 0) keys.push(n);
  }
  return keys;
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const first = obj['1'];
    if (first !== undefined) return asString(first);
  }
  return undefined;
}
