import { HL7_PRECISIONS, parseHl7Time } from './hl7-time.js';
import { type WallTime, daysInMonth, instantOf, utcOf, wallTime } from './time-zone.js';

export const DATE_UNITS = ['years', 'months', 'weeks', 'days', 'hours', 'minutes', 'seconds'] as const;
export type DateAmounts = Partial<Readonly<Record<typeof DATE_UNITS[number], number>>>;

const DAY_MS = 86_400_000;

const MAX_INSTANT = 8.64e15;

/** Two days inside the limit, for the zone's offset there is looked up a day to each side. */
function checkReach(instant: number): number {
  if (!(Math.abs(instant) <= MAX_INSTANT - 2 * DAY_MS)) throw new Error('The result is not a date JavaScript has');
  return instant;
}

function addMonths(wall: WallTime, months: number): WallTime {
  const total = wall.year * 12 + wall.month - 1 + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12 + 1;
  return { ...wall, year, month, day: Math.min(wall.day, daysInMonth(year, month)) };
}

function addDays(wall: WallTime, days: number): WallTime {
  return days === 0 ? wall : wallTime(checkReach(utcOf(wall) + days * DAY_MS), 'UTC');
}

function addCalendar(instant: number, months: number, days: number, zone: string | undefined): number {
  const wall = addDays(addMonths(wallTime(instant, zone), months), days);
  checkReach(utcOf(wall));
  return instantOf(wall, zone);
}

/**
 * Years, months, weeks and days keep the time of day in the zone, also when the clocks change in
 * between; hours, minutes and seconds are time that passes. The last day of a month stays in the month.
 */
export function addToDate(instant: number, amounts: DateAmounts, zone?: string): number {
  const months = (amounts.years ?? 0) * 12 + (amounts.months ?? 0);
  const days = (amounts.weeks ?? 0) * 7 + (amounts.days ?? 0);
  const seconds = (amounts.hours ?? 0) * 3600 + (amounts.minutes ?? 0) * 60 + (amounts.seconds ?? 0);
  const moved = months === 0 && days === 0 ? instant : addCalendar(instant, months, days, zone);
  return checkReach(moved + seconds * 1000);
}

export interface Age {
  readonly years: number;
  readonly months: number;
  readonly days: number;
}

/** The age at an instant of someone born on the date of an HL7 timestamp. One born on 29 February has a birthday on 1 March in other years. */
export function ageAt(birth: string, at: number, zone?: string): Age {
  const { instant, precision, zone: birthZone } = parseHl7Time(birth, zone);
  if (HL7_PRECISIONS.indexOf(precision) < HL7_PRECISIONS.indexOf('day')) throw new Error('The birth date has no day');
  const born: WallTime = { ...wallTime(instant, birthZone), hour: 0, minute: 0, second: 0, ms: 0 };
  const today: WallTime = { ...wallTime(at, zone), hour: 0, minute: 0, second: 0, ms: 0 };
  if (utcOf(today) < utcOf(born)) throw new Error('The birth date is later than the date of the age');
  const months = (today.year - born.year) * 12 + today.month - born.month - (today.day < born.day ? 1 : 0);
  const days = Math.round((utcOf(today) - utcOf(addMonths(born, months))) / DAY_MS);
  return { years: Math.floor(months / 12), months: months % 12, days };
}
