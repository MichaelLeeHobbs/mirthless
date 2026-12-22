// Two edits of the same global script, collection, record or role: the second is refused, not written over the first (#632, #655, D-442, D-444).

import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { UpdateGlobalScriptsInput } from '@galvanigraph/core-models';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { apiCall, closeServer, describeIntegration, issueKey, listen, loadServerModules, unwrap, userWithRole, type ServerModules, type TestUser } from './_setup.js';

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
