// Channels and code template libraries as files for Git (D-622), out and in, over the API and from real rows.

import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createChannelSchema, createTestCaseSchema, updateChannelSchema } from '@galvanigraph/core-models';
import {
  apiCall, closeServer, deleteTestChannel, describeIntegration, insertTestGroup, listen, loadServerModules, unwrap, userWithRole,
  type ServerModules, type TestUser,
} from './_setup.js';
import { changedTar, filesOf } from '../tar-files.js';

describeIntegration('files for Git (real Postgres)', () => {
  let mods: ServerModules;
  let server: Server;
  let base: string;
  let admin: TestUser;
  let labViewer: TestUser;
  let lab: string;
  let labChannel: string;
  let otherChannel: string;
  const libraries: string[] = [];
  const NAME = `itest files ${randomUUID().slice(0, 8)}`;

  async function archive(who: TestUser, path: string): Promise<Buffer> {
    const res = await fetch(`${base}/api/v1${path}`, { headers: { authorization: `Bearer ${who.token}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/x-tar');
    return Buffer.from(await res.arrayBuffer());
  }

  async function send(who: TestUser, tar: Buffer, query: string, type = 'application/x-tar'): Promise<{ readonly status: number; readonly data: unknown; readonly error: string | undefined }> {
    const res = await fetch(`${base}/api/v1/channels/import/files?${query}`, { method: 'POST', headers: { authorization: `Bearer ${who.token}`, 'content-type': type }, body: new Uint8Array(tar) });
    const json = await res.json() as { data?: unknown; error?: { message: string } };
    return { status: res.status, data: json.data, error: json.error?.message };
  }

  async function createChannel(name: string): Promise<string> {
    const channel = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name, enabled: false, inboundDataType: 'HL7V2', outboundDataType: 'HL7V2', responseMode: 'NONE',
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];' },
      scripts: { preprocessor: 'return message;' },
      destinations: [{ name: 'Lab', connectorType: 'DATABASE', properties: { host: 'db', password: 'itest-secret', query: 'SELECT 1' } }],
      filters: [{ metaDataId: null, rules: [{ name: 'Only A01', type: 'JAVASCRIPT', operator: 'AND', script: 'return true;' }] }],
      transformers: [{
        metaDataId: 1, inboundDataType: 'HL7V2', outboundDataType: 'HL7V2', inboundTemplate: 'MSH|a\rPID|b\r',
        steps: [{ name: '', type: 'JAVASCRIPT', script: 'msg = msg;', language: 'TYPESCRIPT' }],
      }],
    }), { userId: admin.id, ipAddress: null }));
    return channel.id;
  }

  beforeAll(async () => {
    process.env['API_RATE_LIMIT_MAX'] = '1000000';
    mods = await loadServerModules();
    admin = await userWithRole(mods.pool, 'admin', null);
    lab = await insertTestGroup(mods.pool);
    labViewer = await userWithRole(mods.pool, 'channel-viewer', [lab]);
    labChannel = await createChannel(NAME);
    otherChannel = await createChannel(`${NAME} other`);
    await mods.pool.query('DELETE FROM channel_group_members WHERE channel_id = $1', [labChannel]);
    await mods.pool.query('INSERT INTO channel_group_members (channel_group_id, channel_id) VALUES ($1, $2)', [lab, labChannel]);
    const app = (await import('../../src/app.js')).default;
    ({ server, base } = await listen(app));
  });

  afterAll(async () => {
    await closeServer(server);
    await mods.pool.query('DELETE FROM code_template_libraries WHERE id = ANY($1::uuid[])', [libraries]);
    await mods.pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[admin.id, labViewer.id]]);
    for (const id of [labChannel, otherChannel]) await deleteTestChannel(mods, id);
    await mods.pool.query('DELETE FROM channel_groups WHERE id = $1', [lab]);
    await mods.pool.end();
  });

  const folderOf = (name: string, id: string): string => `channels/${name.replaceAll(' ', '-')}-${id.slice(0, 8)}`;

  it('writes one file per script, and no credential', async () => {
    const tar = await archive(admin, `/channels/${labChannel}/export/files`);
    const files = await filesOf(tar);
    const folder = folderOf(NAME, labChannel);
    const { transformers } = unwrap(await mods.ChannelService.getById(labChannel));
    const key = transformers[0]!.steps[0]!.key;
    expect(Object.keys(files).sort()).toEqual([
      'channels/.gitattributes', `${folder}/channel.json`, `${folder}/destinations/1/query.sql`, `${folder}/destinations/1/transformer/step-${key}.ts`,
      `${folder}/scripts/preprocessor.js`, `${folder}/source/filter/only-a01.js`, `${folder}/source/script.js`,
    ].sort());
    expect(files[`${folder}/destinations/1/query.sql`]).toBe('SELECT 1\n');
    expect(JSON.parse(files[`${folder}/channel.json`]!)).toMatchObject({
      id: labChannel, name: NAME, nextMetaDataId: 2,
      destinations: [{ properties: { password: '__REDACTED__', query: { file: 'destinations/1/query.sql' } } }],
      transformers: [{ metaDataId: 1, inboundTemplate: { lines: ['MSH|a\r', 'PID|b\r'] } }],
    });
    expect(tar.includes('itest-secret')).toBe(false);
  });

  async function saveTestCase(channelId: string): Promise<void> {
    const { ChannelTestCaseService } = await import('../../src/services/channel-test-case.service.js');
    unwrap(await ChannelTestCaseService.create(channelId, createTestCaseSchema.parse({
      name: 'Admit', description: '', madeUp: true, case: { input: 'MSH|a\rPID|b\r', time: '2026-12-01T10:00:00Z' }, expected: { outcome: 'PROCESSED' },
    }), { userId: admin.id, ipAddress: null }));
  }

  it('has the test cases of the channel', async () => {
    await saveTestCase(labChannel);
    const files = await filesOf(await archive(admin, `/channels/${labChannel}/export/files`));
    const folder = folderOf(NAME, labChannel);
    expect(JSON.parse(files[`${folder}/channel.json`]!)).toMatchObject({ testCases: [{ file: 'cases/admit.json' }] });
    expect(JSON.parse(files[`${folder}/cases/admit.json`]!)).toMatchObject({ name: 'Admit', case: { input: { lines: ['MSH|a\r', 'PID|b\r'] } } });
  });

  it('gives the same bytes after a save that changes nothing, and after a JSON import over the channel', async () => {
    const path = `/channels/${labChannel}/export/files`;
    const before = await archive(admin, path);
    const actor = { userId: admin.id, ipAddress: null };
    const stored = unwrap(await mods.ChannelService.getById(labChannel));
    unwrap(await mods.ChannelService.update(labChannel, updateChannelSchema.parse({
      revision: stored.revision, description: stored.description,
      filters: stored.filters.map(({ connectorId, rules }) => ({ connectorId, rules })),
      transformers: stored.transformers.map(({ id: _id, ...t }) => t),
    }), actor));
    expect((await archive(admin, path)).equals(before)).toBe(true);

    const { ChannelExportService } = await import('../../src/services/channel-export.service.js');
    const { ChannelImportService } = await import('../../src/services/channel-import.service.js');
    const json = unwrap(await ChannelExportService.exportChannel(labChannel));
    expect(unwrap(await ChannelImportService.importChannels(json.channels, 'OVERWRITE', actor))).toMatchObject({ updated: 1, errors: [] });
    expect((await archive(admin, path)).equals(before)).toBe(true);
  });

  it('makes the channel again on a server that has never had it, and exports the same bytes from there', async () => {
    const id = await createChannel(`${NAME} again`);
    await saveTestCase(id);
    const path = `/channels/${id}/export/files`;
    const before = await archive(admin, path);
    await deleteTestChannel(mods, id);
    try {
      expect(await send(admin, before, 'collisionMode=SKIP')).toEqual({
        status: 200, error: undefined,
        data: { created: 1, updated: 0, skipped: 0, errors: [], notices: [expect.stringContaining('destination "Lab" (password)')] },
      });
      expect((await archive(admin, path)).equals(before)).toBe(true);
    } finally {
      await deleteTestChannel(mods, id);
    }
  });

  it('writes what was changed in a file over the channel, and keeps its credential', async () => {
    const path = `/channels/${labChannel}/export/files`;
    const edited = await changedTar(await archive(admin, path), (file, content) => (file.endsWith('query.sql') ? 'SELECT 2\n' : content.replace('"enabled": false', '"enabled": true')));
    // As `curl --data-binary` sends it, and as a client that calls everything JSON does.
    for (const type of ['application/x-www-form-urlencoded', 'application/json']) {
      expect(await send(admin, edited, 'collisionMode=OVERWRITE', type)).toEqual({
        status: 200, error: undefined,
        data: { created: 0, updated: 1, skipped: 0, errors: [], notices: [expect.stringContaining('stays disabled, as it is here, and the file has it enabled')] },
      });
    }
    const stored = unwrap(await mods.ChannelService.getById(labChannel));
    expect(stored.destinations[0]!.properties).toMatchObject({ query: 'SELECT 2', password: 'itest-secret' });
    expect(stored.enabled).toBe(false);
  });

  it('refuses an archive that it cannot use, the wrong mode, and a caller who may not write', async () => {
    const good = await archive(admin, `/channels/${labChannel}/export/files`);
    const revision = async (): Promise<number> => unwrap(await mods.ChannelService.getById(labChannel)).revision;
    const before = await revision();
    const broken = await changedTar(good, (file, content) => (file.endsWith('channel.json') ? content.replace('query.sql', 'gone.sql') : content));
    const damaged = Buffer.from(good);
    // In the header of the second entry, whose checksum then does not fit.
    damaged.fill(0x41, 1024, 1100);
    expect(await send(admin, broken, 'collisionMode=OVERWRITE')).toMatchObject({ status: 400, error: expect.stringContaining('gone.sql is named in the JSON, and is not in the archive') });
    expect((await send(admin, damaged, 'collisionMode=OVERWRITE')).status).toBe(400);
    expect(await send(admin, Buffer.alloc(0), 'collisionMode=OVERWRITE')).toMatchObject({ status: 400, error: expect.stringContaining('not a tar') });
    expect((await send(admin, good, 'collisionMode=REPLACE')).status).toBe(400);
    expect((await send(labViewer, good, 'collisionMode=OVERWRITE')).status).toBe(403);
    expect(await revision()).toBe(before);
  });

  it('exports the channels that the caller may read, and answers 404 for another', async () => {
    const folders = async (who: TestUser): Promise<readonly string[]> => Object.keys(await filesOf(await archive(who, '/channels/export/files'))).filter((p) => p.endsWith('/channel.json'));
    const [mine, other] = [`${folderOf(NAME, labChannel)}/channel.json`, `${folderOf(`${NAME} other`, otherChannel)}/channel.json`];
    expect(await folders(labViewer)).toEqual([mine]);
    expect(await folders(admin)).toEqual(expect.arrayContaining([mine, other]));
    expect((await apiCall(base, admin.token, 'GET', `/channels/${randomUUID()}/export/files`)).status).toBe(404);
    expect((await apiCall(base, labViewer.token, 'GET', `/channels/${otherChannel}/export/files`)).status).toBe(404);
  });

  it('exports libraries with their templates, and refuses when it would leave out a link', async () => {
    const library = async (name: string, channelIds: readonly string[]): Promise<string> => {
      const { rows } = await mods.pool.query<{ id: string }>('INSERT INTO code_template_libraries (name, channel_ids) VALUES ($1, $2) RETURNING id', [name, JSON.stringify(channelIds)]);
      libraries.push(rows[0]!.id);
      return rows[0]!.id;
    };
    const mine = await library(`${NAME} mine`, [labChannel]);
    await mods.pool.query(
      "INSERT INTO code_templates (library_id, name, type, code, contexts) VALUES ($1, 'Format name', 'FUNCTION', 'function f() {}', '[]')", [mine],
    );
    const folder = `libraries/${NAME.replaceAll(' ', '-')}-mine-${mine.slice(0, 8)}`;
    const files = await filesOf(await archive(labViewer, '/code-templates/export/files'));
    expect(files[`${folder}/format-name.js`]).toBe('function f() {}\n');
    expect(JSON.parse(files[`${folder}/library.json`]!)).toMatchObject({ id: mine, channelIds: [labChannel], templates: [{ name: 'Format name', code: { file: 'format-name.js' } }] });

    await library(`${NAME} wide`, [otherChannel, labChannel]);
    const refused = await apiCall(base, labViewer.token, 'GET', '/code-templates/export/files');
    expect(refused.status).toBe(403);
    expect(refused.json.error?.message).toContain(`"${NAME} wide"`);
    expect(Object.keys(await filesOf(await archive(admin, '/code-templates/export/files')))).toContain(`${folder}/library.json`);
  });
});
