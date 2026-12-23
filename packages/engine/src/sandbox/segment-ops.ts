// The host's half of the segment objects of an HL7 message. A script holds a segment by a number.

import { groupSegments, parsePath, type Hl7Segment } from '@galvanigraph/core-util';
import type { Hl7MessageProxy } from './bridge-functions.js';
import { readOptions } from './script-helpers.js';

export class SegmentHandles {
  private readonly segments: Hl7Segment[] = [];
  private readonly ids = new Map<Hl7Segment, number>();

  idOf(segment: Hl7Segment): number {
    const known = this.ids.get(segment);
    if (known !== undefined) return known;
    const id = this.segments.push(segment) - 1;
    this.ids.set(segment, id);
    return id;
  }

  get(id: unknown): Hl7Segment {
    const segment = typeof id === 'number' ? this.segments[id] : undefined;
    if (!segment) throw new Error('This is not a segment of an HL7 message');
    return segment;
  }

  list(segments: readonly Hl7Segment[]): string {
    return JSON.stringify(segments.map((segment) => [this.idOf(segment), segment.name]));
  }
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Bridge argument must be a string');
  return value;
}

function untilOf(json: unknown): readonly string[] {
  const until = readOptions(json, { until: 'text or a list of texts' })['until'] as string | readonly string[] | undefined;
  return until === undefined ? [] : typeof until === 'string' ? [until] : until;
}

/** The segment and field of a path such as `OBX[2].5`, with how many repetitions it has; empty when the message has no such segment. */
function repetitionsAt(handles: SegmentHandles, message: Hl7MessageProxy, path: string): string {
  const { segment: name, segmentIndex, field, fieldRepetition } = parsePath(path, false);
  if (field === undefined || fieldRepetition !== undefined) throw new Error(`The path ${path} does not name a whole field`);
  const segment = message.listSegments(name)[segmentIndex - 1];
  if (!segment) return '';
  const fieldPath = `${name}.${String(field)}`;
  return JSON.stringify([handles.idOf(segment), fieldPath, segment.repetitionCount(fieldPath)]);
}

function insert(handles: SegmentHandles, message: Hl7MessageProxy, [what, copyOf, side, anchor]: readonly unknown[]): number {
  const place = side === undefined ? {} : { [side === 'before' ? 'before' : 'after']: handles.get(anchor) };
  return handles.idOf(message.insertSegment(copyOf === undefined ? text(what) : handles.get(copyOf), place));
}

/** What a script asks a message for its segments. */
export function messageSegmentOp(handles: SegmentHandles, message: Hl7MessageProxy, op: string, args: readonly unknown[]): unknown {
  switch (op) {
    case 'hl7.segments': return handles.list(message.listSegments(args[0] === undefined ? undefined : text(args[0])));
    case 'hl7.repetitions': return repetitionsAt(handles, message, text(args[0]));
    case 'hl7.insert': return insert(handles, message, args);
    default: return undefined;
  }
}

function groups(handles: SegmentHandles, ids: unknown, start: unknown, options: unknown): string {
  const segments = (JSON.parse(text(ids)) as unknown[]).map((id) => handles.get(id));
  return JSON.stringify(groupSegments(segments, text(start), untilOf(options)).map((group) => group.map((segment) => handles.idOf(segment))));
}

export function segmentOp(handles: SegmentHandles, op: string, args: readonly unknown[]): unknown {
  if (op === 'seg.groups') return groups(handles, args[0], args[1], args[2]);
  const segment = handles.get(args[0]);
  switch (op) {
    case 'seg.get': return segment.get(text(args[1]));
    case 'seg.find': return segment.find(text(args[1]));
    case 'seg.getRaw': return segment.getRaw(text(args[1]));
    case 'seg.getText': return segment.getText(text(args[1]));
    case 'seg.isNull': return segment.isNull(text(args[1]));
    case 'seg.setNull': segment.setNull(text(args[1])); return undefined;
    case 'seg.set': segment.set(text(args[1]), text(args[2])); return undefined;
    case 'seg.setText': segment.setText(text(args[1]), text(args[2])); return undefined;
    case 'seg.delete': segment.delete(text(args[1])); return undefined;
    case 'seg.repetitions': return segment.repetitionCount(text(args[1]));
    case 'seg.remove': segment.remove(); return undefined;
    case 'seg.toString': return segment.toString();
    default: return undefined;
  }
}
