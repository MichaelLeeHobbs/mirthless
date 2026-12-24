import { beforeEach, describe, expect, it, vi } from 'vitest';
import { REPROCESS_END, REPROCESS_JOB_STATE, type ReprocessStartInput } from '@galvanigraph/core-models';
import { fakeDb } from './support/fake-db.js';

const { channelDeployments, reprocessItems, reprocessJobs, users } = await import('../../db/schema/index.js');

const STARTED_AT = new Date('2026-12-23T08:00:00Z');
const JOB = {
  id: 'job-1', channelId: 'ch-1', startedBy: 'user-1', destinations: null, ratePerMinute: 60, deployment: 'd', state: 'RUNNING', endReason: null,
  startedAt: STARTED_AT, progressedAt: STARTED_AT, endedAt: null as Date | null,
};
const selected = (messageId: number, receivedAt: string): object => ({ messageId, originalId: messageId, metaDataId: null, receivedAt });

/** What the database has. */
let stored: { job: typeof JOB | null; running: number; deployedAt: Date; ended: boolean; starter: boolean; counts: { state: string; items: number }[] };
const { db, writes } = fakeDb(({ op, table, fields }) => {
  if (op === 'count') return Array.from({ length: stored.running });
  if (op === 'execute') return [{ total: 5, done: 3, failed: 1, error: 1, open: 1 }];
  if (op === 'insert') return [{ id: 'job-2' }];
  if (op === 'update') return stored.ended ? [] : [{ startedBy: 'user-1' }];
  if (table === channelDeployments) return [{ deployedAt: stored.deployedAt }];
  if (table === users) return stored.starter ? [{ id: 'user-1' }] : [];
  if (table === reprocessItems) return fields.includes('items') ? (fields.includes('state') ? stored.counts : [{ items: 5 }]) : [{ messageId: 11, metaDataId: null, state: 'DONE', newMessageId: 20, reason: null }];
  if (!stored.job) return [];
  return fields.includes('job') ? [{ job: stored.job, startedBy: 'anna' }] : [stored.job];
});
vi.mock('../../lib/db.js', () => ({ get db() { return db; } }));

const getRuntime = vi.fn();
vi.mock('../../engine.js', () => ({ getEngine: () => ({ getRuntime }) }));
const event = vi.fn();
vi.mock('../event.service.js', () => ({ EventService: { createInTx: (_tx: unknown, row: unknown): unknown => event(row) } }));
const audit = vi.fn();
vi.mock('../audit.service.js', () => ({ AuditService: { recordInTx: (_tx: unknown, row: unknown): unknown => audit(row) } }));
const latestId = vi.fn();
vi.mock('../message.service.js', () => ({ MessageService: { getLatestMessageId: (): unknown => latestId() } }));
const select = vi.fn();
const delivered = vi.fn();
vi.mock('../reprocess-selection.js', () => ({
  idList: (ids: readonly unknown[]): string => ids.join(','),
  selectForReprocess: (_reader: unknown, query: unknown): unknown => select(query),
  deliveredTo: (): unknown => delivered(),
}));

const { ReprocessJobService } = await import('../reprocess-job.service.js');

const wake = vi.fn();
const LAB = { metaDataId: 1, name: 'Lab', enabled: true, queueMode: 'ALWAYS' };
const PACS = { metaDataId: 2, name: 'PACS', enabled: true, queueMode: 'NEVER' };
const OLD = { metaDataId: 3, name: 'Old', enabled: false, queueMode: 'ALWAYS' };
const deployedAs = (state: string): object => ({
  channelId: 'ch-1', configMap: { host: 'a' }, config: { destinations: [LAB, PACS, OLD] }, reprocessQueue: { wake },
  runtime: { getState: () => state, runSignal: new AbortController().signal },
});
const BY = { userId: 'user-1', ipAddress: '192.0.2.1' };
const FILTER = { status: undefined };

beforeEach(() => {
  vi.resetAllMocks();
  writes.length = 0;
  stored = { job: { ...JOB }, running: 0, deployedAt: STARTED_AT, ended: false, starter: true, counts: [{ state: 'DONE', items: 3 }, { state: 'WAITING', items: 2 }] };
  getRuntime.mockReturnValue(deployedAs('STARTED'));
  latestId.mockResolvedValue({ ok: true, value: 40 });
  select.mockResolvedValue({ items: [selected(11, '2026-12-23T03:00:00.000Z'), selected(12, '2026-12-23T02:00:00.000Z')], leftOut: { REPROCESSED: 1 }, digest: 'the list' });
  delivered.mockResolvedValue(new Map([[1, 2]]));
});

