import { describe, it, expect, vi, beforeEach } from 'vitest';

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

vi.mock('../../lib/event-emitter.js', () => ({ emitEvent: vi.fn() }));
vi.mock('../../lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { PrunerSchedulerService } = await import('../pruner-scheduler.service.js');
const { ServiceError } = await import('../../lib/service-error.js');

function okResult<T>(value: T): { ok: true; value: T; error: null } {
  return { ok: true, value, error: null };
}

function errResult(error: Error): { ok: false; value: null; error: Error } {
  return { ok: false, value: null, error };
}

const NOT_FOUND = errResult(new ServiceError('NOT_FOUND', 'Setting not found'));

function mockStored(values: Readonly<Record<string, string | Error>>): void {
  mockSettingsGetByKey.mockImplementation(async (key: string) => {
    const value = values[key];
    if (value === undefined) return NOT_FOUND;
    return value instanceof Error ? errResult(value) : okResult({ value });
  });
}

/** As the service does: what is to happen with the save fails the save. */
async function saveWith(_inputs: unknown, _context: unknown, alongside: (tx: unknown) => Promise<void>): Promise<unknown> {
  try {
    await alongside({ execute: vi.fn() });
    return okResult([]);
  } catch (e) {
    return errResult(e as Error);
  }
}

/** The queue writes in the transaction of the save. */
const IN_THE_SAVE = { db: expect.objectContaining({ executeSql: expect.any(Function) as unknown }) as unknown };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetBoss.mockReturnValue(QUEUE);
  mockSchedule.mockResolvedValue(undefined);
  mockUnschedule.mockResolvedValue(undefined);
  mockSettingsBulkUpsert.mockImplementation(saveWith);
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

    it('does not remove the schedule of a pruner that is turned on while it reads that it was off', async () => {
      let read = (): void => undefined;
      mockSettingsGetByKey.mockImplementation(async (key: string) => {
        if (key === 'pruner.enabled') await new Promise<void>((resolve) => { read = resolve; });
        return okResult({ value: key === 'pruner.enabled' ? 'false' : '0 3 * * *' });
      });
      const started = PrunerSchedulerService.start();
      await vi.waitFor(() => { expect(mockSettingsGetByKey).toHaveBeenCalled(); });

      const turnedOn = PrunerSchedulerService.updateSchedule({ enabled: true, cronExpression: '0 3 * * *' });
      await new Promise((resolve) => { setImmediate(resolve); });
      read();
      await Promise.all([started, turnedOn]);

      expect(mockUnschedule.mock.invocationCallOrder[0]).toBeLessThan(mockSchedule.mock.invocationCallOrder[0]!);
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

      expect(result).toMatchObject({ ok: true, value: { enabled: false, cronExpression: '0 3 * * *' } });
    });
  });

  describe('a scheduled run', () => {
    const pruned = { channelsPruned: 1, totalDeleted: 2, failedChannelIds: [], leftoverRowsDeleted: 0, leftoverRowsComplete: true, expiredRecordsDeleted: 5, expiredRecordsComplete: true, expiredRecordsFailed: false };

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

    it('keeps how many messages and expired records it deleted', async () => {
      mockPruneAll.mockResolvedValue(okResult(pruned));

      expect(await run()).toMatchObject({ failed: false, channelsPruned: 1, totalDeleted: 2, expiredRecordsDeleted: 5 });
    });

    it('keeps what it did not get to and what failed', async () => {
      mockPruneAll.mockResolvedValue(okResult({ ...pruned, failedChannelIds: ['c1'], expiredRecordsComplete: false, expiredRecordsFailed: true }));

      expect(await run()).toMatchObject({ failed: false, failedChannelIds: ['c1'], expiredRecordsComplete: false, expiredRecordsFailed: true });
    });

    it('is kept as failed when nothing could be pruned', async () => {
      mockPruneAll.mockResolvedValue(errResult(new Error('db down')));

      expect(await run()).toMatchObject({ failed: true, totalDeleted: 0, expiredRecordsDeleted: 0 });
    });

    it.each([
      ['a channel', { failedChannelIds: ['c1'] }],
      ['the expired records', { expiredRecordsFailed: true }],
    ])('is an error in the log when %s could not be pruned', async (_what, failure) => {
      const logger = (await import('../../lib/logger.js')).default;
      mockPruneAll.mockResolvedValue(okResult({ ...pruned, ...failure }));

      await run();

      expect(logger.error).toHaveBeenCalledWith({ result: expect.objectContaining(failure) as unknown }, expect.stringContaining('not everything'));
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
    it('persists settings and reschedules', async () => {
      const result = await PrunerSchedulerService.updateSchedule({
        enabled: true,
        cronExpression: '0 6 * * *',
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.enabled).toBe(true);
      expect(result.value.cronExpression).toBe('0 6 * * *');
      expect(mockSettingsBulkUpsert.mock.calls[0]?.[0]).toMatchObject([
        { key: 'pruner.enabled', value: 'true' },
        { key: 'pruner.cron_expression', value: '0 6 * * *' },
      ]);
      expect(mockSchedule).toHaveBeenCalledWith('data-pruner-auto', '0 6 * * *', {}, IN_THE_SAVE);
    });

    it.each([
      ['turned on', true, mockSchedule],
      ['turned off', false, mockUnschedule],
    ])('fails as a whole when the queue refuses that the pruner is %s', async (_what, enabled, refused) => {
      refused.mockRejectedValue(new Error('queue down'));
      const { emitEvent } = await import('../../lib/event-emitter.js');

      const result = await PrunerSchedulerService.updateSchedule({ enabled, cronExpression: '0 6 * * *' });

      expect(result).toMatchObject({ ok: false, error: { message: 'queue down' } });
      expect(emitEvent).not.toHaveBeenCalled();
    });

    it('refuses to turn the pruner on while there is no job queue to start it, and saves nothing', async () => {
      mockGetBoss.mockReturnValue(null);

      const result = await PrunerSchedulerService.updateSchedule({ enabled: true, cronExpression: '0 6 * * *' });

      expect(result).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
      expect(mockSettingsBulkUpsert).not.toHaveBeenCalled();
    });

    it('turns the pruner off also while there is no job queue', async () => {
      mockGetBoss.mockReturnValue(null);

      const result = await PrunerSchedulerService.updateSchedule({ enabled: false, cronExpression: '0 6 * * *' });

      expect(result).toMatchObject({ ok: true, value: { enabled: false } });
      expect(mockSettingsBulkUpsert.mock.calls[0]?.[0]).toMatchObject([{ key: 'pruner.enabled', value: 'false' }, { value: '0 6 * * *' }]);
    });

    it('leaves the schedule alone and fails when the settings cannot be saved', async () => {
      mockSettingsBulkUpsert.mockResolvedValue(errResult(new Error('connection refused')));
      const { emitEvent } = await import('../../lib/event-emitter.js');

      const result = await PrunerSchedulerService.updateSchedule({ enabled: true, cronExpression: '0 6 * * *' });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toBe('connection refused');
      expect(mockUnschedule).not.toHaveBeenCalled();
      expect(mockSchedule).not.toHaveBeenCalled();
      expect(emitEvent).not.toHaveBeenCalled();
    });

    it('unschedules when disabled', async () => {
      const result = await PrunerSchedulerService.updateSchedule({
        enabled: false,
        cronExpression: '0 3 * * *',
      });

      expect(result.ok).toBe(true);
      expect(mockUnschedule).toHaveBeenCalledWith('data-pruner-auto', '', IN_THE_SAVE);
      expect(mockSchedule).not.toHaveBeenCalled();
    });

    it('emits schedule update event', async () => {
      const { emitEvent } = await import('../../lib/event-emitter.js');

      await PrunerSchedulerService.updateSchedule({
        enabled: true,
        cronExpression: '0 3 * * *',
      });

      expect(emitEvent).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'DATA_PRUNER_SCHEDULE_UPDATED' }),
      );
    });
  });
});
