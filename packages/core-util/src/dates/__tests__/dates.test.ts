import { describe, it, expect } from 'vitest';
import { addToDate, ageAt, formatDate, formatHl7Instant, formatHl7Time, parseDate, parseHl7Time } from '../index.js';

const NEW_YORK = 'America/New_York';
const utc = (iso: string): number => Date.parse(iso);
const iso = (instant: number): string => new Date(instant).toISOString();

describe('parseDate', () => {
  it.each([
    ['20260105143059', 'yyyyMMddHHmmss', '2026-01-05T14:30:59.000Z'],
    ['20260105', 'yyyyMMdd', '2026-01-05T00:00:00.000Z'],
    ['01/05/2026 2:07 PM', 'MM/dd/yyyy h:mm a', '2026-01-05T14:07:00.000Z'],
    ['1/5/2026 12:07 am', 'MM/dd/yyyy hh:mm a', '2026-01-05T00:07:00.000Z'],
    ['12:07 PM', 'hh:mm a', '1970-01-01T12:07:00.000Z'],
    ['2026-01-05T14:30:59.250', "yyyy-MM-dd'T'HH:mm:ss.SSS", '2026-01-05T14:30:59.250Z'],
    ['5 Jan 2026', 'd MMM yyyy', '2026-01-05T00:00:00.000Z'],
    ['september 05, 2026', 'MMMM dd, yyyy', '2026-09-05T00:00:00.000Z'],
    ["5 o'clock", "H 'o''clock'", '1970-01-01T05:00:00.000Z'],
    ['20240229', 'yyyyMMdd', '2024-02-29T00:00:00.000Z'],
  ])('reads %s by %s', (text, pattern, expected) => {
    expect(iso(parseDate(text, pattern, { zone: 'UTC' }))).toBe(expected);
  });

  it.each([
    ['20260105143000-0500', 'yyyyMMddHHmmssZ'],
    ['2026-01-05T14:30:00-05:00', "yyyy-MM-dd'T'HH:mm:ssXXX"],
    ['20260105193000Z', 'yyyyMMddHHmmssXX'],
  ])('takes the offset of the text %s, not the zone', (text, pattern) => {
    expect(iso(parseDate(text, pattern, { zone: 'Asia/Tokyo' }))).toBe('2026-01-05T19:30:00.000Z');
  });

  it('reads two digits of a year as the nearest of the last 80 and the next 20 years', () => {
    const now = new Date().getUTCFullYear();
    const yearOf = (year: number): number => new Date(parseDate(String(year % 100).padStart(2, '0'), 'yy', { zone: 'UTC' })).getUTCFullYear();
    expect([now, now + 20, now + 21 - 100, now - 79].map(yearOf)).toEqual([now, now + 20, now + 21 - 100, now - 79]);
  });

  it.each([
    ['', 'yyyyMMdd', 'The text to read a date from is empty'],
    ['2026010', 'yyyyMMdd', 'The text does not have dd at character 7'],
    ['202601', 'yyyyMMdd', 'The text ends where the pattern has dd'],
    ['20261301', 'yyyyMMdd', 'a number for MM, at character 5, that is not from 1 to 12'],
    ['20260230', 'yyyyMMdd', 'a day that its month does not have'],
    ['20250229', 'yyyyMMdd', 'a day that its month does not have'],
    ['202601052460', 'yyyyMMddHHmm', 'a number for HH, at character 9'],
    ['2026-01-05', 'yyyy/MM/dd', 'does not have the fixed text of the pattern at character 5'],
    ['yyyyMMdd', '19800203', /^The text does not have the fixed text of the pattern at character 1$/],
    ['5 Foo 2026', 'd MMM yyyy', 'does not have MMM at character 3'],
    ['02:30 XM', 'hh:mm a', 'does not have a at character 7'],
    ['20260105+9900', 'yyyyMMddZ', 'a UTC offset that no time zone has'],
    ['20260105Z', 'yyyyMMddZ', 'does not have Z at character 9'],
  ])('refuses %j by %s without repeating it', (text, pattern, message) => {
    expect(() => parseDate(text, pattern)).toThrow(message);
  });

  it('refuses text after what the pattern reads, unless told to leave it out', () => {
    expect(() => parseDate('20260105143000', 'yyyyMMdd', { zone: 'UTC' })).toThrow('The text goes on after what the pattern reads, from character 9');
    expect(iso(parseDate('20260105143000', 'yyyyMMdd', { zone: 'UTC', ignoreRest: true }))).toBe('2026-01-05T00:00:00.000Z');
  });

  it.each([
    ['yyyyMMddhhmmss', 'write HH, or add a'],
    ['HH:mm a', 'has a (AM or PM) only beside hh'],
    ['EEE dd', 'cannot have E'],
    ['HHX', 'cannot have X'],
    ['YYYYMMdd', 'write yyyy'],
    ['yyyyMMDD', 'write dd'],
    ['HHmmss.S', 'write SSS'],
    ['yyyyTHH', 'put text between single quotes'],
    ["yyyy'T", 'a single quote that nothing closes'],
    ['', 'A date pattern has 1 to 200 characters'],
    ['y'.repeat(201), 'A date pattern has 1 to 200 characters'],
  ])('refuses the pattern %s', (pattern, message) => {
    expect(() => parseDate('20260105', pattern)).toThrow(message);
  });
});

