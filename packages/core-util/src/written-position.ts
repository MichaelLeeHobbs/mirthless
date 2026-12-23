/** No HL7 v2 or X12 segment has as many fields. */
const MAX_FIELD = 1_000;
/** Below a field there can be thousands: a waveform in an HL7 NA or MA field. */
const MAX_PART = 65_536;

/**
 * For a write by path: all that lies before the position it names is written out empty, so a wrong
 * number would send the partner a text of that many delimiters (#705).
 */
export function refuseFarPosition(path: string, field: number, parts: ReadonlyArray<number | undefined>): void {
  const refuse = (what: string, limit: number): never => {
    throw new Error(`Cannot write to "${path}": the highest ${what} a script can write to is ${String(limit)}`);
  };
  if (field > MAX_FIELD) refuse('field number', MAX_FIELD);
  if (parts.some((part) => part !== undefined && part > MAX_PART)) refuse('number of a part of a field', MAX_PART);
}
