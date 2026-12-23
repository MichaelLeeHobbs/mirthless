import { describe, expect, it } from 'vitest';
import type { AlertTriggerInput } from '@galvanigraph/core-models';
import { buildTrigger, DEFAULT_TRIGGER, numberProblem, triggerFormValues, type TriggerFormValues } from '../trigger-form.js';

const WRONG_FIELD = 'Correct the marked fields of the trigger.';

describe('the trigger of an alert form', () => {
  it.each<AlertTriggerInput>([
    { type: 'CHANNEL_ERROR', errorTypes: ['SOURCE_FILTER', 'ANY'], regex: 'timeout' },
    { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: null },
    { type: 'NO_MESSAGES', windowMinutes: 45, activeHours: null },
    { type: 'NO_MESSAGES', windowMinutes: 45, activeHours: { days: ['SUN'], start: '22:00', end: '06:00', timeZone: 'America/Chicago' } },
    { type: 'QUEUE_DEPTH', depth: { moreThan: 0, forMinutes: 7 }, oldestMinutes: null, destination: 3 },
    { type: 'QUEUE_DEPTH', depth: null, oldestMinutes: 90, destination: null },
    { type: 'ERROR_RATE', windowMinutes: 20, moreThan: 0, percent: null },
    { type: 'ERROR_RATE', windowMinutes: 20, moreThan: null, percent: { moreThan: 2.5, ofAtLeast: 40 } },
    { type: 'CERTIFICATE_EXPIRY' },
  ])('gives back the stored one unchanged: %j', (trigger) => {
    expect(buildTrigger(triggerFormValues(trigger))).toEqual({ trigger, problem: null });
  });

  it.each(['CHANNEL_ERROR', 'NO_MESSAGES', 'QUEUE_DEPTH', 'ERROR_RATE', 'CERTIFICATE_EXPIRY'] as const)('starts a new %s alert with values that can be saved', (type) => {
    expect(buildTrigger({ ...DEFAULT_TRIGGER, type })).toMatchObject({ trigger: { type }, problem: null });
  });

  it('drops error types the API does not know', () => {
    expect(buildTrigger({ ...DEFAULT_TRIGGER, errorTypes: ['ANY', 'BOGUS'] }).trigger).toMatchObject({ errorTypes: ['ANY'] });
  });

  const hours = { days: ['MON'], start: '08:00', end: '18:00', timeZone: 'UTC' } as const;
  const { queue, errorRate } = DEFAULT_TRIGGER;
  it.each<[string, Partial<TriggerFormValues>, string]>([
    ['no error type', { errorTypes: [] }, 'Choose at least one error event type.'],
    ['a pattern that does not compile', { regex: '[' }, WRONG_FIELD],
    ['an empty number', { type: 'NO_MESSAGES', silentMinutes: '' }, WRONG_FIELD],
    ['no day', { type: 'NO_MESSAGES', activeHours: { ...hours, days: [] } }, WRONG_FIELD],
    ['no time', { type: 'NO_MESSAGES', activeHours: { ...hours, start: '', days: ['MON'] } }, WRONG_FIELD],
    ['a queue with no limit', { type: 'QUEUE_DEPTH', queue: { ...queue, byDepth: false } }, 'Set how many messages may be queued, how long one may wait, or both.'],
    ['an error rate with no limit', { type: 'ERROR_RATE', errorRate: { ...errorRate, byPercent: false } }, 'Set how many messages may fail, what percentage may, or both.'],
  ])('is not saved with %s', (_what, change, problem) => {
    expect(buildTrigger({ ...DEFAULT_TRIGGER, ...change })).toEqual({ trigger: null, problem });
  });

  it('does not look at the fields of an unticked limit', () => {
    expect(buildTrigger({ ...DEFAULT_TRIGGER, type: 'QUEUE_DEPTH', queue: { ...queue, oldestMinutes: '' } }).trigger).toMatchObject({ oldestMinutes: null });
  });
});

describe('numberProblem', () => {
  it.each([['1', true], ['10080', true], ['0', false], ['10081', false], ['1.5', false], ['', false], ['x', false]])('of %s in 1 to 10,080: fine is %s', (text, fine) => {
    expect(numberProblem(text, 1, 10_080)).toBe(fine ? null : 'Enter a whole number, from 1 to 10,080.');
  });

  it('takes any size without a largest, and a fraction where one may be typed', () => {
    expect(numberProblem('1000000', 0, null)).toBeNull();
    expect(numberProblem('-1', 0, null)).toBe('Enter a whole number, 0 or more.');
    expect(numberProblem('2.5', 0, 99, false)).toBeNull();
    expect(numberProblem('100', 0, 99, false)).toBe('Enter a number, from 0 to 99.');
  });
});