describe('formatDate', () => {
  const instant = utc('2026-01-05T19:07:09.040Z');

  it.each([
    ['yyyyMMddHHmmss', '20260105140709'],
    ['yy-M-d H:m:s.SSS', '26-1-5 14:7:9.040'],
    ['EEE, dd MMM yyyy hh:mm a', 'Mon, 05 Jan 2026 02:07 PM'],
    ["EEEE d MMMM 'at' h a", 'Monday 5 January at 2 PM'],
    ["yyyy-MM-dd'T'HH:mm:ssXXX", '2026-01-05T14:07:09-05:00'],
    ['HHZ', '14-0500'],
    ['HHXX', '14-0500'],
    ['HHX', '14-05'],
  ])('writes %s', (pattern, expected) => {
    expect(formatDate(instant, pattern, NEW_YORK)).toBe(expected);
  });

  it('writes midnight and noon of the 12-hour clock as 12', () => {
    expect(formatDate(utc('2026-01-05T00:30:00Z'), 'hh:mm a', 'UTC')).toBe('12:30 AM');
    expect(formatDate(utc('2026-01-05T12:30:00Z'), 'hh:mm a', 'UTC')).toBe('12:30 PM');
  });

  it('writes UTC as Z where the pattern is ISO', () => {
    expect(formatDate(instant, 'HHXXX', 'UTC')).toBe('19Z');
    expect(formatDate(instant, 'HHZ', 'UTC')).toBe('19+0000');
  });

  it('refuses X for an offset with minutes', () => {
    expect(() => formatDate(instant, 'HHX', 'Asia/Kolkata')).toThrow('write XX or XXX');
    expect(formatDate(instant, 'HHmmXXX', 'Asia/Kolkata')).toBe('0037+05:30');
  });

  it('uses the zone of the server without one, as Date does', () => {
    const local = new Date(instant);
    expect(formatDate(instant, 'd H')).toBe(`${String(local.getDate())} ${String(local.getHours())}`);
  });

  it.each(['New York', '', 'EST5EDT4'])('refuses the zone %j', (zone) => {
    expect(() => formatDate(instant, 'HH', zone)).toThrow('is not a time zone');
  });

  it('goes on after more zones than it keeps', () => {
    for (let i = 0; i < 450; i += 1) {
      const minutes = String(i % 60).padStart(2, '0');
      const hours = String(Math.floor(i / 60)).padStart(2, '0');
      expect(formatDate(utc('2026-01-05T00:00:00Z'), 'HH:mm', `+${hours}:${minutes}`)).toBe(`${hours}:${minutes}`);
    }
  });
});

describe('daylight-saving changes', () => {
  // New York: 2026-03-08 02:00 EST to 03:00 EDT, 2026-11-01 02:00 EDT to 01:00 EST.
  const read = (text: string, zone = NEW_YORK): string => iso(parseDate(text, 'yyyyMMddHHmm', { zone }));

  it.each([
    ['202603080159', '2026-03-08T06:59:00.000Z'],
    ['202603080300', '2026-03-08T07:00:00.000Z'],
    ['202611010059', '2026-11-01T04:59:00.000Z'],
    ['202611010200', '2026-11-01T07:00:00.000Z'],
  ])('reads %s beside a change', (text, expected) => {
    expect(read(text)).toBe(expected);
  });

  it('reads a time the clocks skipped as much later as they went forward', () => {
    expect(read('202603080230')).toBe('2026-03-08T07:30:00.000Z');
  });

  it('reads a time the clocks showed twice as the first of the two', () => {
    expect(read('202611010130')).toBe('2026-11-01T05:30:00.000Z');
  });

  it('knows a change of half an hour, and one south of the equator', () => {
    // Lord Howe: 2026-04-05 02:00 +11:00 to 01:30 +10:30.
    expect(read('202604050145', 'Australia/Lord_Howe')).toBe('2026-04-04T14:45:00.000Z');
    expect(read('202604050200', 'Australia/Lord_Howe')).toBe('2026-04-04T15:30:00.000Z');
  });

  it('gives back every half hour of a year that no change makes ambiguous', () => {
    let wrong = 0;
    for (let at = utc('2026-01-01T00:00:00Z'); at < utc('2027-01-01T00:00:00Z'); at += 1_800_000) {
      if (parseDate(formatDate(at, 'yyyyMMddHHmm', NEW_YORK), 'yyyyMMddHHmm', { zone: NEW_YORK }) !== at) wrong += 1;
    }
    // The second pass of 01:00 and 01:30 on 1 November.
    expect(wrong).toBe(2);
  });
});

