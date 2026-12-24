import { beforeEach, describe, expect, it, vi } from 'vitest';
import { REPROCESS_END, REPROCESS_ITEM_STATE, REPROCESS_JOB_STATE } from '@galvanigraph/core-models';
import type { DeployedChannel } from '../../engine.js';
import type { ReprocessRun } from '../../lib/reprocess-queue.js';
import { ServiceError } from '../../lib/service-error.js';
import { standingFor } from '../../../test/standing.js';
import { fakeDb } from './support/fake-db.js';

const { reprocessItems, reprocessJobs } = await import('../../db/schema/index.js');

const JOB = { id: 'job-1', channelId: 'ch-1', startedBy: 'user-1', ratePerMinute: 60, deployment: 'as confirmed' };
const ITEM = { jobId: 'job-1', position: 2, messageId: 11, originalId: 11, metaDataId: null as number | null, state: 'WAITING' };

/** What the database has of the job. */
let stored: { job: typeof JOB | null; idle: boolean; lastDone: { position: number; messageId: number } | null; lastUnfinished: boolean; next: typeof ITEM | null; stillToDo: boolean };
const { db, writes } = fakeDb(({ op, table, fields }) => {
  if (op === 'execute') return stored.lastUnfinished ? [{}] : [];
  if (op === 'update') return [{ position: 2 }];
  if (table === reprocessJobs) return stored.job ? [{ job: stored.job, idle: stored.idle }] : [];
  if (fields.length === 0) return stored.next ? [stored.next] : [];
  if (fields.includes('messageId')) return stored.lastDone ? [stored.lastDone] : [];
  return stored.stillToDo ? [{ position: 2 }] : [];
});
vi.mock('../../lib/db.js', () => ({ get db() { return db; } }));

const standing = vi.fn();
vi.mock('../../lib/principal.js', () => ({ loadUserStanding: (id: string): unknown => standing(id) }));
const endJob = vi.fn();
const digest = vi.fn();
vi.mock('../reprocess-job.service.js', () => ({ NO_PROGRESS: '24 hours', endJob: (ending: unknown): unknown => endJob(ending), deploymentDigest: (): unknown => digest() }));
const reprocessMessage = vi.fn();
const resendDestination = vi.fn();
vi.mock('../message-reprocess.service.js', () => ({
  MessageReprocessService: {
    reprocessMessage: (...args: unknown[]): unknown => reprocessMessage(...args),
    resendDestination: (...args: unknown[]): unknown => resendDestination(...args),
  },
}));

const { reprocessStep } = await import('../reprocess-step.js');

let state: string;
const finishMessage = vi.fn();
const deployed = {
  channelId: 'ch-1', finishMessage,
  runtime: { getState: () => state, runSignal: new AbortController().signal },
} as unknown as DeployedChannel;
let run: ReprocessRun;
let stop: AbortController;
const step = (): Promise<number | 'NO_JOB'> => reprocessStep(deployed, run);
const failedItems = (): unknown[] => writes.filter((w) => w.table === reprocessItems).map((w) => w.values);
const nothingSent = (): void => { expect(reprocessMessage).not.toHaveBeenCalled(); expect(resendDestination).not.toHaveBeenCalled(); };

