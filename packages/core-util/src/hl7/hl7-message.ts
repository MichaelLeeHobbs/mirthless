import {
  type Hl7Encoding, detectEncoding, encodingCharsString, splitSegments, escapeValue, unescapeValue, escapeStructural,
  hexEscapeCharset,
} from './hl7-encoding.js';
import { numbered, parsePath, type Hl7Path } from './hl7-path.js';
import { refuseFarPosition } from '../written-position.js';
import { type SegmentPlace, type SegmentOwner, Hl7Segment, SEGMENT_NAME, checkSegmentName } from './hl7-segment.js';
import {
  EXPLICIT_NULL, type SegmentData, asString, deleteAt, highestKey, parseSegment, readFirst, readRaw, serializeSegment, serializeSubComponents, writeAt,
} from './hl7-segment-data.js';

export interface Hl7ParseOptions {
  /** The sender writes a hex escape of 4, 8, 12… digits as Unicode code points (a channel's HL7 v2 setting, D-392). */
  readonly hexCodePoints?: boolean | undefined;
}

export class Hl7Message {
  private readonly segments: SegmentData[];
  private readonly _encoding: Hl7Encoding;
  private readonly hexCodePoints: boolean;
  private readonly known = new WeakMap<SegmentData, Hl7Segment>();
  private readonly gone = new WeakSet<SegmentData>();
  private readonly owner: SegmentOwner;
  private hasWrittenEncoding = false;

  private constructor(segments: SegmentData[], encoding: Hl7Encoding, hexCodePoints: boolean) {
    this.segments = segments;
    this._encoding = encoding;
    this.hexCodePoints = hexCodePoints;
    this.owner = {
      encoding,
      has: (segment): boolean => !this.gone.has(segment),
      decode: (raw): string => this.decode(raw),
      write: (segment, path, p, value, asText): void => { this.writeKnown(segment, path, p, value, asText); },
      take: (segment): void => { this.takeOut(this.segments.indexOf(segment)); },
    };
  }

  get encoding(): Hl7Encoding {
    return this._encoding;
  }

  /** Whether MSH-2 was set, be it to what it was read as, which need not be what was received (D-617). */
  get wroteEncoding(): boolean {
    return this.hasWrittenEncoding;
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
    return readFirst(segment, p);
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
    if (field > highestKey(segment)) return [];
    const repetitions = (segment[String(field)] ?? {}) as Record<string, Record<string, Record<string, string>>>;
    if (p.segment === 'MSH' && field <= 2) return [asString(repetitions)];
    const count = Math.max(1, highestKey(repetitions));
    return Array.from({ length: count }, (_, at) => at + 1).map((key) => {
      const component = repetitions[String(key)]?.[String(p.component ?? 1)];
      if (!component) return undefined;
      return p.subComponent === undefined ? serializeSubComponents(component, this._encoding) : component[String(p.subComponent)];
    });
  }

  /** Hex escapes (`\\X..\\`) decode in the charset MSH-18 names at the time of the call. */
  getText(path: string): string | undefined {
    const raw = this.get(path);
    return raw === undefined ? undefined : this.decode(raw);
  }

  private decode(raw: string): string {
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
    return readRaw(segment, p, this._encoding);
  }

  /** Whether everything at the path is the explicit null `""`. A null field is not null at a component after its first. */
  isNull(path: string): boolean {
    if (parsePath(path, false).field === undefined) throw new Error(`"${path}" names no field`);
    return this.getRaw(path) === EXPLICIT_NULL;
  }

  setNull(path: string): void {
    if (parsePath(path, false).field === undefined) throw new Error(`"${path}" names no field`);
    this.set(path, EXPLICIT_NULL);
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
    this.write(path, p, value, false, () => this.segmentFor(p));
  }

  /** Replace whatever the path names with free text, encoding every delimiter so it stays one value. */
  setText(path: string, value: string): void {
    const p = parsePath(path, false);
    this.write(path, p, value, true, () => this.segmentFor(p));
  }

