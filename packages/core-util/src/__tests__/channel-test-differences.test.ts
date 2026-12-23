import { describe, expect, it } from 'vitest';
import type { ChannelTestResult, ExpectedTestResult } from '@galvanigraph/core-models';
import { testDifferences, testVerdict } from '../channel-test-differences.js';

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
