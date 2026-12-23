import { describe, expect, it } from 'vitest';
import type { ChannelTestResult, ExpectedTestResult } from '@galvanigraph/core-models';
import { differences, verdictOf } from '../compare-case.js';

const NOTHING_MISSING = { calls: [], answers: [], configuration: [] };
const RESULT: ChannelTestResult = {
  outcome: 'PROCESSED', error: null, reply: { status: 'PROCESSED', response: 'MSA|AA', queued: false },
  destinations: [{ metaDataId: 2, name: 'Lab', status: 'SENT', content: 'PID|1', variables: { mrn: '7', visit: undefined }, response: null, error: null }],
  metadata: { mrn: '7', at: { b: 1, a: 2 } }, calls: [], logs: [], missing: NOTHING_MISSING, timeZone: 'UTC', durationMs: 1,
};

const whatDiffers = (expected: ExpectedTestResult): readonly unknown[] => differences(expected, RESULT).map(({ metaDataId, what }) => [metaDataId, what]);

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
    expect(differences({ destinations: [{ metaDataId: 2, content: 'PID|2' }] }, RESULT)).toEqual([{ metaDataId: 2, what: 'content', expected: 'PID|2', actual: 'PID|1' }]);
  });

  it('has nothing of a destination that the channel no longer has', () => {
    expect(differences({ destinations: [{ metaDataId: 9, status: 'SENT', content: null }] }, RESULT)).toEqual([{ metaDataId: 9, what: 'status', expected: 'SENT', actual: null }]);
  });
});

describe('The verdict', () => {
  const lacking = { ...RESULT, missing: { ...NOTHING_MISSING, answers: [2] } };
  const difference = [{ metaDataId: null, what: 'outcome', expected: 'ERROR', actual: 'PROCESSED' }];

  it('is a pass only when nothing differs and the case lacks nothing', () => {
    expect(verdictOf([], RESULT)).toBe('PASSED');
    expect(verdictOf([], lacking)).toBe('INCOMPLETE');
    expect(verdictOf(difference, lacking)).toBe('FAILED');
    expect(verdictOf(difference, { ...RESULT, outcome: 'NOT_RUN' })).toBe('NOT_RUN');
  });
});
