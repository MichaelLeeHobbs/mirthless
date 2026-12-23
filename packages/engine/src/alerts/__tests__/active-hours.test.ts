import { describe, expect, it } from 'vitest';
import type { ActiveHours } from '@galvanigraph/core-models';
import { activeMsBetween, isActiveAt } from '../active-hours.js';

const HOUR = 3_600_000;
const MIN = 60_000;
const CHICAGO: ActiveHours = { days: ['MON', 'TUE', 'WED', 'THU', 'FRI'], start: '08:00', end: '17:00', timeZone: 'America/Chicago' };
const EVERY_DAY = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] as const;

const hours = (over: Partial<ActiveHours>): ActiveHours => ({ ...CHICAGO, ...over });
const between = (of: ActiveHours, from: string, to: string): number => activeMsBetween(of, Date.parse(from), Date.parse(to));

describe('activeMsBetween (MON-ALT-05)', () => {
  it('counts only the hours of the day', () => {
    // Wednesday 2026-07-15, UTC-5.
    expect(between(CHICAGO, '2026-07-15T06:00-05:00', '2026-07-15T09:30-05:00')).toBe(1.5 * HOUR);
    expect(between(CHICAGO, '2026-07-15T16:00-05:00', '2026-07-15T23:00-05:00')).toBe(HOUR);
    expect(between(CHICAGO, '2026-07-15T18:00-05:00', '2026-07-16T07:59-05:00')).toBe(0);
  });

  it('goes on after a night and after a weekend', () => {
    expect(between(CHICAGO, '2026-07-15T16:30-05:00', '2026-07-16T08:15-05:00')).toBe(45 * MIN);
    expect(between(CHICAGO, '2026-07-17T16:30-05:00', '2026-07-20T08:15-05:00')).toBe(45 * MIN);
  });

  it('counts hours across midnight for the day they start on', () => {
    const friday = hours({ days: ['FRI'], start: '22:00', end: '06:00' });
    expect(between(friday, '2026-07-17T00:00-05:00', '2026-07-17T21:59-05:00')).toBe(0);
    expect(between(friday, '2026-07-17T21:00-05:00', '2026-07-18T12:00-05:00')).toBe(8 * HOUR);
    expect(between(friday, '2026-07-18T05:00-05:00', '2026-07-18T05:30-05:00')).toBe(30 * MIN);
  });

  it('takes the same time twice as the whole day, without a gap between two days', () => {
    const weekdays = hours({ start: '00:00', end: '00:00' });
    expect(between(weekdays, '2026-07-13T00:00-05:00', '2026-07-20T00:00-05:00')).toBe(5 * 24 * HOUR);
  });

  it('counts real time over the hour that the clocks skip', () => {
    // 2026-03-08: 02:00 CST becomes 03:00 CDT.
    const night = hours({ days: EVERY_DAY.slice(), start: '00:00', end: '06:00' });
    expect(between(night, '2026-03-08T00:00-06:00', '2026-03-08T12:00-05:00')).toBe(5 * HOUR);
    const across = hours({ days: ['SAT'], start: '22:00', end: '06:00' });
    expect(between(across, '2026-03-07T12:00-06:00', '2026-03-08T12:00-05:00')).toBe(7 * HOUR);
    expect(between(hours({ days: ['SUN'], start: '02:30', end: '04:00' }), '2026-03-08T00:00-06:00', '2026-03-08T12:00-05:00')).toBe(30 * MIN);
  });

  it('counts real time over the hour that the clocks show twice', () => {
    // 2026-11-01: 02:00 CDT becomes 01:00 CST.
    const night = hours({ days: EVERY_DAY.slice(), start: '00:00', end: '06:00' });
    expect(between(night, '2026-11-01T00:00-05:00', '2026-11-01T12:00-06:00')).toBe(7 * HOUR);
    expect(between(hours({ days: ['SUN'], start: '01:30', end: '03:00' }), '2026-11-01T00:00-05:00', '2026-11-01T12:00-06:00')).toBe(2.5 * HOUR);
  });

  it('keeps the same clock times on both sides of a change', () => {
    expect(between(CHICAGO, '2026-03-06T16:00-06:00', '2026-03-09T09:00-05:00')).toBe(2 * HOUR);
    expect(between(CHICAGO, '2026-10-30T16:00-05:00', '2026-11-02T09:00-06:00')).toBe(2 * HOUR);
  });

  it('stops at what is enough, however long ago it began', () => {
    expect(activeMsBetween(CHICAGO, 0, Date.parse('2026-07-15T12:00-05:00'), HOUR)).toBeGreaterThanOrEqual(HOUR);
  });
});

describe('isActiveAt', () => {
  it('takes in the start and leaves out the end', () => {
    expect(isActiveAt(CHICAGO, Date.parse('2026-07-15T08:00-05:00'))).toBe(true);
    expect(isActiveAt(CHICAGO, Date.parse('2026-07-15T07:59:59.999-05:00'))).toBe(false);
    expect(isActiveAt(CHICAGO, Date.parse('2026-07-15T17:00-05:00'))).toBe(false);
    expect(isActiveAt(CHICAGO, Date.parse('2026-07-18T12:00-05:00'))).toBe(false);
  });
});