describe('parseHl7Time', () => {
  it.each([
    ['1980', '1980-01-01T00:00:00.000Z', 'year'],
    ['198002', '1980-02-01T00:00:00.000Z', 'month'],
    ['19800203', '1980-02-03T00:00:00.000Z', 'day'],
    ['1980020314', '1980-02-03T14:00:00.000Z', 'hour'],
    ['198002031405', '1980-02-03T14:05:00.000Z', 'minute'],
    ['19800203140506', '1980-02-03T14:05:06.000Z', 'second'],
    ['19800203140506.7', '1980-02-03T14:05:06.700Z', 'tenth'],
    ['19800203140506.78', '1980-02-03T14:05:06.780Z', 'hundredth'],
    ['19800203140506.789', '1980-02-03T14:05:06.789Z', 'millisecond'],
    ['19800203140506.7899', '1980-02-03T14:05:06.789Z', 'millisecond'],
  ])('reads %s and keeps its precision', (text, expected, precision) => {
    const time = parseHl7Time(text, 'UTC');
    expect([iso(time.instant), time.precision, time.hasOffset, time.zone]).toEqual([expected, precision, false, 'UTC']);
  });

  it('takes an offset the timestamp says over the zone', () => {
    expect(parseHl7Time('20260105143000-0500', 'UTC')).toEqual({ instant: utc('2026-01-05T19:30:00Z'), precision: 'second', hasOffset: true, zone: '-05:00' });
    expect(parseHl7Time('202601051430+0530').zone).toBe('+05:30');
  });

  it.each([
    ['', 'The timestamp is empty'],
    ['198', 'The text is not an HL7 timestamp'],
    ['19800', 'The text is not an HL7 timestamp'],
    ['1980-02-03', 'The text is not an HL7 timestamp'],
    ['198002031405.5', 'The text is not an HL7 timestamp'],
    ['19801301', 'The month of the timestamp is not from 1 to 12'],
    ['19800230', 'a day that its month does not have'],
    ['1980020324', 'The hour of the timestamp is not from 0 to 23'],
    ['198002032360', 'The minute of the timestamp is not from 0 to 59'],
    ['20260105143000-0560', 'a UTC offset that no time zone has'],
    ['00000000', 'The year of the timestamp is not from 1 to 9999'],
  ])('refuses %j', (text, message) => {
    expect(() => parseHl7Time(text)).toThrow(message);
  });

  it.each(['19801301', '1980-02-03', '19800230'])('does not repeat %s, which may be a birth date', (text) => {
    let message = '';
    try { parseHl7Time(text); } catch (e) { message = (e as Error).message; }
    expect(message).not.toBe('');
    expect(message).not.toContain(text);
  });
});

describe('formatHl7Time and formatHl7Instant', () => {
  it.each(['1980', '198002', '19800203', '1980020314', '198002031405', '19800203140506', '19800203140506.7', '19800203140506.78', '19800203140506.789', '20260105143000-0500', '20260105+0530'])('writes %s as it was read', (text) => {
    expect(formatHl7Time(parseHl7Time(text, NEW_YORK))).toBe(text);
  });

  it('writes a timestamp for another zone', () => {
    const time = parseHl7Time('202607051430', 'America/Chicago');
    expect(formatHl7Time(time, { zone: 'UTC' })).toBe('202607051930');
    expect(formatHl7Time(time, { zone: NEW_YORK, offset: true, precision: 'second' })).toBe('20260705153000-0400');
  });

  it('keeps the day of a birth date in every zone', () => {
    const birth = parseHl7Time('19800203', 'America/Chicago');
    expect(formatHl7Time(birth, { zone: 'America/Los_Angeles' })).toBe('19800203');
    expect(formatHl7Time(birth, { zone: 'Asia/Tokyo', precision: 'second' })).toBe('19800203000000');
  });

  it('adds the minutes when a whole hour is a half one in the other zone', () => {
    expect(formatHl7Time(parseHl7Time('2026010512', 'UTC'), { zone: 'Asia/Kolkata' })).toBe('202601051730');
  });

  it('writes a moment to the second with its offset, and a day without one', () => {
    const at = utc('2026-07-05T19:30:15.250Z');
    expect(formatHl7Instant(at, { zone: NEW_YORK })).toBe('20260705153015-0400');
    expect(formatHl7Instant(at, { zone: NEW_YORK, precision: 'day' })).toBe('20260705');
    expect(formatHl7Instant(at, { zone: NEW_YORK, precision: 'millisecond', offset: false })).toBe('20260705153015.250');
  });

  it('refuses a zone there is none of, also where it changes nothing', () => {
    expect(() => formatHl7Time(parseHl7Time('19800203'), { zone: 'Nowhere' })).toThrow('is not a time zone');
  });
});

