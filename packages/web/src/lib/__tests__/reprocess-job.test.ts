import { describe, expect, it } from 'vitest';
import type { ReprocessJobView } from '@galvanigraph/core-models';
import { durationText, jobCounts, jobLevel, jobTitle, leftOutLines, reprocessFilter } from '../reprocess-job.js';

const job = (change: Partial<ReprocessJobView>): ReprocessJobView => ({
  id: 'j1', state: 'RUNNING', endReason: null, startedBy: 'kim', startedAt: '2026-12-23T10:00:00Z', endedAt: null, destinations: null, ratePerMinute: 60,
  total: 1_200, done: 0, failed: 0, ended: { error: 0, underWay: 0 }, waitsFor: null, ...change,
});

describe('a reprocess job in words', () => {
  it('says how far it is, and leaves out what is none', () => {
    expect(jobCounts(job({ done: 1_100, failed: 2, ended: { error: 3, underWay: 4 } }))).toBe('1,100 of 1,200 reprocessed · 2 could not be · 98 left · 3 ended in error · 4 under way or queued');
    expect(jobCounts(job({ state: 'DONE', done: 1_200 }))).toBe('1,200 of 1,200 reprocessed');
  });

  it.each([
    [{}, 'Reprocessing messages', 'info'],
    [{ waitsFor: 'STOPPED' }, 'Reprocessing waits: the channel is stopped', 'info'],
    [{ ended: { error: 1, underWay: 0 } }, 'Reprocessing messages', 'warning'],
    [{ state: 'DONE' }, 'The last reprocess job is done', 'healthy'],
    [{ state: 'DONE', failed: 1 }, 'The last reprocess job is done', 'warning'],
    [{ state: 'CANCELLED' }, 'The last reprocess job was cancelled', 'neutral'],
    [{ state: 'ENDED', endReason: 'NO_PROGRESS' }, 'The last reprocess job ended early: nothing was done for 24 hours', 'warning'],
  ] as const)('names the state %j', (change, title, level) => {
    expect([jobTitle(job(change)), jobLevel(job(change))]).toEqual([title, level]);
  });

  it('lists why messages are left out, in one order', () => {
    expect(leftOutLines({ NOT_STORED: 1, IN_WORK: 2_000 })).toEqual(['2,000 still in work: being processed, or waiting on a queue that will send it', '1 without stored content']);
  });

  it('says how long it takes at least', () => {
    expect([[1, 60], [61, 60], [100_000, 60]].map(([items, rate]) => durationText(items!, rate!))).toEqual(['1 minute', '2 minutes', '28 hours']);
  });

  it('sends no empty filter, which the server would search for, and keeps the source\'s zero', () => {
    expect(reprocessFilter({ status: ['ERROR'], metaDataId: 0, metaDataColumn: 'SITE', metaDataValue: '' })).toEqual({ status: ['ERROR'], metaDataId: 0, metaDataColumn: 'SITE' });
  });
});
