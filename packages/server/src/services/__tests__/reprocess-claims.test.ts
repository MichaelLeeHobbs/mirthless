import { describe, expect, it } from 'vitest';
import { REPROCESS_ITEM_STATE } from '@galvanigraph/core-models';
import type { DbTransaction } from '../../lib/db.js';
import { reprocessItems, reprocessJobs } from '../../db/schema/index.js';
import { claimReprocess, markReprocessed } from '../reprocess-claims.js';
import { fakeDb } from './support/fake-db.js';

const jobItem = { jobId: 'job-1', position: 2 };

/** A database in which a running job has the message to do, or none has. */
function transaction(waiting: boolean): { tx: DbTransaction; asked: string[]; writes: ReturnType<typeof fakeDb>['writes'] } {
  const asked: string[] = [];
  const { db, writes } = fakeDb(({ op, text }) => { asked.push(text.includes('pg_advisory_xact_lock') ? 'lock' : op); return waiting ? [{ jobId: 'job-1' }] : []; });
  return { tx: db as unknown as DbTransaction, asked, writes };
}

describe('claimReprocess', () => {
  it.each([undefined, 1])('refuses by hand what a job still has to do (destination %s)', async (metaDataId) => {
    const { tx, asked } = transaction(true);
    await expect(claimReprocess(tx, { channelId: 'ch-1', originalMessageId: 5, metaDataId })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('still has this message') as string });
    expect(asked).toEqual(['lock', 'select']);
  });

  it('allows by hand what no job has to do', async () => {
    await expect(claimReprocess(transaction(false).tx, { channelId: 'ch-1', originalMessageId: 5 })).resolves.toBeUndefined();
  });

  it('allows the job its own message', async () => {
    const { tx, asked } = transaction(true);
    await expect(claimReprocess(tx, { channelId: 'ch-1', originalMessageId: 5, jobItem })).resolves.toBeUndefined();
    expect(asked).toEqual(['lock', 'select']);
  });

  it('refuses the job a message that it is done with, or that was cancelled', async () => {
    await expect(claimReprocess(transaction(false).tx, { channelId: 'ch-1', originalMessageId: 5, jobItem })).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('markReprocessed', () => {
  it('notes the new message, and that the job goes on', async () => {
    const { tx, writes } = transaction(true);
    await markReprocessed(tx, jobItem, 20);
    expect(writes.map((w) => w.table)).toEqual([reprocessItems, reprocessJobs]);
    expect(writes[0]?.values).toEqual({ state: REPROCESS_ITEM_STATE.DONE, newMessageId: 20 });
    expect(writes[1]?.values).toHaveProperty('progressedAt');
  });
});