describe('addToDate', () => {
  const add = (from: string, amounts: Parameters<typeof addToDate>[1], zone = NEW_YORK): string => iso(addToDate(utc(from), amounts, zone));

  it('keeps the time of day over a change of the clocks for days, and counts hours that pass', () => {
    expect(add('2026-03-07T17:00:00Z', { days: 1 })).toBe('2026-03-08T16:00:00.000Z');
    expect(add('2026-03-07T17:00:00Z', { hours: 24 })).toBe('2026-03-08T17:00:00.000Z');
    expect(add('2026-10-31T16:00:00Z', { days: 1 })).toBe('2026-11-01T17:00:00.000Z');
  });

  it('leaves the second pass of a repeated hour alone when it adds minutes', () => {
    expect(add('2026-11-01T06:30:00Z', { minutes: 10 })).toBe('2026-11-01T06:40:00.000Z');
  });

  it.each([
    ['2026-01-31T12:00:00Z', { months: 1 }, '2026-02-28T12:00:00.000Z'],
    ['2024-02-29T12:00:00Z', { years: 1 }, '2025-02-28T12:00:00.000Z'],
    ['2026-01-15T12:00:00Z', { months: -13 }, '2024-12-15T12:00:00.000Z'],
    ['2026-01-01T12:00:00Z', { weeks: 1, days: -8 }, '2025-12-31T12:00:00.000Z'],
    ['2026-01-01T12:00:00Z', { seconds: -1, minutes: 1 }, '2026-01-01T12:00:59.000Z'],
    ['2026-01-01T12:00:00Z', {}, '2026-01-01T12:00:00.000Z'],
  ])('adds to %s %j', (from, amounts, expected) => {
    expect(add(from, amounts, 'UTC')).toBe(expected);
  });

  it.each([{ hours: 1e13 }, { years: 1e9 }, { days: 1e12 }, { years: 273_791 }])('refuses %j, a result outside the dates there are', (amounts) => {
    expect(() => addToDate(0, amounts)).toThrow('The result is not a date JavaScript has');
  });
});

describe('ageAt', () => {
  const age = (birth: string, day: string, zone = 'UTC'): string => {
    const { years, months, days } = ageAt(birth, utc(`${day}T12:00:00Z`), zone);
    return `${String(years)}y ${String(months)}m ${String(days)}d`;
  };

  it.each([
    ['19800203', '2026-02-02', '45y 11m 30d'],
    ['19800203', '2026-02-03', '46y 0m 0d'],
    ['20251220', '2026-01-05', '0y 0m 16d'],
    ['20260131', '2026-03-01', '0y 1m 1d'],
    ['20240229', '2025-02-28', '0y 11m 30d'],
    ['20240229', '2025-03-01', '1y 0m 1d'],
    ['20260105', '2026-01-05', '0y 0m 0d'],
    ['19800203101500-0800', '2026-02-03', '46y 0m 0d'],
  ])('of someone born %s on %s', (birth, day, expected) => {
    expect(age(birth, day)).toBe(expected);
  });

  it('takes today from the zone', () => {
    const at = utc('2026-02-03T03:00:00Z');
    expect(ageAt('19800203', at, 'UTC').years).toBe(46);
    expect(ageAt('19800203', at, NEW_YORK).years).toBe(45);
  });

  it('refuses a birth date without a day, and one still to come', () => {
    expect(() => ageAt('198002', 0)).toThrow('The birth date has no day');
    expect(() => ageAt('20260106', utc('2026-01-05T12:00:00Z'), 'UTC')).toThrow('later than');
  });
});
