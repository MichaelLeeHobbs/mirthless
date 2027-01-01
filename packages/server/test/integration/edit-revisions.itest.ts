// Two edits of the same global script, collection, record, role or setting: the second is refused, not written over the first (#632, #655, D-442, D-444, D-697).

import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { UpdateGlobalScriptsInput } from '@galvanigraph/core-models';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CA_PEM, CERT_FOR_ANOTHER_ADDRESS } from '../../../connectors/src/__fixtures__/named-certs.js';
import { apiCall, closeServer, describeIntegration, heldTransactions, issueKey, listen, loadServerModules, unwrap, userWithRole, WAIT, waitForBlocked, type ServerModules, type TestUser } from './_setup.js';

const PAGE = { page: 1, pageSize: 25, sort: 'createdAt', order: 'desc' } as const;

interface Scripts {
  readonly deploy: string;
  readonly undeploy: string;
  readonly revisions: { readonly deploy: number; readonly undeploy: number };
}

describeIntegration('Edits of something that was changed since it was read (real Postgres)', () => {
  let mods: ServerModules;
  let server: Server;
  let base: string;
  let admin: TestUser;
  const collections: string[] = [];
  const roles: string[] = [];

  beforeAll(async () => {
    process.env['API_RATE_LIMIT_MAX'] = '1000000';
    process.env['API_KEY_RATE_LIMIT_MAX'] = '1000000';
    mods = await loadServerModules();
    admin = await userWithRole(mods.pool, 'admin', null);
    ({ server, base } = await listen((await import('../../src/app.js')).default));
  });

  afterEach(async () => {
    await mods.pool.query('DELETE FROM collections WHERE id = ANY($1::uuid[])', [collections.splice(0)]);
    await mods.pool.query('DELETE FROM roles WHERE id = ANY($1::uuid[])', [roles.splice(0)]);
  });

  afterAll(async () => {
    await closeServer(server);
    await mods.pool.query('DELETE FROM users WHERE id IN (SELECT user_id FROM api_keys WHERE issued_by = $1)', [admin.id]);
    await mods.pool.query('DELETE FROM roles WHERE key_role AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.role_id = roles.id)');
    await mods.pool.query('DELETE FROM users WHERE id = $1', [admin.id]);
    await mods.pool.end();
  });

  const call = <T>(method: string, path: string, body?: unknown, token = admin.token): ReturnType<typeof apiCall<T>> => apiCall<T>(base, token, method, path, body);

  describe('a global script', () => {
    let stored: { rows: Record<string, unknown>[] };

    beforeAll(async () => {
      stored = await mods.pool.query('SELECT script_type, script, language, revision FROM global_scripts');
    });

    // The scripts are server-wide: every other suite deploys with them.
    afterEach(async () => {
      await mods.pool.query('DELETE FROM global_scripts');
      for (const r of stored.rows) {
        await mods.pool.query('INSERT INTO global_scripts (script_type, script, language, revision) VALUES ($1, $2, $3, $4)', [r['script_type'], r['script'], r['language'], r['revision']]);
      }
    });

    const read = async (): Promise<Scripts> => (await call<Scripts>('GET', '/global-scripts')).json.data!;
    const save = (input: UpdateGlobalScriptsInput): ReturnType<typeof apiCall<Scripts>> => call<Scripts>('PUT', '/global-scripts', { languages: { deploy: 'JAVASCRIPT' }, ...input });

    it.each([['was never saved', false], ['was saved before', true]])('that %s takes one of two saves on the same version', async (_what, savedBefore) => {
      await mods.pool.query('DELETE FROM global_scripts');
      if (savedBefore) expect((await save({ deploy: '// first', revisions: { deploy: 0 } })).status).toBe(200);
      const { revisions } = await read();
      expect(revisions.deploy).toBe(savedBefore ? 1 : 0);

      const answers = await Promise.all(['// one', '// two'].map((deploy) => save({ deploy, revisions })));

      expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
      const won = answers.find((a) => a.status === 200)!.json.data!;
      expect(await read()).toMatchObject({ deploy: won.deploy, revisions: { deploy: revisions.deploy + 1 } });
      expect(answers.find((a) => a.status === 409)!.json.error).toEqual({ code: 'CONFLICT', message: 'The global deploy script has been modified by another user' });
    });

    it('that conflicts leaves the others in the same save as they were', async () => {
      const { revisions, deploy } = await read();
      const theirs = await save({ languages: {}, undeploy: '// theirs', revisions });
      expect(theirs.status).toBe(200);

      expect((await save({ deploy: '// mine', undeploy: '// mine', revisions })).status).toBe(409);

      expect(await read()).toMatchObject({ deploy, undeploy: '// theirs' });
    });

    it('does not stand in the way of a save of another one', async () => {
      const { revisions } = await read();
      expect((await save({ languages: {}, undeploy: '// theirs', revisions: { undeploy: revisions.undeploy } })).status).toBe(200);

      expect((await save({ deploy: '// mine', revisions: { deploy: revisions.deploy } })).status).toBe(200);
      expect(await read()).toMatchObject({ deploy: '// mine', undeploy: '// theirs' });
    });

    it('sent without its revision is refused', async () => {
      expect((await save({ deploy: '// mine' })).status).toBe(400);
    });

    it('is replaced by a restore whatever its revision, and a backup holds none', async () => {
      const { ServerBackupService } = await import('../../src/services/server-backup.service.js');
      const { backup } = unwrap(await ServerBackupService.exportBackup('Integration test'));
      expect(backup.globalScripts).not.toHaveProperty('revisions');
      const { revisions } = await read();
      expect((await save({ deploy: '// after the backup', revisions })).status).toBe(200);

      const restored = unwrap(await ServerBackupService.restoreBackup({
        ...backup, channels: [], codeTemplateLibraries: [], codeTemplates: [], alerts: [], users: [], settings: [], resources: [], channelGroups: [], tags: [], globalMap: [], configMap: [],
        groupMemberships: [], tagAssignments: [], channelDependencies: [],
      }, 'SKIP'));

      expect(restored.sections.find((s) => s.section === 'globalScripts')?.errors).toEqual([]);
      expect((await read()).deploy).toBe(backup.globalScripts.deploy);
    });
  });

  async function collection(): Promise<{ readonly id: string; readonly name: string }> {
    const name = `itest-revision-${randomUUID()}`;
    const { id } = unwrap(await mods.CollectionService.create({ name, description: '', indexedFields: ['mrn'], defaultTtlSeconds: null }));
    collections.push(id);
    return { id, name };
  }

  it('takes one of two saves of a collection on the same version', async () => {
    const { id } = await collection();

    const answers = await Promise.all(['one', 'two'].map((description) => call<{ description: string; revision: number }>('PUT', `/collections/${id}`, { description, revision: 1 })));

    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    const won = answers.find((a) => a.status === 200)!.json.data!;
    expect(won.revision).toBe(2);
    expect(unwrap(await mods.CollectionService.getById(id))).toMatchObject({ description: won.description, revision: 2 });
    expect(answers.find((a) => a.status === 409)!.json.error).toEqual({ code: 'CONFLICT', message: 'Collection has been modified by another user' });
  });

  describe('a role', () => {
    interface Role { readonly id: string; readonly description: string; readonly permissions: readonly string[]; readonly revision: number }

    async function role(): Promise<string> {
      const created = await call<Role>('POST', '/roles', { name: `itest-revision-${randomUUID()}`, permissions: ['channels:read'] });
      expect(created.json.data?.revision).toBe(1);
      roles.push(created.json.data!.id);
      return `/roles/${created.json.data!.id}`;
    }

    it('takes one of two edits of its permissions on the same version, and keeps those of the one it took', async () => {
      const path = await role();

      const answers = await Promise.all(['messages:read', 'channels:write'].map((p) => call<Role>('PUT', path, { permissions: ['channels:read', p], revision: 1 })));

      expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
      const won = answers.find((a) => a.status === 200)!.json.data!;
      expect(won.revision).toBe(2);
      expect((await call<Role>('GET', path)).json.data).toMatchObject({ permissions: won.permissions, revision: 2 });
      expect(answers.find((a) => a.status === 409)!.json.error).toEqual({ code: 'CONFLICT', message: 'Role has been modified by another user' });
    });

    it('says to someone who may not manage its holders that they may not, not that it was changed', async () => {
      const path = await role();
      const editorRole = await call<Role>('POST', '/roles', { name: `itest-revision-${randomUUID()}`, permissions: ['roles:read', 'roles:write'] });
      roles.push(editorRole.json.data!.id);
      const editor = await userWithRole(mods.pool, null, null);
      const holder = await userWithRole(mods.pool, null, null);
      try {
        for (const [user, id] of [[editor.id, editorRole.json.data!.id], [holder.id, path.replace('/roles/', '')]]) {
          await mods.pool.query('INSERT INTO assignments (user_id, role_id, all_channels) VALUES ($1, $2, true)', [user, id]);
        }

        expect((await call('PUT', path, { description: 'mine', revision: 9 }, editor.token)).status).toBe(403);
        expect((await call('PUT', path, { description: 'mine', revision: 9 })).status).toBe(409);
      } finally {
        await mods.pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[editor.id, holder.id]]);
      }
    });

    it('is written over whatever is stored by an edit without a revision, which raises it', async () => {
      const path = await role();
      expect((await call('PUT', path, { description: 'theirs', revision: 1 })).status).toBe(200);

      expect((await call<Role>('PUT', path, { description: 'mine' })).json.data).toMatchObject({ description: 'mine', revision: 3 });
    });
  });

  describe('a setting', () => {
    interface Setting { readonly key: string; readonly value: string | null; readonly revision: number }
    const ONE = 'itest.revision.one';
    const TWO = 'itest.revision.two';
    const SMTP = ['smtp.host', 'smtp.ca_cert_id', 'smtp.auth_pass'];
    const PRUNER = ['pruner.enabled', 'pruner.cron_expression'];
    const LOCK = "SELECT pg_advisory_xact_lock(hashtext('settings'))";
    const held = heldTransactions(() => mods.pool);
    let kept: Array<Record<string, unknown>>;

    beforeAll(async () => {
      kept = (await mods.pool.query<Record<string, unknown>>('SELECT key, value, type, description, category, revision FROM system_settings WHERE key = ANY($1)', [[...SMTP, ...PRUNER]])).rows;
    });

    // The settings are server-wide.
    afterEach(async () => {
      await held.endAll();
      await mods.pool.query('DELETE FROM system_settings WHERE key = ANY($1)', [[ONE, TWO, ...SMTP, ...PRUNER]]);
      for (const s of kept) {
        await mods.pool.query('INSERT INTO system_settings (key, value, type, description, category, revision) VALUES ($1, $2, $3, $4, $5, $6)', [s['key'], s['value'], s['type'], s['description'], s['category'], s['revision']]);
      }
    });

    const save = (key: string, value: string, revision?: number): ReturnType<typeof apiCall<Setting>> => call<Setting>('PUT', `/settings/${key}`, { key, value, revision });
    const saveAll = (...settings: ReadonlyArray<Partial<Setting>>): ReturnType<typeof apiCall<Setting[]>> => call<Setting[]>('PUT', '/settings/bulk', { settings });
    const read = async (key: string): Promise<Setting | undefined> => (await call<Setting[]>('GET', '/settings')).json.data!.find((s) => s.key === key);
    const conflict = (key: string): unknown => ({ code: 'CONFLICT', message: `Setting "${key}" has been modified by another user` });

    /** Both have begun before either is checked. */
    async function atOnce<T>(...saves: ReadonlyArray<() => Promise<T>>): Promise<T[]> {
      const holder = await held.hold(LOCK);
      const answers = Promise.all(saves.map((run) => run()));
      await waitForBlocked(mods.pool, LOCK, WAIT.timeout, saves.length);
      await held.end(holder, 'COMMIT');
      return answers;
    }

    it.each([['is not stored yet', 0], ['is stored', 1]])('that %s takes one of two saves on the same version', async (_what, revision) => {
      if (revision === 1) expect((await save(ONE, 'first', 0)).json.data).toMatchObject({ revision: 1 });

      const answers = await atOnce(...['a', 'b'].map((value) => () => save(ONE, value, revision)));

      expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
      const won = answers.find((a) => a.status === 200)!.json.data!;
      expect(won.revision).toBe(revision + 1);
      expect(await read(ONE)).toMatchObject({ value: won.value, revision: won.revision });
      expect(answers.find((a) => a.status === 409)!.json.error).toEqual(conflict(ONE));
    });

    it('that conflicts leaves the others of a bulk save as they were, and is named', async () => {
      await saveAll({ key: ONE, value: 'one' }, { key: TWO, value: 'two' });
      expect((await save(TWO, 'theirs', 1)).status).toBe(200);

      const answer = await saveAll({ key: ONE, value: 'mine', revision: 1 }, { key: TWO, value: 'mine', revision: 1 });

      expect(answer.status).toBe(409);
      expect(answer.json.error).toEqual(conflict(TWO));
      expect(await read(ONE)).toMatchObject({ value: 'one', revision: 1 });
      expect(await read(TWO)).toMatchObject({ value: 'theirs', revision: 2 });
    });

    it('lets two bulk saves of the same ones in another order run at once: one is taken whole, without a deadlock', async () => {
      const mine = [{ key: ONE, value: 'mine', revision: 0 }, { key: TWO, value: 'mine', revision: 0 }];
      const theirs = [{ key: TWO, value: 'theirs', revision: 0 }, { key: ONE, value: 'theirs', revision: 0 }];

      const answers = await atOnce(() => saveAll(...mine), () => saveAll(...theirs));

      expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
      expect((await read(ONE))?.value).toBe((await read(TWO))?.value);
    });

    it('is written over whatever is stored by a save without a revision, which raises it', async () => {
      await save(ONE, 'first');
      expect((await save(ONE, 'mine')).json.data).toMatchObject({ value: 'mine', revision: 2 });
      expect((await save(ONE, 'late', 1)).status).toBe(409);
    });

    it('that was deleted since it was read is not stored again', async () => {
      await save(ONE, 'first');
      expect((await call('DELETE', `/settings/${ONE}`)).status).toBe(204);

      expect((await save(ONE, 'mine', 1)).status).toBe(409);
      expect(await read(ONE)).toBeUndefined();
    });

    it('that another save cleared, as the mail password, counts as changed', async () => {
      await saveAll({ key: 'smtp.host', value: 'mail.example.test' }, { key: 'smtp.auth_pass', value: 'hunter2' });
      const { revision } = (await read('smtp.auth_pass'))!;
      expect((await save('smtp.host', 'other.example.test')).status).toBe(200);

      const answer = await save('smtp.auth_pass', 'typed for the host before', revision);

      expect(answer.status).toBe(409);
      expect((await read('smtp.auth_pass'))?.revision).toBe(revision + 1);
    });

    it('is replaced by a restore whatever its revision, which raises it', async () => {
      const { ServerBackupService } = await import('../../src/services/server-backup.service.js');
      await save(ONE, 'kept in the backup');
      const { backup } = unwrap(await ServerBackupService.exportBackup('Integration test'));
      const settings = backup.settings.filter((s) => s.key === ONE);
      expect(settings[0]).not.toHaveProperty('revision');
      await save(ONE, 'after the backup');

      unwrap(await ServerBackupService.restoreBackup({
        ...backup, settings, channels: [], codeTemplateLibraries: [], codeTemplates: [], alerts: [], users: [], resources: [], channelGroups: [], tags: [], globalMap: [], configMap: [],
        groupMemberships: [], tagAssignments: [], channelDependencies: [],
      }, 'OVERWRITE'));

      expect(await read(ONE)).toMatchObject({ value: 'kept in the backup', revision: 3 });
      expect((await save(ONE, 'read before the restore', 2)).status).toBe(409);
    });

    it.each([
      ['another host', () => save('smtp.host', 'other.example.test')],
      ['another CA', () => save('smtp.ca_cert_id', randomUUID())],
    ])('that is the mail password counts as changed with %s, also when none is stored', async (_what, change) => {
      await saveAll({ key: 'smtp.host', value: 'mail.example.test' }, { key: 'smtp.auth_pass', value: '' });
      const { revision } = (await read('smtp.auth_pass'))!;
      expect((await change()).status).toBe(200);

      const answer = await save('smtp.auth_pass', 'mine', revision);

      expect(answer.status).toBe(409);
      expect(await read('smtp.auth_pass')).toMatchObject({ value: '', revision: revision + 1 });
    });

    it('that is the mail password counts as changed with another certificate under the id of its CA, also when none is stored', async () => {
      const { CertificateService } = await import('../../src/services/certificate.service.js');
      const { id } = unwrap(await CertificateService.create({ name: `itest-655-${randomUUID().slice(0, 8)}`, description: '', type: 'CA', certificatePem: CA_PEM }));
      try {
        await saveAll({ key: 'smtp.ca_cert_id', value: id }, { key: 'smtp.auth_pass', value: '' });
        const { revision } = (await read('smtp.auth_pass'))!;
        unwrap(await CertificateService.update(id, { certificatePem: CERT_FOR_ANOTHER_ADDRESS }));

        expect((await save('smtp.auth_pass', 'mine', revision)).status).toBe(409);
        expect(await read('smtp.auth_pass')).toMatchObject({ value: '', revision: revision + 1 });
      } finally {
        await mods.pool.query('DELETE FROM certificates WHERE id = $1', [id]);
      }
    });

    it("of the pruner's schedule is checked there too, and the one left out stays as a colleague set it", async () => {
      interface Schedule { readonly enabled: boolean; readonly cronExpression: string; readonly revisions: { readonly enabled: number; readonly cronExpression: number } }
      const schedule = (body: unknown): ReturnType<typeof apiCall<Schedule>> => call<Schedule>('PUT', '/admin/prune/schedule', body);
      await saveAll({ key: PRUNER[0]!, value: 'false' }, { key: PRUNER[1]!, value: '0 3 1 1 *' });
      const { revisions } = (await call<Schedule>('GET', '/admin/prune/schedule')).json.data!;
      expect((await save(PRUNER[1]!, '0 4 1 1 *', revisions.cronExpression)).status).toBe(200);

      expect((await schedule({ enabled: false, revisions: { enabled: revisions.enabled } })).json.data).toMatchObject({
        enabled: false, cronExpression: '0 4 1 1 *', revisions: { enabled: revisions.enabled + 1, cronExpression: revisions.cronExpression + 1 },
      });
      const late = await schedule({ cronExpression: '0 5 1 1 *', revisions: { cronExpression: revisions.cronExpression } });
      expect(late.status).toBe(409);
      expect(late.json.error).toEqual(conflict(PRUNER[1]!));
      expect((await schedule({ revisions })).status).toBe(400);
      expect((await schedule({ enabled: true, revisions })).status).toBe(400);
    });
  });

  describe('a collection record', () => {
    async function record(): Promise<{ readonly collectionId: string; readonly name: string; readonly id: string; readonly path: string }> {
      const { id: collectionId, name } = await collection();
      const { id } = unwrap(await mods.CollectionService.store(name, { fields: { mrn: 'M1' }, payload: 'stored' }));
      return { collectionId, name, id, path: `/collections/${collectionId}/records/${id}` };
    }
    const stored = async (collectionId: string): Promise<unknown> => unwrap(await mods.CollectionService.listRecords(collectionId, PAGE)).items[0];

    it('takes one of two edits on the same version, and says which version it is at', async () => {
      const { path, id, collectionId } = await record();

      const answers = await Promise.all(['one', 'two'].map((payload) => call<{ id: string; revision: number }>('PUT', path, { payload, revision: 1 })));

      expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
      expect(answers.find((a) => a.status === 200)!.json.data).toEqual({ id, revision: 2 });
      expect(answers.find((a) => a.status === 409)!.json.error).toEqual({ code: 'CONFLICT', message: 'Record has been modified by another user or a channel script' });
      expect(await stored(collectionId)).toMatchObject({ payload: answers[0]!.status === 200 ? 'one' : 'two', revision: 2 });
    });

    it('that a script changed is not saved over by a person who read it before, and stays as the script left it', async () => {
      const { path, name, id, collectionId } = await record();
      unwrap(await mods.CollectionService.updateByName(name, id, { payload: 'by the script' }));

      expect((await call('PUT', path, { payload: 'mine', expireAt: '2020-01-01T00:00:00Z', revision: 1 })).status).toBe(409);

      expect(await stored(collectionId)).toMatchObject({ payload: 'by the script', expireAt: null, revision: 2 });
    });

    it('is written by a script whatever a person made of it', async () => {
      const { path, name, id } = await record();
      expect((await call('PUT', path, { payload: 'mine', revision: 1 })).status).toBe(200);

      expect(unwrap(await mods.CollectionService.updateByName(name, id, { payload: 'by the script' }))).toMatchObject({ payload: 'by the script' });
    });

    it('that is gone is not found, with or without a revision', async () => {
      const { path, name, id } = await record();
      unwrap(await mods.CollectionService.removeByName(name, id));

      expect((await call('PUT', path, { payload: 'mine', revision: 1 })).status).toBe(404);
      expect((await call('PUT', path, { payload: 'mine' })).status).toBe(404);
    });

    it('can be edited without a revision by a key that may write records and not read them', async () => {
      const { path, name, id, collectionId } = await record();
      unwrap(await mods.CollectionService.updateByName(name, id, { payload: 'by the script' }));
      const { token } = await issueKey(base, admin, ['collections:write']);
      expect((await call('GET', `/collections/${collectionId}/records`, undefined, token)).status).toBe(403);

      const edit = await call<{ id: string; revision: number }>('PUT', path, { payload: 'by the key' }, token);

      expect(edit.json.data).toEqual({ id, revision: 3 });
      expect(await stored(collectionId)).toMatchObject({ payload: 'by the key' });
      expect((await call('PUT', path, { payload: 'again', revision: 2 }, token)).status).toBe(409);
    });
  });
});