describe('reprocessStep', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    writes.length = 0;
    state = 'STARTED';
    stored = { job: JOB, idle: false, lastDone: null, lastUnfinished: false, next: ITEM, stillToDo: true };
    stop = new AbortController();
    run = { stop: stop.signal, job: null };
    standing.mockResolvedValue(standingFor({ id: 'user-1', role: 'admin' }));
    digest.mockResolvedValue('as confirmed');
    reprocessMessage.mockResolvedValue({ ok: true, value: { messageId: 20 } });
    resendDestination.mockResolvedValue({ ok: true, value: undefined });
  });

  it('says so when the channel has no job', async () => {
    stored.job = null;
    expect(await step()).toBe('NO_JOB');
  });

  it('reprocesses the next message as the person who started the job', async () => {
    expect(await step()).toBe(0);
    expect(reprocessMessage).toHaveBeenCalledExactlyOnceWith('ch-1', 11, expect.objectContaining({ userId: 'user-1', jobItem: { jobId: 'job-1', position: 2 } }));
    expect(failedItems()).toEqual([]);
  });

  it('sends the message to one destination alone when the job is for chosen ones', async () => {
    stored.next = { ...ITEM, metaDataId: 3 };
    expect(await step()).toBe(0);
    expect(resendDestination).toHaveBeenCalledExactlyOnceWith('ch-1', 11, 3, expect.objectContaining({ jobItem: { jobId: 'job-1', position: 2 } }));
    expect(reprocessMessage).not.toHaveBeenCalled();
  });

  it('keeps to the rate of the job', async () => {
    await step();
    const wait = await step();
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(1_000);
    expect(reprocessMessage).toHaveBeenCalledTimes(1);
  });

  it('ends the job after its last message, without the wait of the rate', async () => {
    await step();
    stored.next = null;
    expect(await step()).toBe(0);
    expect(endJob).toHaveBeenCalledExactlyOnceWith({ job: JOB, state: REPROCESS_JOB_STATE.DONE });
  });

  it.each([
    ['the channel was deployed anew', REPROCESS_END.DEPLOYED_ANEW, () => { digest.mockResolvedValue('another'); }],
    ['it did nothing for a day', REPROCESS_END.NO_PROGRESS, () => { stored.idle = true; }],
    ['the person was deleted', REPROCESS_END.NOT_ALLOWED, () => { standing.mockResolvedValue(null); }],
    ['the person was disabled', REPROCESS_END.NOT_ALLOWED, () => { standing.mockResolvedValue(standingFor({ id: 'user-1', role: 'admin', enabled: false })); }],
    ['the person may only read messages now', REPROCESS_END.NOT_ALLOWED, () => { standing.mockResolvedValue(standingFor({ id: 'user-1', role: 'viewer' })); }],
  ])('ends the job, and sends nothing, when %s', async (_why, reason, given) => {
    given();
    expect(await step()).toBe(0);
    expect(endJob).toHaveBeenCalledExactlyOnceWith({ job: JOB, state: REPROCESS_JOB_STATE.ENDED, reason });
    nothingSent();
  });

  it('waits while the channel is paused', async () => {
    state = 'PAUSED';
    expect(await step()).toBeGreaterThan(0);
    nothingSent();
    expect(endJob).not.toHaveBeenCalled();
  });

  it('waits for the message before, and then does not run that one again', async () => {
    stored.lastDone = { position: 1, messageId: 19 };
    stored.lastUnfinished = true;
    finishMessage.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect(await step()).toBeGreaterThan(0);
    nothingSent();

    expect(await step()).toBe(0);
    nothingSent();

    await step();
    expect(finishMessage).toHaveBeenCalledTimes(2);
    expect(reprocessMessage).toHaveBeenCalledTimes(1);
  });

  it('does not run a message again that it ran itself, although its end is not stored', async () => {
    reprocessMessage.mockImplementationOnce(async (_channel: string, _message: number, by: { onStored: () => void }) => { by.onStored(); return { ok: true, value: {} }; });
    await step();
    stored.lastDone = { position: 2, messageId: 20 };
    stored.lastUnfinished = true;
    stored.next = null;
    await step();
    expect(finishMessage).not.toHaveBeenCalled();
    expect(endJob).toHaveBeenCalledWith({ job: JOB, state: REPROCESS_JOB_STATE.DONE });
  });

  it('marks a message that is refused for good as failed, with the reason', async () => {
    reprocessMessage.mockResolvedValue({ ok: false, error: new ServiceError('CONFLICT', 'The image is gone') });
    expect(await step()).toBe(0);
    expect(failedItems()).toEqual([{ state: REPROCESS_ITEM_STATE.FAILED, reason: 'The image is gone' }]);
  });

  it('tries a message five times when the reason may pass', async () => {
    reprocessMessage.mockResolvedValue({ ok: false, error: new Error('db down') });
    for (let tries = 1; tries < 5; tries += 1) {
      await expect(step()).rejects.toThrow('db down');
      expect(failedItems()).toEqual([]);
      run.job!.notBefore = 0;
    }
    expect(await step()).toBe(0);
    expect(failedItems()).toHaveLength(1);
  });

  it.each([
    ['a pause came in between', () => { state = 'PAUSED'; }],
    ['a stop came in between', () => { stop.abort(); }],
    ['the message was stored and only the answer was lost', () => { stored.stillToDo = false; }],
  ])('does not mark the message as failed when %s', async (_why, given) => {
    const job = { id: 'job-1', ranHere: null, notBefore: 0, tries: 3 };
    run.job = job;
    reprocessMessage.mockImplementation(async () => { given(); return { ok: false, error: new ServiceError('CONFLICT', 'refused') }; });
    expect(await step()).toBe(0);
    expect(failedItems()).toEqual([]);
    expect(job.tries).toBe(0);
  });
});
