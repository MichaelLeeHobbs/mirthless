import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { describeIntegration, loadServerModules, unwrap, WAIT, type ServerModules } from './_setup.js';

const JOB = 'data-pruner-auto';
/** Not due while the suite runs. */
const YEARLY = '0 3 1 1 *';
const MONTHLY = '0 3 1 * *';
const KEYS = ['pruner.enabled', 'pruner.cron_expression'];

describeIntegration('the schedule of the data pruner (real Postgres and job queue)', () => {
  let mods: ServerModules;
  let scheduler: typeof import('../../src/services/pruner-scheduler.service.js').PrunerSchedulerService;
  let queue: typeof import('../../src/lib/queue.js');
  let before: ReadonlyArray<{ readonly key: string; readonly value: string | null }> = [];

  const scheduled = async (): Promise<readonly string[]> => (
    await mods.pool.query<{ cron: string }>('SELECT cron FROM pgboss.schedule WHERE name = $1', [JOB])
  ).rows.map((r) => r.cron);

  const saved = async (): Promise<readonly (string | null)[]> => {
    const { rows } = await mods.pool.query<{ key: string; value: string | null }>('SELECT key, value FROM system_settings WHERE key = ANY($1)', [KEYS]);
    return KEYS.map((key) => rows.find((r) => r.key === key)?.value ?? null);
  };

  /** The database refuses each write of a schedule from here on, as when it fails in between. */
  async function refuseSchedules(): Promise<void> {
    await mods.pool.query(`CREATE FUNCTION pgboss.itest_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'schedule refused'; END $$`);
    await mods.pool.query('CREATE TRIGGER itest_refuse BEFORE INSERT OR UPDATE OR DELETE ON pgboss.schedule FOR EACH ROW EXECUTE FUNCTION pgboss.itest_refuse()');
  }
  const allowSchedules = async (): Promise<void> => { await mods.pool.query('DROP FUNCTION IF EXISTS pgboss.itest_refuse() CASCADE'); };

  beforeAll(async () => {
    mods = await loadServerModules();
    queue = await import('../../src/lib/queue.js');
    ({ PrunerSchedulerService: scheduler } = await import('../../src/services/pruner-scheduler.service.js'));
    before = (await mods.pool.query<{ key: string; value: string | null }>('SELECT key, value FROM system_settings WHERE key = ANY($1)', [KEYS])).rows;
    await queue.startQueue();
    unwrap(await scheduler.start());
  });

  beforeEach(async () => {
    unwrap(await scheduler.updateSchedule({ enabled: true, cronExpression: YEARLY }));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await allowSchedules();
  });

  afterAll(async () => {
    if (!mods) return;
    await scheduler?.stop();
    await queue?.stopQueue();
    await mods.pool.query('DELETE FROM system_settings WHERE key = ANY($1) AND NOT key = ANY($2)', [KEYS, before.map((s) => s.key)]);
    for (const { key, value } of before) await mods.pool.query('UPDATE system_settings SET value = $2 WHERE key = $1', [key, value]);
    await mods.pool.end();
  });

  it('is stored with the settings, changed in place, and removed when the pruner is turned off', async () => {
    expect(await scheduled()).toEqual([YEARLY]);

    unwrap(await scheduler.updateSchedule({ enabled: true, cronExpression: MONTHLY }));
    expect(await scheduled()).toEqual([MONTHLY]);
    expect(await saved()).toEqual(['true', MONTHLY]);

    unwrap(await scheduler.updateSchedule({ enabled: false, cronExpression: MONTHLY }));
    expect(await scheduled()).toEqual([]);
    expect(await saved()).toEqual(['false', MONTHLY]);
  });

  it.each([
    ['turning it off', { enabled: false, cronExpression: YEARLY }],
    ['another time', { enabled: true, cronExpression: MONTHLY }],
  ])('and the settings stay as they were when the queue refuses %s', async (_what, change) => {
    await refuseSchedules();

    expect((await scheduler.updateSchedule(change)).ok).toBe(false);

    expect(await saved()).toEqual(['true', YEARLY]);
    expect(await scheduled()).toEqual([YEARLY]);
  });

  it('and the settings stay as they were when the time is no cron expression', async () => {
    expect((await scheduler.updateSchedule({ enabled: true, cronExpression: 'at night' })).ok).toBe(false);

    expect(await saved()).toEqual(['true', YEARLY]);
    expect(await scheduled()).toEqual([YEARLY]);
  });

  it('is removed at the start of a server whose pruner is off', async () => {
    await mods.pool.query("UPDATE system_settings SET value = 'false' WHERE key = 'pruner.enabled'");
    expect(await scheduled()).toEqual([YEARLY]);

    unwrap(await scheduler.start());

    expect(await scheduled()).toEqual([]);
  });

  it.each([
    ['prunes while the pruner is on', 'true', 1],
    ['prunes nothing once it is off, also from a schedule that is still there', 'false', 0],
  ])('a job of it %s', async (_what, enabled, runs) => {
    const pruned = { channelsPruned: 0, totalDeleted: 0, failedChannelIds: [], leftoverRowsDeleted: 0, leftoverRowsComplete: true, expiredRecordsDeleted: 0, expiredRecordsComplete: true, expiredRecordsFailed: false };
    const pruneAll = vi.spyOn(mods.DataPrunerService, 'pruneAll').mockResolvedValue({ ok: true, value: pruned, error: null });
    await mods.pool.query("UPDATE system_settings SET value = $1 WHERE key = 'pruner.enabled'", [enabled]);

    const id = await queue.getBoss()!.send(JOB, {});

    await expect.poll(async () => (await mods.pool.query<{ state: string }>('SELECT state FROM pgboss.job WHERE id = $1', [id])).rows[0]?.state, WAIT).toBe('completed');
    expect(pruneAll).toHaveBeenCalledTimes(runs);
  });
});
