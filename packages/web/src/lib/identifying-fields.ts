import { outlineHl7 } from '@galvanigraph/core-util';
import { namedRows, readingOf, readText } from './hl7-view.js';

export interface IdentifyingField {
  /** Such as `PID.5`. */
  readonly path: string;
  /** Empty where no name is known. */
  readonly name: string;
  readonly value: string;
}

/** The fields that name a person or lead to one: names, addresses, phones, birth dates and numbers of a patient, a relative, a guarantor and an insured. */
const IDENTIFYING: Readonly<Record<string, ReadonlySet<number>>> = {
  PID: new Set([2, 3, 4, 5, 6, 7, 9, 11, 13, 14, 18, 19, 20, 21, 23, 29, 40]),
  NK1: new Set([2, 4, 5, 6, 12, 16, 26, 30, 31, 32, 33, 37, 38, 40, 41]),
  GT1: new Set([2, 3, 4, 5, 6, 7, 8, 12, 19]),
  IN1: new Set([10, 16, 18, 19, 36, 49, 52]),
  IN2: new Set([1, 2, 6, 8, 61, 63]),
  MRG: new Set([1, 2, 3, 4, 5, 6, 7]),
};

/** Whether `identifyingFields` can look through all of a text: every message in it is HL7 v2 that can be read. */
export function isReadable(text: string): boolean {
  const { messages } = outlineHl7(text);
  return messages.length > 0 && messages.every((message) => message.problem === null);
}

/** Those of an HL7 v2 message or batch that have a value, to be looked at before the text is kept. Nothing for any other text. */
export function identifyingFields(text: string): readonly IdentifyingField[] {
  return outlineHl7(text).messages.flatMap((message) => {
    const reading = readingOf(message, false);
    if (reading === null) return [];
    return message.segments.flatMap((segment) => {
      const wanted = IDENTIFYING[segment.name];
      if (wanted === undefined || segment.path === null) return [];
      return namedRows(segment, reading.encoding)
        .filter((row) => row.level === 'field' && wanted.has(row.field) && row.value !== '' && row.value !== '""')
        .map((row) => ({ path: row.path ?? segment.name, name: row.name, value: readText(row.value, reading) }));
    });
  });
}
