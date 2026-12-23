import { WEEKDAYS, type ActiveHours } from '@galvanigraph/core-models';
import { instantOf, utcOf, wallTime } from '@galvanigraph/core-util';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** What the clocks there show at an instant, as if it were UTC. */
function clockAt(at: number, timeZone: string): number {
  return utcOf(wallTime(at, timeZone));
}

function whenClockShows(clock: number, timeZone: string): number {
  return instantOf(wallTime(clock, 'UTC'), timeZone);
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
  const firstDay = Math.floor(clockAt(from, timeZone) / DAY_MS) - 1;
  let active = 0;
  for (let day = Math.floor(clockAt(to, timeZone) / DAY_MS); day >= firstDay && active < enough; day--) {
    if (!days.includes(weekdayOf(day))) continue;
    const opens = whenClockShows(day * DAY_MS + start, timeZone);
    const closes = whenClockShows(day * DAY_MS + endOnDay, timeZone);
    active += Math.max(0, Math.min(to, closes) - Math.max(from, opens));
  }
  return active;
}

export function isActiveAt(hours: ActiveHours, at: number): boolean {
  return activeMsBetween(hours, at, at + 1) > 0;
}