describe('ReprocessJobService.preview', () => {
  it('says what the job would do', async () => {
    const result = await ReprocessJobService.preview('ch-1', { filter: FILTER, again: false });
    expect(result).toMatchObject({ ok: true, value: {
      items: 2, messages: 2, receivedFrom: '2026-12-23T02:00:00.000Z', receivedTo: '2026-12-23T03:00:00.000Z', leftOut: { REPROCESSED: 1 },
      destinations: [{ metaDataId: 1, name: 'Lab', delivered: 2 }, { metaDataId: 2, name: 'PACS', delivered: 0 }],
      confirmed: { throughId: 40, list: 'the list', deployment: expect.stringMatching(/^[0-9a-f]{64}$/) as string },
    } });
    expect(select).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ throughId: 40, queuing: [1] }));
  });

  it('has no time span when no message is left', async () => {
    select.mockResolvedValue({ items: [], leftOut: {}, digest: 'none' });
    expect(await ReprocessJobService.preview('ch-1', { filter: FILTER, again: false })).toMatchObject({ ok: true, value: { items: 0, receivedFrom: null, receivedTo: null } });
  });

  it.each([
    ['is not deployed', undefined, /not deployed/],
    ['is paused', deployedAs('PAUSED'), /PAUSED/],
  ])('refuses when the channel %s', async (_why, runtime, message) => {
    getRuntime.mockReturnValue(runtime);
    expect(await ReprocessJobService.preview('ch-1', { filter: FILTER, again: false })).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringMatching(message) as string } });
  });

  it.each([
    ['that the channel does not have', 9, 'INVALID_INPUT', /no destination 9/],
    ['that is switched off', 3, 'CONFLICT', /"Old" is switched off/],
    ['that does not queue', 2, 'CONFLICT', /"PACS" does not queue/],
  ])('refuses a destination %s', async (_why, id, code, message) => {
    expect(await ReprocessJobService.preview('ch-1', { filter: FILTER, destinations: [id], again: false })).toMatchObject({ ok: false, error: { code, message: expect.stringMatching(message) as string } });
  });

  it('passes on a failure of the database', async () => {
    latestId.mockResolvedValue({ ok: false, error: new Error('db down') });
    expect(await ReprocessJobService.preview('ch-1', { filter: FILTER, again: false })).toMatchObject({ ok: false, error: { message: 'db down' } });
  });
});

describe('ReprocessJobService.start', () => {
  async function confirmed(input: Partial<ReprocessStartInput> = {}): Promise<ReprocessStartInput> {
    const seen = await ReprocessJobService.preview('ch-1', { filter: FILTER, again: false });
    if (!seen.ok) throw seen.error;
    return { filter: FILTER, again: false, ratePerMinute: 60, confirmed: seen.value.confirmed, ...input };
  }

  it('stores the job and its list, records who started it, and wakes the channel', async () => {
    expect(await ReprocessJobService.start('ch-1', await confirmed({ destinations: [1, 1] }), BY)).toMatchObject({ ok: true, value: { id: 'job-2', items: 2 } });
    expect(writes[0]).toMatchObject({ op: 'insert', table: reprocessJobs, values: { channelId: 'ch-1', startedBy: 'user-1', destinations: [1], ratePerMinute: 60 } });
    expect(audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userId: 'user-1', ipAddress: '192.0.2.1' }));
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it('keeps what was searched for out of the event, and in the audit log', async () => {
    const filter = { status: undefined, contentSearch: 'DOE^JANE', metaDataColumn: 'mrn', metaDataValue: '4711' };
    await ReprocessJobService.start('ch-1', await confirmed({ filter }), BY);
    expect(event).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(event.mock.calls)).not.toMatch(/DOE|4711/);
    expect(event).toHaveBeenCalledWith(expect.objectContaining({ attributes: expect.objectContaining({ filter: { metaDataColumn: 'mrn', contentSearch: true, metaDataValue: true } }) as object }));
    expect(JSON.stringify(audit.mock.calls)).toMatch(/DOE\^JANE.*4711/);
  });

  it.each([
    ['another job runs', 'CONFLICT', /runs on this channel already/, () => { stored.running = 1; }],
    ['the channel was deployed anew', 'CONFLICT', /deployed anew/, () => { stored.deployedAt = new Date('2026-12-23T09:00:00Z'); }],
    ['a configuration value changed', 'CONFLICT', /deployed anew/, () => { getRuntime.mockReturnValue({ ...deployedAs('STARTED'), configMap: { host: 'b' } }); }],
    ['the list is another one', 'CONFLICT', /not the same any more/, () => { select.mockResolvedValue({ items: [selected(11, '')], leftOut: {}, digest: 'another' }); }],
    ['no message is left', 'INVALID_INPUT', /No message is left/, () => { select.mockResolvedValue({ items: [], leftOut: {}, digest: 'the list' }); }],
  ])('starts nothing when %s', async (_why, code, message, given) => {
    const input = await confirmed({ filter: undefined, messageIds: [11, 12] });
    given();
    expect(await ReprocessJobService.start('ch-1', input, BY)).toMatchObject({ ok: false, error: { code, message: expect.stringMatching(message) as string } });
    expect(writes).toEqual([]);
    expect(wake).not.toHaveBeenCalled();
  });

  it('needs somebody who starts it', async () => {
    expect(await ReprocessJobService.start('ch-1', await confirmed(), { userId: null, ipAddress: null })).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } });
  });
});

