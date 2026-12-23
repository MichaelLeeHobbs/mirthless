// The patterns are those of Java's SimpleDateFormat, which Mirth scripts use, as far as they mean what
// they look like. A letter that is mostly a mistake there (YYYY, DD, hh without a) is refused.

import { type WallTime, daysInMonth, instantOf, offsetMinutes, offsetText, utcOf, wallTime } from './time-zone.js';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'] as const;
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
const MAX_PATTERN_CHARS = 200;

type Part = { readonly text: string } | { readonly field: string };

/** What a text gives of a date. `pm` and `hour12` become the hour once both are read. */
interface Reading {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  ms: number;
  hour12: number | undefined;
  pm: boolean;
  offset: number | undefined;
}

interface NumberField {
  readonly min: number;
  readonly max: number;
  /** `now` is the instant that a year of two digits is near. */
  readonly store: (reading: Reading, value: number, now: number) => void;
  readonly write: (wall: WallTime) => number;
}

const MONTH: NumberField = { min: 1, max: 12, store: (r, v) => { r.month = v; }, write: (w) => w.month };
const DAY: NumberField = { min: 1, max: 31, store: (r, v) => { r.day = v; }, write: (w) => w.day };
const HOUR: NumberField = { min: 0, max: 23, store: (r, v) => { r.hour = v; }, write: (w) => w.hour };
const HOUR_12: NumberField = { min: 1, max: 12, store: (r, v) => { r.hour12 = v; }, write: (w) => (w.hour % 12 === 0 ? 12 : w.hour % 12) };
const MINUTE: NumberField = { min: 0, max: 59, store: (r, v) => { r.minute = v; }, write: (w) => w.minute };
const SECOND: NumberField = { min: 0, max: 59, store: (r, v) => { r.second = v; }, write: (w) => w.second };

const NUMBERS: Readonly<Record<string, NumberField>> = {
  yyyy: { min: 1, max: 9999, store: (r, v) => { r.year = v; }, write: (w) => w.year },
  yy: { min: 0, max: 99, store: (r, v, now) => { r.year = centuryOf(v, now); }, write: (w) => w.year % 100 },
  MM: MONTH, M: MONTH, dd: DAY, d: DAY, HH: HOUR, H: HOUR, hh: HOUR_12, h: HOUR_12, mm: MINUTE, m: MINUTE, ss: SECOND, s: SECOND,
  SSS: { min: 0, max: 999, store: (r, v) => { r.ms = v; }, write: (w) => w.ms },
};
const OTHERS = new Set(['MMMM', 'MMM', 'EEEE', 'EEE', 'E', 'a', 'Z', 'X', 'XX', 'XXX']);

const HINTS: Readonly<Record<string, string>> = {
  Y: 'Y is the year of the week; write yyyy',
  D: 'D is the day of the year; write dd',
  S: 'write SSS for milliseconds',
  y: 'write yyyy or yy',
  z: 'write Z for -0500 or XXX for -05:00',
  k: 'write HH',
  K: 'write hh with a',
};

/** As Java reads two digits: the year from 80 years ago to 20 years ahead. */
function centuryOf(twoDigits: number, now: number): number {
  const thisYear = new Date(now).getUTCFullYear();
  const year = Math.floor(thisYear / 100) * 100 + twoDigits;
  if (year > thisYear + 20) return year - 100;
  return year < thisYear - 79 ? year + 100 : year;
}

function readField(letters: string): Part {
  if (Object.hasOwn(NUMBERS, letters) || OTHERS.has(letters)) return { field: letters };
  const hint = HINTS[letters.charAt(0)];
  throw new Error(`The pattern has ${letters.slice(0, 20)}, which is not one of its letters${hint === undefined ? '; put text between single quotes' : `: ${hint}`}`);
}

