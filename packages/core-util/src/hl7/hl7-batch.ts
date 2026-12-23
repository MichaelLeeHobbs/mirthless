import { eachSegment, splitSegments } from './hl7-encoding.js';

const ENVELOPE = new Set(['FHS', 'FTS', 'BHS', 'BTS']);

function batchFieldSeparator(content: string): string {
  return /^(?:FHS|BHS|MSH)(.)/m.exec(content)?.[1] ?? '|';
}

/** `MSHX|` is a segment of the message before it, and `MSH#` a header with a separator of its own. */
function lineName(line: string, fieldSep: string): string {
  const next = line[3];
  return next !== undefined && next !== fieldSep && /[A-Za-z0-9]/.test(next) ? line.split(fieldSep, 1)[0]! : line.slice(0, 3);
}

/** The lines that `splitHl7Batch` leaves out. */
export function batchEnvelope(content: string): string[] {
  const fieldSep = batchFieldSeparator(content);
  return splitSegments(content, { fieldSep }).filter((segment) => ENVELOPE.has(lineName(segment, fieldSep)));
}

function* eachMessage(content: string): Generator<string, void, void> {
  const fieldSep = batchFieldSeparator(content);
  let current: string[] = [];
  for (const segment of eachSegment(content, { fieldSep })) {
    const name = lineName(segment, fieldSep);
    if (ENVELOPE.has(name)) continue;
    if (name === 'MSH' && segment !== name) {
      if (current.length > 0) yield current.join('\r');
      current = [segment];
      continue;
    }
    if (current.length === 0) throw new Error('HL7 batch has a segment before its first MSH');
    current.push(segment);
  }
  if (current.length > 0) yield current.join('\r');
}

/**
 * The messages of a batch, each made when it is asked for, so that a large batch is not held a
 * second time (D-659). It can be gone through more than once.
 *
 * Segments split as the parser splits them, so a line feed inside free text
 * stays in its field. A non-envelope segment before the first MSH refuses the
 * batch rather than losing it.
 */
export function hl7BatchMessages(content: string): Iterable<string> {
  return { [Symbol.iterator]: () => eachMessage(content) };
}

export function splitHl7Batch(content: string): string[] {
  return [...hl7BatchMessages(content)];
}
