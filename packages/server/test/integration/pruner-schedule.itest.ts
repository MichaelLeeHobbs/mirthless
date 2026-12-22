import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiCall, closeServer, describeIntegration, listen, loadServerModules, unwrap, userWithRole, WAIT, type ServerModules, type TestUser } from './_setup.js';

const JOB = 'data-pruner-auto';
/** Not due while the suite runs. */
const YEARLY = '0 3 1 1 *';
const MONTHLY = '0 3 1 * *';
const KEYS = ['pruner.enabled', 'pruner.cron_expression'];
const EMPTY_BACKUP = {
  version: 1, channels: [], codeTemplateLibraries: [], codeTemplates: [], alerts: [], users: [], resources: [], channelGroups: [], tags: [],
  channelDependencies: [], configMap: [], globalMap: [], groupMemberships: [], tagAssignments: [],
  globalScripts: { deploy: '', undeploy: '', preprocessor: '', postprocessor: '' },
};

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

  describe('over the API', () => {
    let admin: TestUser;
    let server: Server;
    let base: string;

    beforeAll(async () => {
      process.env['API_RATE_LIMIT_MAX'] = '1000000';
      admin = await userWithRole(mods.pool, 'admin', null);
      ({ server, base } = await listen((await import('../../src/app.js')).default));
    });

    afterAll(async () => {
      await closeServer(server);
      await mods.pool.query('DELETE FROM users WHERE id = $1', [admin.id]);
    });

    const call = (method: string, path: string, body?: unknown, as = admin): ReturnType<typeof apiCall> => apiCall(base, as.token, method, path, body);
    const setting = (key: string, value: string | null): Record<string, unknown> => ({ key, value, type: key === 'pruner.enabled' ? 'boolean' : 'string', description: null, category: 'pruner' });
    const ON = setting('pruner.enabled', 'true');
    const OFF = setting('pruner.enabled', 'false');
    const TIME = setting('pruner.cron_expression', MONTHLY);
    const BAD_TIME = setting('pruner.cron_expression', 'at night');

    const saveOne = (item: Record<string, unknown>): ReturnType<typeof apiCall> => call('PUT', `/settings/${String(item['key'])}`, item);
    const saveBulk = (...settings: readonly Record<string, unknown>[]): ReturnType<typeof apiCall> => call('PUT', '/settings/bulk', { settings });
    const backupOf = (settings: readonly Record<string, unknown>[]): Record<string, unknown> => ({
      collisionMode: 'OVERWRITE',
      backup: { ...EMPTY_BACKUP, exportedAt: new Date().toISOString(), settings },
    });

    interface Restored { readonly sections: ReadonlyArray<{ readonly section: string; readonly created: number; readonly updated: number; readonly errors: readonly string[] }> }

    async function restore(...settings: readonly Record<string, unknown>[]): Promise<Restored['sections'][number]> {
      const answer = await call('POST', '/system/backup', backupOf(settings));
      expect(answer.status).toBe(200);
      return (answer.json.data as Restored).sections.find((s) => s.section === 'settings')!;
    }

    it.each([
      ['one setting', () => saveOne(TIME)],
      ['several at once', () => saveBulk(ON, TIME)],
    ])('follows a time saved as %s', async (_what, save) => {
      expect((await save()).status).toBe(200);
      expect(await scheduled()).toEqual([MONTHLY]);
    });

    it('is made and removed by the setting alone', async () => {
      expect((await saveOne(OFF)).status).toBe(200);
      expect(await scheduled()).toEqual([]);

      expect((await saveOne(ON)).status).toBe(200);
      expect(await scheduled()).toEqual([YEARLY]);
    });

    it.each([
      ['pruner.enabled', []],
      ['pruner.cron_expression', ['0 3 * * *']],
    ])('follows the default once %s is deleted', async (key, left) => {
      expect((await call('DELETE', `/settings/${key}`)).status).toBe(204);
      expect(await scheduled()).toEqual(left);
    });

    it.each([
      ['one setting', () => saveOne(TIME)],
      ['several at once', () => saveBulk(OFF, TIME, setting('itest.pruner', 'x'))],
      ['a deleted one', () => call('DELETE', '/settings/pruner.enabled')],
    ])('and every setting stay as they were when the queue refuses %s', async (_what, change) => {
      await refuseSchedules();

      expect((await change()).status).toBe(500);

      expect(await saved()).toEqual(['true', YEARLY]);
      expect(await scheduled()).toEqual([YEARLY]);
      expect((await mods.pool.query("SELECT 1 FROM system_settings WHERE key = 'itest.pruner'")).rows).toEqual([]);
    });

    it('follows a restored backup, whichever of the two it holds first', async () => {
      await saveBulk(OFF);

      expect(await restore(ON, TIME)).toMatchObject({ updated: 2, errors: [] });
      expect(await scheduled()).toEqual([MONTHLY]);

      expect(await restore(setting('pruner.cron_expression', YEARLY), OFF)).toMatchObject({ updated: 2, errors: [] });
      expect(await scheduled()).toEqual([]);
      expect(await saved()).toEqual(['false', YEARLY]);
    });

    it('follows the default once a backup holds no time', async () => {
      expect(await restore(setting('pruner.cron_expression', null))).toMatchObject({ updated: 1, errors: [] });

      expect(await saved()).toEqual(['true', null]);
      expect(await scheduled()).toEqual(['0 3 * * *']);
    });

    it('keeps its time when the one of a backup is unusable, which the restore says, and the other settings are restored', async () => {
      try {
        const restored = await restore(BAD_TIME, setting('itest.pruner', 'x'), ON);

        expect(restored).toMatchObject({ created: 1, updated: 1, errors: [expect.stringMatching(/^Settings "pruner\.cron_expression": .*at night/)] });
        expect(await saved()).toEqual(['true', YEARLY]);
        expect(await scheduled()).toEqual([YEARLY]);
      } finally {
        await mods.pool.query("DELETE FROM system_settings WHERE key = 'itest.pruner'");
      }
    });

    it.each([
      ['the schedule route', () => call('PUT', '/admin/prune/schedule', { enabled: true, cronExpression: 'at night' })],
      ['the schedule route while it turns the pruner off', () => call('PUT', '/admin/prune/schedule', { enabled: false, cronExpression: 'at night' })],
      ['one setting', () => saveOne(BAD_TIME)],
      ['several at once', () => saveBulk(OFF, BAD_TIME)],
    ])('is not changed by a time that is no cron expression through %s, answered 400 with the name of the field', async (_what, save) => {
      const answer = await save();

      expect(answer.status).toBe(400);
      expect(answer.json.error).toMatchObject({ code: 'INVALID_INPUT', message: expect.stringMatching(/cronExpression.*pruner\.cron_expression/) as unknown });
      expect(await saved()).toEqual(['true', YEARLY]);
      expect(await scheduled()).toEqual([YEARLY]);
    });

    it.each([
      ['the schedule route', () => call('PUT', '/admin/prune/schedule', { enabled: false, cronExpression: 'at night' })],
      ['the setting', () => saveOne(OFF)],
    ])('is removed through %s also when the time stored earlier is unusable, and cannot be turned on with it', async (_what, turnOff) => {
      await mods.pool.query("UPDATE system_settings SET value = 'at night' WHERE key = 'pruner.cron_expression'");

      expect((await turnOff()).status).toBe(200);
      expect(await scheduled()).toEqual([]);

      expect((await saveOne(ON)).status).toBe(400);
      expect(await saved()).toEqual(['false', 'at night']);
    });

    it.each([
      ['the schedule route', 'PUT', '/admin/prune/schedule', { enabled: true, cronExpression: MONTHLY }],
      ['the settings', 'PUT', '/settings/bulk', { settings: [ON, TIME] }],
      ['a restored backup', 'POST', '/system/backup', backupOf([TIME])],
    ])('leaves two events that name who changed it through %s, and from where', async (_what, method, path, body) => {
      const who = await userWithRole(mods.pool, 'admin', null);

      try {
        expect((await call(method, path, body, who)).status).toBe(200);

        const events = async (): Promise<unknown> => (await mods.pool.query(
          'SELECT DISTINCT name, attributes FROM events WHERE user_id = $1 AND ip_address IS NOT NULL AND name = ANY($2)', [who.id, ['SETTINGS_CHANGED', 'DATA_PRUNER_SCHEDULE_UPDATED']],
        )).rows;
        await expect.poll(events, WAIT).toEqual(expect.arrayContaining([
          expect.objectContaining({ name: 'DATA_PRUNER_SCHEDULE_UPDATED', attributes: { enabled: true, cronExpression: MONTHLY } }),
          expect.objectContaining({ name: 'SETTINGS_CHANGED' }),
        ]));
      } finally {
        await mods.pool.query('DELETE FROM users WHERE id = $1', [who.id]);
      }
    });
  });
});