  private segmentFor(p: Hl7Path): SegmentData {
    let segment = this.findSegment(p.segment, p.segmentIndex);
    if (!segment) {
      segment = { '0': p.segment };
      this.segments.push(segment);
    }
    return segment;
  }

  /** The segment is looked up last: a write that is refused must not have made one. */
  private write(path: string, p: Hl7Path, value: string, asText: boolean, segment: () => SegmentData): void {
    const isDelimiterField = p.segment === 'MSH' && p.field !== undefined && p.field <= 2;
    if (isDelimiterField && !asText) {
      segment()[String(p.field)] = { '1': { '1': { '1': value } } };
      if (p.field === 2) this.hasWrittenEncoding = true;
      return;
    }
    if (p.field !== undefined) refuseFarPosition(path, p.field, [p.fieldRepetition, p.component, p.subComponent]);
    writeAt(segment(), p, asText ? escapeValue(value, this._encoding) : escapeStructural(value, this._encoding), this._encoding);
  }

  private writeKnown(segment: SegmentData, path: string, p: Hl7Path, value: string, asText: boolean): void {
    this.known.get(segment)?.mustBeThere();
    this.write(path, p, value, asText, () => segment);
  }

  /** Deletes everything at the depth the path names: `PID` removes the segment, `PID.5` the whole field. */
  delete(path: string): void {
    // No auto-resolve: the indices the caller left out say how much to delete.
    const p = parsePath(path, false);

    if (p.field === undefined) {
      const idx = this.findSegmentIndex(p.segment, p.segmentIndex);
      if (idx !== -1) this.takeOut(idx);
      return;
    }

    const segment = this.findSegment(p.segment, p.segmentIndex);
    if (!segment) return;

    deleteAt(segment, p);
  }

  private takeOut(index: number): void {
    for (const segment of this.segments.splice(index, 1)) this.gone.add(segment);
  }

  /** Every segment, or those with the name, in the order of the message. The same segment is the same object each time. */
  listSegments(name?: string): Hl7Segment[] {
    if (name === undefined) return this.segments.map((segment) => this.segmentOf(segment));
    checkSegmentName(name);
    return this.segments.filter((segment) => segment['0'] === name).map((segment) => this.segmentOf(segment));
  }

  /** `what` is the name of a new segment, its whole text in this message's encoding characters, or a segment to copy. At the end without a place. */
  insertSegment(what: string | Hl7Segment, place: SegmentPlace = {}): Hl7Segment {
    const text = typeof what === 'string' ? what : this.textToCopy(what);
    if (/[\r\n]/.test(text)) throw new Error('insertSegment takes one segment, and the text has a line break');
    const name = text.split(this._encoding.fieldSep, 1)[0]!;
    if (!SEGMENT_NAME.test(name)) throw new Error('The text to insert must start with the name of a segment');
    if (name === 'MSH') throw new Error('A message has one MSH segment, its first');
    const at = this.positionOf(place);
    const segment = parseSegment(text, this._encoding);
    this.segments.splice(at, 0, segment);
    return this.segmentOf(segment);
  }

  private textToCopy(segment: Hl7Segment): string {
    const other = segment.owner.encoding;
    const same = other.fieldSep === this._encoding.fieldSep && encodingCharsString(other) === encodingCharsString(this._encoding);
    if (!same) throw new Error('The other message has other encoding characters: insert the name of the segment and set its fields');
    return segment.toString();
  }

  private positionOf({ before, after }: SegmentPlace): number {
    if (before && after) throw new Error('Give before or after, not both');
    const anchor = before ?? after;
    if (!anchor) return this.segments.length;
    anchor.mustBeThere();
    const at = this.segments.indexOf(anchor.data);
    if (at === -1) throw new Error(`The ${anchor.name} segment to insert ${before ? 'before' : 'after'} is one of another message`);
    if (before && at === 0) throw new Error('No segment can stand before MSH');
    return before ? at : at + 1;
  }

  private segmentOf(data: SegmentData): Hl7Segment {
    const known = this.known.get(data) ?? new Hl7Segment(data, this.owner);
    this.known.set(data, known);
    return known;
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
