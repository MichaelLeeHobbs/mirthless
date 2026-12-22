import { beforeEach, describe, expect, it, vi } from 'vitest';

const queue = { schedule: vi.fn(), unschedule: vi.fn() };
const getBoss = vi.hoisted(() => vi.fn());
vi.mock('../../lib/queue.js', async (original) => ({ ...await original<object>(), getBoss }));

/** The stored settings, and what a transaction makes of them: kept only when it succeeds. */
let stored: Record<string, string | null>;
vi.mock('../../lib/db.js', () => ({
  db: {
    transaction: async (run: (tx: unknown) => Promise<unknown>): Promise<unknown> => {
      const rows = { ...stored };
      const tx = {
        rows,
        execute: vi.fn(),
        select: () => ({ from: () => ({ where: () => Promise.resolve(Object.entries(rows).map(([key, value]) => ({ key, value }))) }) }),
      };
      const result = await run(tx);
      stored = rows;
      return result;
    },
  },
}));

const { changeSettings, PRUNER_JOB } = await import('../pruner-schedule.js');
const { inTurn } = await import('../../lib/channel-turns.js');

/** The queue writes in the transaction of the save. */
const IN_THE_SAVE = { db: expect.objectContaining({ executeSql: expect.any(Function) as unknown }) as unknown };
const TIME = '0 4 * * *';

function save(values: Readonly<Record<string, string | null>>): ReturnType<typeof changeSettings<string>> {
  return changeSettings(Object.keys(values), async (tx) => {
    Object.assign((tx as unknown as { rows: object }).rows, values);
    return Promise.resolve('saved');
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  getBoss.mockReturnValue(queue);
  stored = { 'pruner.enabled': 'true', 'pruner.cron_expression': TIME };
});

describe('changeSettings', () => {
  it('leaves the schedule alone for other settings', async () => {
    expect(await save({ 'general.server_name': 'a' })).toEqual({ value: 'saved', schedule: null });

    expect(stored).toMatchObject({ 'general.server_name': 'a' });
    expect(getBoss).not.toHaveBeenCalled();
  });

  it.each([
    ['a new time', { 'pruner.cron_expression': '0 6 * * *' }, '0 6 * * *'],
    ['a time that is no longer set', { 'pruner.cron_expression': null }, '0 3 * * *'],
    ['the pruner turned on', { 'pruner.enabled': 'true' }, TIME],
  ])('schedules %s in the same transaction', async (_what, change, cronExpression) => {
    expect(await save(change)).toEqual({ value: 'saved', schedule: { enabled: true, cronExpression } });

    expect(queue.schedule).toHaveBeenCalledExactlyOnceWith(PRUNER_JOB, cronExpression, {}, IN_THE_SAVE);
    expect(queue.unschedule).not.toHaveBeenCalled();
  });

  it.each(['false', null, ''])('removes the schedule in the same transaction when whether it is on is %j', async (value) => {
    expect((await save({ 'pruner.enabled': value })).schedule).toEqual({ enabled: false, cronExpression: TIME });

    expect(queue.unschedule).toHaveBeenCalledExactlyOnceWith(PRUNER_JOB, '', IN_THE_SAVE);
    expect(queue.schedule).not.toHaveBeenCalled();
  });

  it.each([
    ['is no cron expression', 'at night'],
    ['is empty', ''],
    ['has a minute 99', '99 3 * * *'],
    ['is a rule that has ended', 'FREQ=DAILY;UNTIL=20200101T000000Z'],
  ])('refuses a time that %s, also while the pruner is off or no queue runs, and saves nothing', async (_what, time) => {
    for (const [enabled, boss] of [['true', queue], ['false', queue], ['false', null]] as const) {
      stored = { 'pruner.enabled': enabled, 'pruner.cron_expression': TIME };
      getBoss.mockReturnValue(boss);

      await expect(save({ 'pruner.cron_expression': time })).rejects.toMatchObject({
        code: 'INVALID_INPUT', message: expect.stringMatching(/^cronExpression \(the setting pruner\.cron_expression\) is /) as unknown,
      });

      expect(stored).toEqual({ 'pruner.enabled': enabled, 'pruner.cron_expression': TIME });
    }
    expect(queue.schedule).not.toHaveBeenCalled();
    expect(queue.unschedule).not.toHaveBeenCalled();
  });

  it('turns the pruner off with an unusable time that was stored earlier, and not on again', async () => {
    stored = { 'pruner.enabled': 'true', 'pruner.cron_expression': 'at night' };

    await save({ 'pruner.enabled': 'false', 'pruner.cron_expression': 'at night' });
    expect(queue.unschedule).toHaveBeenCalledTimes(1);

    await expect(save({ 'pruner.enabled': 'true' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(stored).toMatchObject({ 'pruner.enabled': 'false' });
  });

  it.each([
    ['another time', { 'pruner.cron_expression': '0 6 * * *' }, 'schedule'],
    ['turning it off', { 'pruner.enabled': 'false' }, 'unschedule'],
  ] as const)('saves nothing when the queue refuses %s', async (_what, change, refused) => {
    const before = { ...stored };
    queue[refused].mockRejectedValue(new Error('queue down'));

    await expect(save(change)).rejects.toThrow('queue down');

    expect(stored).toEqual(before);
  });

  it('refuses to turn the pruner on while there is no job queue to start it, and saves nothing', async () => {
    stored = { 'pruner.enabled': 'false' };
    getBoss.mockReturnValue(null);

    await expect(save({ 'pruner.enabled': 'true' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });

    expect(stored).toEqual({ 'pruner.enabled': 'false' });
  });

  it('turns the pruner off, and changes the time of one that is off, also while there is no job queue', async () => {
    getBoss.mockReturnValue(null);

    await save({ 'pruner.enabled': 'false' });
    await save({ 'pruner.cron_expression': '0 6 * * *' });

    expect(stored).toEqual({ 'pruner.enabled': 'false', 'pruner.cron_expression': '0 6 * * *' });
  });

  it('waits for the start of the scheduler, which would undo it with what it read before', async () => {
    let started = (): void => undefined;
    const start = inTurn(PRUNER_JOB, () => new Promise<void>((resolve) => { started = resolve; }));

    const saved = save({ 'pruner.cron_expression': '0 6 * * *' });
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(queue.schedule).not.toHaveBeenCalled();
    started();
    await Promise.all([start, saved]);

    expect(queue.schedule).toHaveBeenCalledTimes(1);
  });
});
