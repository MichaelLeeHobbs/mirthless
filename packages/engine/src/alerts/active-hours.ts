import { WEEKDAYS, type ActiveHours } from '@galvanigraph/core-models';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const known = formatters.get(timeZone);
  if (known) return known;
  const made = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  });
  formatters.set(timeZone, made);
  return made;
}

/** What the clocks there show at an instant, as if it were UTC. */
function wallTime(at: number, timeZone: string): number {
  const part = new Map(formatterFor(timeZone).formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  const of = (type: Intl.DateTimeFormatPartTypes): number => part.get(type) ?? 0;
  return Date.UTC(of('year'), of('month') - 1, of('day'), of('hour'), of('minute'), of('second'));
}

/** Of a time that the clocks show twice, the first. One that they skip counts from before the change, so 02:30 is 03:30. */
function instantOf(wall: number, timeZone: string): number {
  const before = wall - (wallTime(wall - DAY_MS, timeZone) - (wall - DAY_MS));
  if (wallTime(before, timeZone) === wall) return before;
  const after = wall - (wallTime(wall + DAY_MS, timeZone) - (wall + DAY_MS));
  return wallTime(after, timeZone) === wall ? after : before;
}

function minutesOf(clock: string): number {
  const [hours, minutes] = clock.split(':').map(Number);
  return hours! * 60 + minutes!;
}

/** 1970-01-01, day 0, was a Thursday. */
function weekdayOf(day: number): (typeof WEEKDAYS)[number] {
  return WEEKDAYS[(((day + 3) % 7) + 7) % 7]!;
}

/** How much of the time between two instants is inside the hours. Stops counting at `enough`. */
export function activeMsBetween(hours: ActiveHours, from: number, to: number, enough = Infinity): number {
  const { days, timeZone } = hours;
  const start = minutesOf(hours.start) * MINUTE_MS;
  const end = minutesOf(hours.end) * MINUTE_MS;
  const endOnDay = end > start ? end : end + DAY_MS;
  // The hours of the day before may run into the first one.
  const firstDay = Math.floor(wallTime(from, timeZone) / DAY_MS) - 1;
  let active = 0;
  for (let day = Math.floor(wallTime(to, timeZone) / DAY_MS); day >= firstDay && active < enough; day--) {
    if (!days.includes(weekdayOf(day))) continue;
    const opens = instantOf(day * DAY_MS + start, timeZone);
    const closes = instantOf(day * DAY_MS + endOnDay, timeZone);
    active += Math.max(0, Math.min(to, closes) - Math.max(from, opens));
  }
  return active;
}

export function isActiveAt(hours: ActiveHours, at: number): boolean {
  return activeMsBetween(hours, at, at + 1) > 0;
}