function readPattern(pattern: string): readonly Part[] {
  if (pattern === '' || pattern.length > MAX_PATTERN_CHARS) throw new Error(`A date pattern has 1 to ${String(MAX_PATTERN_CHARS)} characters, such as yyyyMMddHHmmss`);
  const pieces = pattern.match(/''|'(?:[^']|'')*'|([A-Za-z])\1*|[^A-Za-z']+|'/g) ?? [];
  const parts = pieces.map((piece): Part => {
    if (piece === "'") throw new Error('The pattern has a single quote that nothing closes');
    if (piece === "''") return { text: "'" };
    if (piece.startsWith("'")) return { text: piece.slice(1, -1).replaceAll("''", "'") };
    return /^[A-Za-z]/.test(piece) ? readField(piece) : { text: piece };
  });
  const has = (letter: string): boolean => parts.some((part) => 'field' in part && part.field.startsWith(letter));
  if (has('h') && !has('a')) throw new Error('hh is the hour of a 12-hour clock and says nothing without a (AM or PM): write HH, or add a');
  return parts;
}

function isNumber(part: Part | undefined): boolean {
  return part !== undefined && 'field' in part && Object.hasOwn(NUMBERS, part.field);
}

/** Reads a text from its start. What it throws holds none of the text, which may be a birth date, nor of the pattern's own text: a script may have swapped the two. */
class Reader {
  at = 0;
  readonly reading: Reading = { year: 1970, month: 1, day: 1, hour: 0, minute: 0, second: 0, ms: 0, hour12: undefined, pm: false, offset: undefined };

  constructor(private readonly text: string, private readonly now: number) {}

  literal(expected: string): void {
    if (!this.text.startsWith(expected, this.at)) throw new Error(`The text does not have the fixed text of the pattern at character ${String(this.at + 1)}`);
    this.at += expected.length;
  }

  /** `exact` where another number follows or goes before, so that nothing else says where this one ends. */
  number(field: string, exact: boolean): void {
    const { min, max, store } = NUMBERS[field]!;
    const flexible = !exact && field.length < 3 && field !== 'yy';
    const digits = (flexible ? /^\d{1,2}/ : /^\d+/).exec(this.text.slice(this.at, this.at + (flexible ? 2 : field.length)))?.[0] ?? '';
    if (digits.length < (flexible ? 1 : field.length)) throw this.missing(field);
    const value = Number(digits);
    if (value < min || value > max) throw new Error(`The text has a number for ${field}, at character ${String(this.at + 1)}, that is not from ${String(min)} to ${String(max)}`);
    store(this.reading, value, this.now);
    this.at += digits.length;
  }

  other(field: string): void {
    const rest = this.text.slice(this.at, this.at + 12);
    if (field.startsWith('M')) {
      const month = MONTHS.findIndex((name) => rest.toLowerCase().startsWith((field === 'MMMM' ? name : name.slice(0, 3)).toLowerCase()));
      if (month === -1) throw this.missing(field);
      this.reading.month = month + 1;
      this.at += field === 'MMMM' ? MONTHS[month]!.length : 3;
      return;
    }
    if (field === 'a') {
      const half = /^[AP]M/i.exec(rest)?.[0];
      if (half === undefined) throw this.missing(field);
      this.reading.pm = half.toUpperCase() === 'PM';
      this.at += 2;
      return;
    }
    this.offset(field, rest);
  }

  private offset(field: string, rest: string): void {
    const found = (field === 'XXX' ? /^(?:Z|([+-])(\d{2}):(\d{2}))/ : /^(?:Z|([+-])(\d{2})(\d{2}))/).exec(rest);
    if (found === null || (field === 'Z' && found[0] === 'Z')) throw this.missing(field);
    this.reading.offset = found[0] === 'Z' ? 0 : offsetFrom(found[1]!, found[2]!, found[3]!);
    this.at += found[0].length;
  }

  private missing(what: string): Error {
    return new Error(this.at >= this.text.length ? `The text ends where the pattern has ${what}` : `The text does not have ${what} at character ${String(this.at + 1)}`);
  }
}

