/** A date and time as a clock on the wall shows it; `month` counts from 1. */
export interface WallTime {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly ms: number;
}

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** Making a formatter costs far more than using one. The names come from scripts, so the number kept is bounded. */
const MAX_FORMATTERS = 200;
const formatters = new Map<string, Intl.DateTimeFormat>();

function newFormatter(zone: string | undefined): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat('en-US', {
      ...(zone === undefined ? {} : { timeZone: zone }),
      calendar: 'gregory', hourCycle: 'h23', era: 'short',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
  } catch {
    throw new Error(`"${(zone ?? '').slice(0, 60)}" is not a time zone; give a name such as America/New_York, or an offset such as -05:00`);
  }
}

/** Without a zone, the server's. */
function formatterFor(zone: string | undefined): Intl.DateTimeFormat {
  const key = zone ?? '';
  const known = zone === '' ? undefined : formatters.get(key);
  if (known) return known;
  const made = newFormatter(zone);
  if (formatters.size >= MAX_FORMATTERS) formatters.clear();
  formatters.set(key, made);
  return made;
}

/** The name of the zone, the server's without one. Throws for a name there is no zone of. */
export function zoneName(zone: string | undefined): string {
  return formatterFor(zone).resolvedOptions().timeZone;
}

/** What `TZ` or else the system says, for scripts and all of Node. Null when that is no zone Node knows: it then runs in UTC. */
export function serverTimeZone(): string | null {
  // Not there on Linux and `Etc/Unknown` on Windows for a name Node does not know.
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone as string | undefined;
  return timeZone === undefined || timeZone === 'Etc/Unknown' ? null : timeZone;
}

export function wallTime(instant: number, zone: string | undefined): WallTime {
  const parts: Record<string, string> = {};
  for (const { type, value } of formatterFor(zone).formatToParts(instant)) parts[type] = value;
  if (parts['era'] !== 'AD') throw new Error('The date is before the year 1');
  const number = (name: string): number => Number(parts[name]);
  return {
    year: number('year'), month: number('month'), day: number('day'),
    hour: number('hour'), minute: number('minute'), second: number('second'),
    ms: ((instant % 1000) + 1000) % 1000,
  };
}

/** The wall time read as UTC. `Date.UTC` would take the years 0 to 99 for 1900 to 1999. */
export function utcOf({ year, month, day, hour, minute, second, ms }: WallTime): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, ms);
  return date.getTime();
}

/**
 * Whether Node runs in the zone that `TZ` names. It takes only some of the names a zone can be given
 * by here: `america/chicago` and `-06:00` leave it in UTC, and it says nothing.
 */
export function runsInZone(name: string): boolean {
  const actual = serverTimeZone();
  if (actual === null) return false;
  try {
    const now = Date.now();
    return [now, now + 182 * DAY_MS].every((at) => {
      const there = offsetMinutes(at, name);
      return offsetMinutes(at, actual) === there && new Date(at).getTimezoneOffset() + there === 0;
    });
  } catch {
    return false;
  }
}

function offsetMs(instant: number, zone: string | undefined): number {
  return utcOf(wallTime(instant, zone)) - instant;
}

export function offsetMinutes(instant: number, zone: string | undefined): number {
  return Math.trunc(offsetMs(instant, zone) / MINUTE_MS);
}

/**
 * As `new Date(y, m, d, h)` and java.time do it: a time that the clocks showed twice is the first of
 * the two, and one they skipped is as much later as the clocks went forward.
 */
export function instantOf(wall: WallTime, zone: string | undefined): number {
  const asUtc = utcOf(wall);
  const before = offsetMs(asUtc - DAY_MS, zone);
  const after = offsetMs(asUtc + DAY_MS, zone);
  const first = asUtc - before;
  if (before === after || offsetMs(first, zone) === before) return first;
  const second = asUtc - after;
  return offsetMs(second, zone) === after ? second : first;
}

export function daysInMonth(year: number, month: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month, 0);
  return date.getUTCDate();
}

/** `-300` as `-0500`, or `-05:00` with a colon. */
export function offsetText(minutes: number, separator = ''): string {
  const abs = Math.abs(minutes);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${minutes < 0 ? '-' : '+'}${two(Math.floor(abs / 60))}${separator}${two(abs % 60)}`;
}
