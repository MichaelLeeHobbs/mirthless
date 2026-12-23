import { checkDay, offsetFrom } from './date-pattern.js';
import { type WallTime, instantOf, offsetMinutes, offsetText, utcOf, wallTime, zoneName } from './time-zone.js';

/** From the least to the most a timestamp can say. */
export const HL7_PRECISIONS = ['year', 'month', 'day', 'hour', 'minute', 'second', 'tenth', 'hundredth', 'millisecond'] as const;
export type Hl7Precision = typeof HL7_PRECISIONS[number];

export interface Hl7Time {
  readonly instant: number;
  readonly precision: Hl7Precision;
  /** Whether the timestamp said its offset itself. */
  readonly hasOffset: boolean;
  /** The zone it was read in: its own offset (`-05:00`), or the name of the one given. */
  readonly zone: string;
}

const TIMESTAMP = /^(\d{4})(?:(\d{2})(?:(\d{2})(?:(\d{2})(?:(\d{2})(?:(\d{2})(?:\.(\d{1,4}))?)?)?)?)?)?(?:([+-])(\d{2})(\d{2}))?$/;

function inRange(name: string, value: number, min: number, max: number): number {
  if (value < min || value > max) throw new Error(`The ${name} of the timestamp is not from ${String(min)} to ${String(max)}`);
  return value;
}

function precisionOf(parts: ReadonlyArray<string | undefined>, fraction: string | undefined): Hl7Precision {
  if (fraction !== undefined) return HL7_PRECISIONS[Math.min(fraction.length, 3) + 5]!;
  return HL7_PRECISIONS[parts.filter((part) => part !== undefined).length - 1]!;
}

/** An HL7 TS or DTM. What it leaves out is the first of its kind: `1980` is 1980-01-01 00:00. Its errors hold none of the text, which may be a birth date. */
export function parseHl7Time(text: string, zone?: string): Hl7Time {
  if (text === '') throw new Error('The timestamp is empty');
  const found = TIMESTAMP.exec(text);
  if (found === null) throw new Error('The text is not an HL7 timestamp (YYYYMMDDHHMMSS.SSSS+ZZZZ, cut off anywhere from the year on)');
  const [, year, month, day, hour, minute, second, fraction, sign, offsetHours, offsetMins] = found;
  const wall: WallTime = {
    year: inRange('year', Number(year), 1, 9999), month: inRange('month', Number(month ?? 1), 1, 12), day: inRange('day', Number(day ?? 1), 1, 31),
    hour: inRange('hour', Number(hour ?? 0), 0, 23), minute: inRange('minute', Number(minute ?? 0), 0, 59), second: inRange('second', Number(second ?? 0), 0, 59),
    ms: Number((fraction ?? '').padEnd(3, '0').slice(0, 3)),
  };
  checkDay(wall.year, wall.month, wall.day);
  const precision = precisionOf([year, month, day, hour, minute, second], fraction);
  if (sign === undefined) return { instant: instantOf(wall, zone), precision, hasOffset: false, zone: zoneName(zone) };
  const offset = offsetFrom(sign, offsetHours!, offsetMins!);
  return { instant: utcOf(wall) - offset * 60_000, precision, hasOffset: true, zone: offsetText(offset, ':') };
}

export interface Hl7FormatOptions {
  readonly zone?: string | undefined;
  readonly precision?: Hl7Precision | undefined;
  readonly offset?: boolean | undefined;
}

function digits(wall: WallTime, precision: Hl7Precision): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  const parts = [String(wall.year).padStart(4, '0'), two(wall.month), two(wall.day), two(wall.hour), two(wall.minute), two(wall.second)];
  const level = HL7_PRECISIONS.indexOf(precision);
  const fraction = level > 5 ? `.${String(wall.ms).padStart(3, '0').slice(0, level - 5)}` : '';
  return parts.slice(0, level + 1).join('') + fraction;
}

function isDateOnly(precision: Hl7Precision): boolean {
  return HL7_PRECISIONS.indexOf(precision) < HL7_PRECISIONS.indexOf('hour');
}

/** A moment, to the second and with its offset unless the options say otherwise. */
export function formatHl7Instant(instant: number, options: Hl7FormatOptions = {}): string {
  const precision = options.precision ?? 'second';
  const withOffset = options.offset ?? !isDateOnly(precision);
  return digits(wallTime(instant, options.zone), precision) + (withOffset ? offsetText(offsetMinutes(instant, options.zone)) : '');
}

/**
 * A timestamp that was read, with the precision and the offset it had unless the options say
 * otherwise. One without a time of day keeps its date whatever zone it is written for: a birth date
 * is the same day everywhere.
 */
export function formatHl7Time(time: Hl7Time, options: Hl7FormatOptions = {}): string {
  const zone = isDateOnly(time.precision) ? time.zone : options.zone ?? time.zone;
  if (options.zone !== undefined) zoneName(options.zone);
  // A whole hour can be a half one in another zone.
  const halfHour = time.precision === 'hour' && options.precision === undefined && wallTime(time.instant, zone).minute !== 0;
  return formatHl7Instant(time.instant, { zone, precision: options.precision ?? (halfHour ? 'minute' : time.precision), offset: options.offset ?? time.hasOffset });
}
