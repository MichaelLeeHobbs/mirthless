import {
  type Hl7Encoding, detectEncoding, encodingCharsString, splitSegments, escapeValue, unescapeValue, escapeStructural,
  hexEscapeCharset,
} from './hl7-encoding.js';
import { parsePath } from './hl7-path.js';
import { refuseFarPosition } from '../written-position.js';
import { type SegmentData, asString, deleteAt, parseSegment, readFirst, readRaw, serializeSegment, writeAt } from './hl7-segment-data.js';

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
    return readFirst(segment, p);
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
    return readRaw(segment, p, this._encoding);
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
    writeAt(segment, p, value, this._encoding);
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

    deleteAt(segment, p);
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
