import { describe, expect, it } from 'vitest';
import type { ChannelTestResult, ExpectedTestResult } from '@galvanigraph/core-models';
import { resultDifferences, testDifferences, testVerdict } from '../channel-test-differences.js';

const NOTHING_MISSING = { calls: [], answers: [], configuration: [] };
const RESULT: ChannelTestResult = {
  outcome: 'PROCESSED', error: null, reply: { status: 'PROCESSED', response: 'MSA|AA', queued: false },
  destinations: [{ metaDataId: 2, name: 'Lab', status: 'SENT', content: 'PID|1', variables: { mrn: '7', visit: undefined }, response: null, error: null }],
  metadata: { mrn: '7', at: { b: 1, a: 2 } }, calls: [], logs: [], missing: NOTHING_MISSING, timeZone: 'UTC', durationMs: 1,
};

const whatDiffers = (expected: ExpectedTestResult): readonly unknown[] => testDifferences(expected, RESULT).map(({ metaDataId, what }) => [metaDataId, what]);

describe('A result, beside what its case expects', () => {
  it('differs only where the case says something else', () => {
    expect(whatDiffers({
      outcome: 'PROCESSED', reply: { status: 'PROCESSED', response: 'MSA|AA' }, metadata: { mrn: '7', at: { a: 2, b: 1 } },
      destinations: [{ metaDataId: 2, status: 'SENT', content: 'PID|1', variables: { mrn: '7', visit: null }, response: null }],
    })).toEqual([]);
    expect(whatDiffers({
      outcome: 'FILTERED', reply: { response: 'MSA|AE' }, metadata: { mrn: 7, visit: '1' },
      destinations: [{ metaDataId: 2, content: 'PID|2', variables: { mrn: '8' } }],
    })).toEqual([[null, 'outcome'], [null, 'reply.response'], [2, 'content'], [2, 'variables.mrn'], [null, 'metadata.mrn'], [null, 'metadata.visit']]);
  });

  it('shows both values', () => {
    expect(testDifferences({ destinations: [{ metaDataId: 2, content: 'PID|2' }] }, RESULT)).toEqual([{ metaDataId: 2, what: 'content', expected: 'PID|2', actual: 'PID|1' }]);
  });

  it('is no pass for a destination that the channel does not have, also when nothing is expected of it', () => {
    expect(testDifferences({ destinations: [{ metaDataId: 9, content: null }] }, RESULT)).toEqual([{ metaDataId: 9, what: 'destination', expected: 9, actual: null }]);
  });

  it('is no pass for variables that cannot be read, also when they are expected to be missing', () => {
    const unread = { ...RESULT, destinations: [{ ...RESULT.destinations[0]!, variables: null }] };
    expect(testDifferences({ destinations: [{ metaDataId: 2, variables: { mrn: null } }] }, unread)).toEqual([{ metaDataId: 2, what: 'variables', expected: { mrn: null }, actual: null }]);
    expect(testDifferences({ destinations: [{ metaDataId: 2, status: 'SENT' }] }, unread)).toEqual([]);
  });
});

describe('The results of two versions', () => {
  const [LAB] = RESULT.destinations;
  const between = (after: Partial<ChannelTestResult>, before: Partial<ChannelTestResult> = {}): readonly unknown[] =>
    resultDifferences({ ...RESULT, ...before }, { ...RESULT, ...after }).map(({ metaDataId, what }) => [metaDataId, what]);

  it('do not differ for the order of keys, how long they took, what was logged or a name', () => {
    expect(between({ durationMs: 9, logs: [{ at: 0, script: 's', level: 'INFO', text: 'x' }], metadata: { at: { a: 2, b: 1 }, mrn: '7' }, destinations: [{ ...LAB!, name: 'Lab 2', variables: { mrn: '7' } }] })).toEqual([]);
  });

  it('differ in everything that one of them gives and the other does not', () => {
    expect(between({
      outcome: 'ERROR', error: 'bad', calls: [{ at: 0, kind: 'dbQuery', target: 'x', passed: 1 }], reply: null, metadata: { constructor: 'x' },
      destinations: [{ ...LAB!, status: 'ERROR', content: null, variables: { visit: '1' }, response: 'no', error: 'down' }],
    })).toEqual([
      [null, 'outcome'], [null, 'error'], [null, 'calls'], [null, 'reply.status'], [null, 'reply.response'], [null, 'reply.queued'],
      [2, 'status'], [2, 'content'], [2, 'response'], [2, 'error'], [2, 'variables.mrn'], [2, 'variables.visit'], [null, 'metadata.mrn'], [null, 'metadata.at'], [null, 'metadata.constructor'],
    ]);
    expect(between({}, { reply: null })).toEqual([[null, 'reply.status'], [null, 'reply.response'], [null, 'reply.queued']]);
  });

  it('take a destination that one does not have for one that gets nothing', () => {
    const off = { metaDataId: 3, name: 'New', status: 'NOT_ROUTED', content: null, variables: {}, response: null, error: null } as const;
    expect(between({ destinations: [LAB!, off] })).toEqual([]);
    const filtered = { destinations: [LAB!, { ...off, status: 'FILTERED' }] } as const;
    expect(between(filtered)).toEqual([]);
    expect(between({}, filtered)).toEqual([]);
    expect(between(filtered, { destinations: [LAB!, off] })).toEqual([[3, 'status']]);
    expect(between({ destinations: [LAB!, { ...off, status: 'SENT', content: 'a' }] })).toEqual([[3, 'status'], [3, 'content']]);
    expect(between({ destinations: [] })).toEqual([[2, 'status'], [2, 'content'], [2, 'variables.mrn']]);
  });

  it('differ in what the source makes its answer of', () => {
    const with500 = { reply: { ...RESULT.reply!, variables: { code: 500 } } };
    expect(between(with500, { reply: { ...RESULT.reply!, variables: { code: 200, note: 'x' } } })).toEqual([[null, 'reply.variables.code'], [null, 'reply.variables.note']]);
    expect(between(with500)).toEqual([[null, 'reply.variables.code']]);
    expect(between(with500, with500)).toEqual([]);
  });

  it('differ when the variables can be read in one of them only', () => {
    const unread = { destinations: [{ ...LAB!, variables: null }] };
    expect(between(unread)).toEqual([[2, 'variables']]);
    expect(between(unread, unread)).toEqual([]);
  });
});

describe('The verdict', () => {
  const lacking = { ...RESULT, missing: { ...NOTHING_MISSING, answers: [2] } };
  const difference = [{ metaDataId: null, what: 'outcome', expected: 'ERROR', actual: 'PROCESSED' }];

  it('is a pass only when nothing differs and the case lacks nothing', () => {
    expect(testVerdict([], RESULT)).toBe('PASSED');
    expect(testVerdict([], lacking)).toBe('INCOMPLETE');
    expect(testVerdict(difference, lacking)).toBe('FAILED');
    expect(testVerdict(difference, { ...RESULT, outcome: 'NOT_RUN' })).toBe('NOT_RUN');
  });
});
