import { describe, it, expect, vi, beforeEach } from 'vitest';
import { UNIT_WAIT } from '../../../../test-limits.js';

const mockSchedule = vi.fn().mockResolvedValue(undefined);
const mockUnschedule = vi.fn().mockResolvedValue(undefined);
const mockWork = vi.fn().mockResolvedValue(undefined);
const mockCreateQueue = vi.fn().mockResolvedValue(undefined);

const QUEUE = { schedule: mockSchedule, unschedule: mockUnschedule, work: mockWork, createQueue: mockCreateQueue };
const mockGetBoss = vi.fn((): typeof QUEUE | null => QUEUE);

vi.mock('../../lib/queue.js', () => ({ getBoss: mockGetBoss }));

const mockSettingsGetByKey = vi.fn();
const mockSettingsBulkUpsert = vi.fn();

vi.mock('../settings.service.js', () => ({
  SettingsService: {
    getByKey: mockSettingsGetByKey,
    bulkUpsert: mockSettingsBulkUpsert,
  },
}));

const mockPruneAll = vi.fn();

vi.mock('../data-pruner.service.js', () => ({
  DataPrunerService: { pruneAll: mockPruneAll },
}));

vi.mock('../../lib/db.js', () => ({ db: {} }));
vi.mock('../../lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { PrunerSchedulerService } = await import('../pruner-scheduler.service.js');
const { PRUNER_JOB } = await import('../pruner-schedule.js');
const { inTurn } = await import('../../lib/channel-turns.js');
const { ServiceError } = await import('../../lib/service-error.js');

function okResult<T>(value: T): { ok: true; value: T; error: null } {
  return { ok: true, value, error: null };
}

function errResult(error: Error): { ok: false; value: null; error: Error } {
  return { ok: false, value: null, error };
}

const NOT_FOUND = errResult(new ServiceError('NOT_FOUND', 'Setting not found'));

/** Saved, and nothing can be read after it. */
function mockSavedOnly(): void {
  mockSettingsBulkUpsert.mockImplementation(async (inputs: ReadonlyArray<{ key: string; value: string }>) => {
    mockSettingsGetByKey.mockResolvedValue(errResult(new Error('connection refused')));
    return okResult(inputs.map(({ key, value }) => ({ key, value, revision: 4 })));
  });
}

function mockStored(values: Readonly<Record<string, string | Error>>): void {
  mockSettingsGetByKey.mockImplementation(async (key: string) => {
    const value = values[key];
    if (value === undefined) return NOT_FOUND;
    return value instanceof Error ? errResult(value) : okResult({ value, revision: 3 });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetBoss.mockReturnValue(QUEUE);
  mockSchedule.mockResolvedValue(undefined);
  mockUnschedule.mockResolvedValue(undefined);
  mockSettingsBulkUpsert.mockResolvedValue(okResult([]));
  PrunerSchedulerService._reset();
});

describe('PrunerSchedulerService', () => {
  describe('start', () => {
    it('registers worker and schedules when enabled', async () => {
      mockStored({ 'pruner.enabled': 'true', 'pruner.cron_expression': '0 4 * * *' });

      const result = await PrunerSchedulerService.start();

      expect(result.ok).toBe(true);
      expect(mockWork).toHaveBeenCalledWith('data-pruner-auto', expect.any(Function));
      expect(mockSchedule).toHaveBeenCalledWith('data-pruner-auto', '0 4 * * *', {});
    });

    it('removes a schedule stored earlier when disabled', async () => {
      mockStored({ 'pruner.enabled': 'false', 'pruner.cron_expression': '0 3 * * *' });

      const result = await PrunerSchedulerService.start();

      expect(result.ok).toBe(true);
      expect(mockSchedule).not.toHaveBeenCalled();
      expect(mockUnschedule).toHaveBeenCalledWith('data-pruner-auto');
    });

    it('fails when the schedule of a disabled pruner cannot be removed', async () => {
      mockStored({ 'pruner.enabled': 'false' });
      mockUnschedule.mockRejectedValue(new Error('queue down'));

      const result = await PrunerSchedulerService.start();

      expect(result).toMatchObject({ ok: false, error: { message: 'queue down' } });
    });

    it('lets no change of the schedule in between its read and what it does with it', async () => {
      let read = (): void => undefined;
      mockSettingsGetByKey.mockImplementation(async (key: string) => {
        if (key === 'pruner.enabled') await new Promise<void>((resolve) => { read = resolve; });
        return okResult({ value: key === 'pruner.enabled' ? 'false' : '0 3 * * *' });
      });
      const change = vi.fn(async (): Promise<void> => undefined);
      const started = PrunerSchedulerService.start();
      await vi.waitFor(() => { expect(mockSettingsGetByKey).toHaveBeenCalled(); }, UNIT_WAIT);

      const changed = inTurn(PRUNER_JOB, change);
      await new Promise((resolve) => { setImmediate(resolve); });
      read();
      await Promise.all([started, changed]);

      expect(mockUnschedule.mock.invocationCallOrder[0]).toBeLessThan(change.mock.invocationCallOrder[0]!);
    });

    it('uses default cron when setting is missing', async () => {
      mockStored({ 'pruner.enabled': 'true' });

      await PrunerSchedulerService.start();

      expect(mockSchedule).toHaveBeenCalledWith('data-pruner-auto', '0 3 * * *', {});
    });
  });

  describe('a setting that cannot be read', () => {
    const down = new Error('connection refused');
    const UNREADABLE = [
      ['pruner.enabled', { 'pruner.enabled': down, 'pruner.cron_expression': '0 4 * * *' }],
      ['pruner.cron_expression', { 'pruner.enabled': 'true', 'pruner.cron_expression': down }],
    ] as const;

    it.each(UNREADABLE)('fails the start instead of taking the default of %s, and keeps the worker for a schedule stored earlier', async (_key, values) => {
      mockStored(values);

      const result = await PrunerSchedulerService.start();

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toBe('connection refused');
      expect(mockSchedule).not.toHaveBeenCalled();
      expect(mockUnschedule).not.toHaveBeenCalled();
      expect(mockWork).toHaveBeenCalledTimes(1);
    });

    it.each(UNREADABLE)('fails the status instead of showing the default of %s', async (_key, values) => {
      mockStored(values);

      const result = await PrunerSchedulerService.getStatus();

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toBe('connection refused');
    });

    it('reports a setting that was never stored as disabled at the default time', async () => {
      mockStored({});

      const result = await PrunerSchedulerService.getStatus();

      expect(result).toMatchObject({ ok: true, value: { enabled: false, cronExpression: '0 3 * * *', revisions: { enabled: 0, cronExpression: 0 } } });
    });
  });

  describe('a scheduled run', () => {
    const pruned = { channelsPruned: 1, totalDeleted: 2, failedChannelIds: [], leftoverRowsDeleted: 0, leftoverRowsComplete: true };

    async function run(atTheRun: Readonly<Record<string, string | Error>> = { 'pruner.enabled': 'true' }): Promise<unknown> {
      mockStored({ 'pruner.enabled': 'true' });
      await PrunerSchedulerService.start();
      mockStored(atTheRun);
      await (mockWork.mock.lastCall![1] as () => Promise<void>)();
      mockStored({ 'pruner.enabled': 'true' });
      const status = await PrunerSchedulerService.getStatus();
      return status.ok ? status.value.lastRunResult : null;
    }

    it.each([
      ['off', { 'pruner.enabled': 'false' }],
      ['not set', {}],
    ])('deletes nothing when the pruner is %s by then, and is no run', async (_what, atTheRun) => {
      expect(await run(atTheRun)).toBeNull();
      expect(mockPruneAll).not.toHaveBeenCalled();
    });

    it('deletes nothing and is kept as failed when it cannot be read whether the pruner is on', async () => {
      const logger = (await import('../../lib/logger.js')).default;

      expect(await run({ 'pruner.enabled': new Error('connection refused') })).toMatchObject({ failed: true, totalDeleted: 0 });

      expect(mockPruneAll).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ errMsg: 'connection refused' }), expect.stringContaining('nothing pruned'));
    });

    it('needs nothing but whether the pruner is on', async () => {
      mockPruneAll.mockResolvedValue(okResult(pruned));

      expect(await run({ 'pruner.enabled': 'true', 'pruner.cron_expression': new Error('connection refused') })).toMatchObject({ failed: false, totalDeleted: 2 });
    });

    it('keeps how many messages it deleted', async () => {
      mockPruneAll.mockResolvedValue(okResult(pruned));

      expect(await run()).toMatchObject({ failed: false, channelsPruned: 1, totalDeleted: 2 });
    });

    it('keeps which channels failed', async () => {
      mockPruneAll.mockResolvedValue(okResult({ ...pruned, failedChannelIds: ['c1'] }));

      expect(await run()).toMatchObject({ failed: false, failedChannelIds: ['c1'] });
    });

    it('is kept as failed when nothing could be pruned', async () => {
      mockPruneAll.mockResolvedValue(errResult(new Error('db down')));

      expect(await run()).toMatchObject({ failed: true, totalDeleted: 0 });
    });

    it('is an error in the log when a channel could not be pruned', async () => {
      const logger = (await import('../../lib/logger.js')).default;
      mockPruneAll.mockResolvedValue(okResult({ ...pruned, failedChannelIds: ['c1'] }));

      await run();

      expect(logger.error).toHaveBeenCalledWith({ result: expect.objectContaining({ failedChannelIds: ['c1'] }) as unknown }, expect.stringContaining('not everything'));
    });
  });

  describe('stop', () => {
    it('unschedules the job', async () => {
      const result = await PrunerSchedulerService.stop();

      expect(result.ok).toBe(true);
      expect(mockUnschedule).toHaveBeenCalledWith('data-pruner-auto');
    });
  });

  describe('getStatus', () => {
    it('returns current schedule status', async () => {
      mockStored({ 'pruner.enabled': 'true', 'pruner.cron_expression': '0 5 * * *' });

      const result = await PrunerSchedulerService.getStatus();

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.enabled).toBe(true);
      expect(result.value.cronExpression).toBe('0 5 * * *');
      expect(result.value.lastRunAt).toBeNull();
      expect(result.value.lastRunResult).toBeNull();
    });

    it('returns disabled when setting is false', async () => {
      mockSettingsGetByKey.mockResolvedValue(okResult({ value: 'false' }));

      const result = await PrunerSchedulerService.getStatus();

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.enabled).toBe(false);
    });
  });

  describe('updateSchedule', () => {
    it('saves both settings and answers what was saved, with the revisions', async () => {
      mockStored({ 'pruner.enabled': 'false', 'pruner.cron_expression': '0 4 * * *' });
      mockSavedOnly();
      const result = await PrunerSchedulerService.updateSchedule({
        enabled: true,
        cronExpression: '0 6 * * *',
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.enabled).toBe(true);
      expect(result.value.cronExpression).toBe('0 6 * * *');
      expect(result.value.revisions).toEqual({ enabled: 4, cronExpression: 4 });
      expect(mockSettingsBulkUpsert.mock.calls[0]?.[0]).toMatchObject([
        { key: 'pruner.enabled', value: 'true' },
        { key: 'pruner.cron_expression', value: '0 6 * * *' },
      ]);
    });

    it.each([
      ['the time', { cronExpression: '0 6 * * *', revisions: { cronExpression: 3 } }, { key: 'pruner.cron_expression', value: '0 6 * * *', revision: 3 }, { enabled: true, cronExpression: '0 6 * * *', revisions: { enabled: 3, cronExpression: 4 } }],
      ['whether it is on', { enabled: false, revisions: { enabled: 3 } }, { key: 'pruner.enabled', value: 'false', revision: 3 }, { enabled: false, cronExpression: '0 4 * * *', revisions: { enabled: 4, cronExpression: 3 } }],
    ])('saves only %s, on the version it was read at, when that is all it gets, and answers the other one as stored (#655)', async (_what, change, setting, answer) => {
      mockStored({ 'pruner.enabled': 'true', 'pruner.cron_expression': '0 4 * * *' });
      mockSavedOnly();

      expect(await PrunerSchedulerService.updateSchedule(change)).toMatchObject({ ok: true, value: answer });

      expect(mockSettingsBulkUpsert.mock.calls[0]?.[0]).toEqual([expect.objectContaining(setting)]);
    });

    it('saves nothing when the schedule cannot be read', async () => {
      mockStored({ 'pruner.enabled': new Error('connection refused') });

      expect((await PrunerSchedulerService.updateSchedule({ cronExpression: '0 6 * * *' })).ok).toBe(false);
      expect(mockSettingsBulkUpsert).not.toHaveBeenCalled();
    });

    it('fails when the settings cannot be saved', async () => {
      mockStored({});
      mockSettingsBulkUpsert.mockResolvedValue(errResult(new Error('connection refused')));

      expect(await PrunerSchedulerService.updateSchedule({ enabled: true, cronExpression: '0 6 * * *' })).toMatchObject({ ok: false, error: { message: 'connection refused' } });
    });
  });
});
