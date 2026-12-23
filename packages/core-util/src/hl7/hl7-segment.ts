import { type Hl7Path, numbered, parsePath } from './hl7-path.js';
import { EXPLICIT_NULL, type SegmentData, deleteAt, firstText, readFirst, readRaw, serializeSegment, valuesOf } from './hl7-segment-data.js';
import type { Hl7Encoding } from './hl7-encoding.js';

/** What a segment needs of the message it is in. */
export interface SegmentOwner {
  readonly encoding: Hl7Encoding;
  has(segment: SegmentData): boolean;
  decode(raw: string): string;
  write(segment: SegmentData, path: string, p: Hl7Path, value: string, asText: boolean): void;
  take(segment: SegmentData): void;
}

export interface SegmentPlace {
  readonly before?: Hl7Segment | undefined;
  readonly after?: Hl7Segment | undefined;
}

export const SEGMENT_NAME = /^[A-Z][A-Z0-9]{2}$/;

export function checkSegmentName(name: string): void {
  if (!SEGMENT_NAME.test(name)) throw new Error(`"${name.slice(0, 20)}" is not the name of a segment`);
}

/** One segment of a message, whichever number it has among those of its name. Paths are those of the message without that number: `OBX.5.1`. */
export class Hl7Segment {
  constructor(readonly data: SegmentData, readonly owner: SegmentOwner) {}

  get name(): string {
    return this.data['0'] as string;
  }

  get(path: string): string | undefined {
    return readFirst(this.data, this.parse(path, true));
  }

  /** The first value that is not blank among the repetitions the path does not number, as `find` of the message. */
  find(path: string): string | undefined {
    const p = this.parse(path, false);
    return p.field === undefined ? undefined : firstText(valuesOf(this.data, p, this.owner.encoding), p, numbered(path).repetition);
  }

  getText(path: string): string | undefined {
    const raw = this.get(path);
    return raw === undefined ? undefined : this.owner.decode(raw);
  }

  getRaw(path: string): string | undefined {
    return readRaw(this.data, this.parse(path, false), this.owner.encoding);
  }

  isNull(path: string): boolean {
    this.parseField(path);
    return this.getRaw(path) === EXPLICIT_NULL;
  }

  setNull(path: string): void {
    this.set(path, EXPLICIT_NULL);
  }

  set(path: string, value: string): void {
    this.owner.write(this.data, path, this.parseField(path), value, false);
  }

  setText(path: string, value: string): void {
    this.owner.write(this.data, path, this.parseField(path), value, true);
  }

  delete(path: string): void {
    const p = this.parseField(path);
    this.mustBeThere();
    deleteAt(this.data, p);
  }

  repetitionCount(path: string): number {
    const p = this.parse(path, false);
    if (p.field === undefined || p.fieldRepetition !== undefined) throw new Error(`The path ${path} does not name a whole field`);
    const raw = this.getRaw(path);
    if (raw === undefined || raw === '') return 0;
    // The value of MSH-2 is the separators themselves.
    return this.name === 'MSH' && p.field <= 2 ? 1 : raw.split(this.owner.encoding.repetitionSep).length;
  }

  remove(): void {
    this.mustBeThere();
    if (this.name === 'MSH') throw new Error('MSH cannot be removed: a message starts with it');
    this.owner.take(this.data);
  }

  toString(): string {
    return serializeSegment(this.data, this.owner.encoding);
  }

  mustBeThere(): void {
    if (!this.owner.has(this.data)) throw new Error(`The ${this.name} segment is no longer in the message`);
  }

  private parse(path: string, autoResolve: boolean): Hl7Path {
    const p = parsePath(path, autoResolve);
    if (p.segment !== this.name) throw new Error(`The path ${path} is not one of an ${this.name} segment`);
    if (path.trim().charAt(3) === '[') throw new Error(`The path ${path} numbers the segment, which is given here: write ${this.name}.5, not ${this.name}[2].5`);
    return p;
  }

  private parseField(path: string): Hl7Path {
    const p = this.parse(path, false);
    if (p.field === undefined) throw new Error(`The path ${path} names no field`);
    return p;
  }
}

/** Each segment named `start` with those after it, up to the next one or the first named in `until`. */
export function groupSegments(segments: readonly Hl7Segment[], start: string, until: readonly string[] = []): Hl7Segment[][] {
  for (const name of [start, ...until]) checkSegmentName(name);
  const groups: Hl7Segment[][] = [];
  let open: Hl7Segment[] | undefined;
  for (const segment of segments) {
    if (segment.name === start) {
      open = [segment];
      groups.push(open);
    } else if (until.includes(segment.name)) {
      open = undefined;
    } else {
      open?.push(segment);
    }
  }
  return groups;
}