describe('ReprocessJobService.latest', () => {
  it('is null for a channel that had no job', async () => {
    stored.job = null;
    expect(await ReprocessJobService.latest('ch-1')).toMatchObject({ ok: true, value: null });
  });

  it.each([
    ['nothing while the channel runs', deployedAs('STARTED'), null],
    ['a paused channel', deployedAs('PAUSED'), 'PAUSED'],
    ['a channel that is not deployed', undefined, 'UNDEPLOYED'],
  ])('says that a running job waits for %s', async (_what, runtime, waitsFor) => {
    getRuntime.mockReturnValue(runtime);
    expect(await ReprocessJobService.latest('ch-1')).toMatchObject({ ok: true, value: {
      id: 'job-1', startedBy: 'anna', startedAt: '2026-12-23T08:00:00.000Z', endedAt: null, total: 5, done: 3, failed: 1, ended: { error: 1, underWay: 1 }, waitsFor,
    } });
  });

  it('says of one that has ended when, and that it waits for nothing', async () => {
    stored.job = { ...JOB, state: 'DONE', endedAt: new Date('2026-12-23T09:00:00Z') };
    getRuntime.mockReturnValue(undefined);
    expect(await ReprocessJobService.latest('ch-1')).toMatchObject({ ok: true, value: { endedAt: '2026-12-23T09:00:00.000Z', waitsFor: null } });
  });
});

describe('ReprocessJobService.items', () => {
  it('gives a page of the messages and their number', async () => {
    expect(await ReprocessJobService.items('ch-1', 'job-1', { page: 1, state: 'DONE' })).toMatchObject({ ok: true, value: { total: 5, items: [{ messageId: 11, newMessageId: 20 }] } });
  });

  it('does not find a job of another channel', async () => {
    stored.job = null;
    expect(await ReprocessJobService.items('ch-1', 'job-1', { page: 1 })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});

describe('the end of a job', () => {
  it('is recorded for the person who cancelled it, with what is left', async () => {
    expect(await ReprocessJobService.cancel('ch-1', 'job-1', { userId: 'user-2', ipAddress: null })).toMatchObject({ ok: true });
    expect(event).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ level: 'INFO', userId: 'user-2', attributes: { jobId: 'job-1', state: REPROCESS_JOB_STATE.CANCELLED, reason: null, done: 3, failed: 0, left: 2 } }));
  });

  it('is a warning when a message failed', async () => {
    stored.counts = [{ state: 'FAILED', items: 1 }];
    await ReprocessJobService.cancel('ch-1', 'job-1', BY);
    expect(event).toHaveBeenCalledWith(expect.objectContaining({ level: 'WARN' }));
  });

  it('is not told twice', async () => {
    stored.ended = true;
    expect(await ReprocessJobService.cancel('ch-1', 'job-1', BY)).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(event).not.toHaveBeenCalled();
  });

  it('comes with that of its channel, also when the person who started it is gone', async () => {
    stored.starter = false;
    expect(await ReprocessJobService.endOfDeleted('ch-1')).toMatchObject({ ok: true });
    expect(event).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ level: 'WARN', userId: null, attributes: expect.objectContaining({ reason: REPROCESS_END.CHANNEL_DELETED }) as object }));
  });

  it('is nothing for a deleted channel without a job', async () => {
    stored.job = null;
    expect(await ReprocessJobService.endOfDeleted('ch-1')).toMatchObject({ ok: true });
    expect(writes).toEqual([]);
  });

  it('comes after a day without a message, and the rows of old jobs go', async () => {
    expect(await ReprocessJobService.cleanUp()).toMatchObject({ ok: true });
    expect(event).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attributes: expect.objectContaining({ reason: REPROCESS_END.NO_PROGRESS }) as object }));
    expect(writes.map((w) => w.op)).toEqual(['update', 'delete']);
  });
});