/** The minutes of an offset such as `-0500`. Throws for one no zone has. */
export function offsetFrom(sign: string, hours: string, minutes: string): number {
  const total = Number(hours) * 60 + Number(minutes);
  if (Number(minutes) > 59 || total > 14 * 60) throw new Error('The text has a UTC offset that no time zone has');
  return sign === '-' ? -total : total;
}

export function checkDay(year: number, month: number, day: number): void {
  if (day > daysInMonth(year, month)) throw new Error('The text has a day that its month does not have');
}

function refuseUnreadable(parts: readonly Part[]): void {
  const fields = parts.flatMap((part) => ('field' in part ? [part.field] : []));
  if (fields.some((field) => field.startsWith('E'))) throw new Error('A pattern to read with cannot have E, the name of the day');
  if (fields.includes('X')) throw new Error('A pattern to read with cannot have X; write XX for -0500 or XXX for -05:00');
  if (fields.includes('a') && !fields.some((field) => field.startsWith('h'))) throw new Error('A pattern to read with has a (AM or PM) only beside hh');
}

export interface ReadOptions {
  /** For a text without an offset of its own. The server's when not given. */
  readonly zone?: string | undefined;
  /** Leave out what comes after the part the pattern reads, as Mirth's DateUtil does. */
  readonly ignoreRest?: boolean | undefined;
  /** The instant that a year of two digits is near. The clock's when not given. */
  readonly now?: number | undefined;
}

/** The instant in milliseconds. What the pattern does not name is that of 1970-01-01 00:00. */
export function parseDate(text: string, pattern: string, options: ReadOptions = {}): number {
  const parts = readPattern(pattern);
  refuseUnreadable(parts);
  if (text === '') throw new Error('The text to read a date from is empty');
  const reader = new Reader(text, options.now ?? Date.now());
  parts.forEach((part, i) => {
    if ('text' in part) reader.literal(part.text);
    else if (isNumber(part)) reader.number(part.field, isNumber(parts[i - 1]) || isNumber(parts[i + 1]));
    else reader.other(part.field);
  });
  if (reader.at < text.length && options.ignoreRest !== true) {
    throw new Error(`The text goes on after what the pattern reads, from character ${String(reader.at + 1)}; { ignoreRest: true } leaves that out`);
  }
  const { hour12, pm, offset, ...read } = reader.reading;
  const wall = hour12 === undefined ? read : { ...read, hour: (hour12 % 12) + (pm ? 12 : 0) };
  checkDay(wall.year, wall.month, wall.day);
  return offset === undefined ? instantOf(wall, options.zone) : utcOf(wall) - offset * 60_000;
}

function writeOther(field: string, wall: WallTime, offset: number): string {
  switch (field) {
    case 'MMMM': return MONTHS[wall.month - 1]!;
    case 'MMM': return MONTHS[wall.month - 1]!.slice(0, 3);
    case 'EEEE': return dayName(wall);
    case 'EEE':
    case 'E': return dayName(wall).slice(0, 3);
    case 'a': return wall.hour < 12 ? 'AM' : 'PM';
    case 'Z': return offsetText(offset);
    default: return writeIsoOffset(field, offset);
  }
}

function dayName(wall: WallTime): string {
  return DAYS[new Date(utcOf(wall)).getUTCDay()]!;
}

function writeIsoOffset(field: string, offset: number): string {
  if (offset === 0) return 'Z';
  if (field === 'XXX') return offsetText(offset, ':');
  if (field === 'XX') return offsetText(offset);
  if (offset % 60 !== 0) throw new Error('The zone has an offset with minutes, which X cannot say; write XX or XXX');
  return offsetText(offset).slice(0, 3);
}

/** In the server's zone when none is given. */
export function formatDate(instant: number, pattern: string, zone?: string): string {
  const parts = readPattern(pattern);
  const wall = wallTime(instant, zone);
  const offset = offsetMinutes(instant, zone);
  return parts.map((part) => {
    if ('text' in part) return part.text;
    const number = NUMBERS[part.field];
    return number ? String(number.write(wall)).padStart(part.field.length, '0') : writeOther(part.field, wall, offset);
  }).join('');
}
