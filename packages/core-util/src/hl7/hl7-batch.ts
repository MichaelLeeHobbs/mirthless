import { splitSegments } from './hl7-encoding.js';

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

/**
 * Segments split as the parser splits them, so a line feed inside free text
 * stays in its field. A non-envelope segment before the first MSH refuses the
 * batch rather than losing it.
 */
export function splitHl7Batch(content: string): string[] {
  const messages: string[][] = [];
  const fieldSep = batchFieldSeparator(content);
  for (const segment of splitSegments(content, { fieldSep })) {
    const name = lineName(segment, fieldSep);
    if (ENVELOPE.has(name)) continue;
    if (name === 'MSH' && segment !== name) {
      messages.push([segment]);
      continue;
    }
    const current = messages.at(-1);
    if (!current) throw new Error('HL7 batch has a segment before its first MSH');
    current.push(segment);
  }
  return messages.map((segments) => segments.join('\r'));
}
