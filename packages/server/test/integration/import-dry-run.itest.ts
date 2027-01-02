// A dry run of an import (D-625): what it says is what the import then does, and it writes nothing.

import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createChannelSchema, type ChannelExport, type ChannelExportEntry, type ImportResult } from '@galvanigraph/core-models';
import {
  apiCall, closeServer, deleteTestChannel, describeIntegration, insertTestGroup, listen, loadServerModules, trackRecords, unwrap, userWithRole,
  type ServerModules, type TestUser,
} from './_setup.js';
import { changedTar } from '../tar-files.js';

interface Answer {
  readonly status: number;
  readonly data: ImportResult;
}

describeIntegration('a dry run of an import (real Postgres)', () => {
  let mods: ServerModules;
  let recorded: () => Promise<void>;
  let server: Server;
  let base: string;
  let admin: TestUser;
  let labDeveloper: TestUser;
  let lab: string;
  let writerRole: string;
  let writer: TestUser;
  const made: string[] = [];
  const NAME = `itest dry ${randomUUID().slice(0, 8)}`;

  /** Every row of every table, as one hash for each table. */
  async function database(): Promise<Readonly<Record<string, string>>> {
    await recorded();
    const { rows } = await mods.pool.query<{ name: string }>(`SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1`);
    const hashes: Record<string, string> = {};
    for (const { name } of rows) {
      hashes[name] = (await mods.pool.query<{ hash: string }>(`SELECT count(*) || ' ' || md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS hash FROM ${name} t`)).rows[0]!.hash;
    }
    return hashes;
  }

  async function createChannel(name: string): Promise<string> {
    const channel = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name, enabled: false, inboundDataType: 'HL7V2', outboundDataType: 'HL7V2', responseMode: 'NONE',
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];' },
      destinations: [{ name: 'Lab', connectorType: 'DATABASE', properties: { host: 'db', password: 'itest-secret', query: 'SELECT 1' } }],
    }), { userId: admin.id, ipAddress: null }));
    made.push(channel.id);
    return channel.id;
  }

  async function exported(id: string): Promise<ChannelExportEntry> {
    return (await apiCall<ChannelExport>(base, admin.token, 'GET', `/channels/${id}/export`)).json.data!.channels[0]!;
  }

  async function send(who: TestUser, channels: readonly ChannelExportEntry[], options: object): Promise<Answer> {
    const { status, json } = await apiCall<ImportResult>(base, who.token, 'POST', '/channels/import', { version: 1, exportedAt: '', channels, ...options });
    return { status, data: json.data! };
  }

  function withDestination(entry: ChannelExportEntry, properties: Record<string, unknown>): ChannelExportEntry {
    return { ...entry, destinations: entry.destinations.map((d) => ({ ...d, properties: { ...d.properties, ...properties } })) };
  }

  beforeAll(async () => {
    process.env['API_RATE_LIMIT_MAX'] = '1000000';
    mods = await loadServerModules();
    recorded = await trackRecords();
    admin = await userWithRole(mods.pool, 'admin', null);
    lab = await insertTestGroup(mods.pool);
    labDeveloper = await userWithRole(mods.pool, 'channel-developer', [lab]);
    writerRole = `itest-writer-${randomUUID().slice(0, 8)}`;
    await mods.pool.query('INSERT INTO roles (name) VALUES ($1)', [writerRole]);
    await mods.pool.query(`INSERT INTO role_permissions (role_id, permission) SELECT id, unnest(ARRAY['channels:write', 'code_templates:write', 'code_templates:delete']) FROM roles WHERE name = $1`, [writerRole]);
    writer = await userWithRole(mods.pool, writerRole, null);
    ({ server, base } = await listen((await import('../../src/app.js')).default));
  });

  let channel: string;
  beforeEach(async () => { channel = await createChannel(`${NAME} ${String(made.length)}`); });

  afterAll(async () => {
    await closeServer(server);
    await mods.pool.query('DELETE FROM code_template_libraries WHERE name LIKE $1', [`${NAME}%`]);
    await mods.pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[admin.id, labDeveloper.id, writer.id]]);
    await mods.pool.query('DELETE FROM roles WHERE name = $1', [writerRole]);
    for (const id of made) await deleteTestChannel(mods, id);
    await mods.pool.query('DELETE FROM channel_groups WHERE id = $1', [lab]);
    await mods.pool.end();
  });

  it('says what the import then does, for a changed, a new, a deleted and an unchanged channel, and writes nothing', async () => {
    const [deleted, same] = [await createChannel(`${NAME} deleted`), await createChannel(`${NAME} same`)];
    const fresh = randomUUID();
    made.push(fresh);
    const file = [
      withDestination(await exported(channel), { query: 'SELECT 2' }),
      { ...await exported(channel), id: fresh, name: `${NAME} new`, destinations: [] },
      await exported(deleted), await exported(same),
    ];
    unwrap(await mods.ChannelService.delete(deleted));
    const before = await database();
    const partitions = vi.spyOn(mods.PartitionManagerService, 'createPartitions');

    const dry = await send(admin, file, { collisionMode: 'OVERWRITE', dryRun: true });

    expect(await database()).toEqual(before);
    // They would lock the message tables of a running server until the transaction ends.
    expect(partitions).not.toHaveBeenCalled();
    partitions.mockRestore();
    const { preview, ...told } = dry.data;
    expect(told).toMatchObject({ created: 2, updated: 2, skipped: 0, errors: [] });
    expect(preview!.changes.map((c) => c.id)).toEqual([channel, fresh, deleted]);
    expect(preview!.changes[0]!.files).toEqual([{ path: 'destinations/1/query.sql', before: 'SELECT 1\n', after: 'SELECT 2\n' }]);
    expect(preview!.changes[1]!.files.map((f) => [f.path, f.before])).toEqual([['channel.json', null], ['source/script.js', null]]);
    expect(JSON.stringify(preview)).not.toContain('itest-secret');

    const real = await send(admin, file, { collisionMode: 'OVERWRITE' });
    expect(real.data).toEqual(told);
    expect((await exported(channel)).destinations[0]!.properties['query']).toBe('SELECT 2');
  });

  it('writes nothing for files either, and refuses a misspelt dryRun instead of importing', async () => {
    const res = await fetch(`${base}/api/v1/channels/${channel}/export/files`, { headers: { authorization: `Bearer ${admin.token}` } });
    const tar = await changedTar(Buffer.from(await res.arrayBuffer()), (path, text) => (path.endsWith('source/script.js') ? 'return [1];\n' : text));
    const post = (query: string): Promise<Response> => fetch(`${base}/api/v1/channels/import/files?collisionMode=OVERWRITE&${query}`, {
      method: 'POST', headers: { authorization: `Bearer ${admin.token}`, 'content-type': 'application/x-tar' }, body: new Uint8Array(tar),
    });
    const entry = await exported(channel);
    const before = await database();
    const dry = await (await post('dryRun=true')).json() as { data: ImportResult };
    expect(dry.data.preview!.changes).toEqual([{ id: channel, name: expect.any(String) as string, files: [{ path: 'source/script.js', before: 'return [];\n', after: 'return [1];\n' }] }]);
    expect((await post('dryrun=true')).status).toBe(400);
    expect((await send(admin, [entry], { collisionMode: 'OVERWRITE', dryrun: true })).status).toBe(400);
    const inQuery = await apiCall(base, admin.token, 'POST', '/channels/import?dryRun=true', { version: 1, exportedAt: '', channels: [entry], collisionMode: 'OVERWRITE' });
    expect(inQuery.status).toBe(400);
    expect(await database()).toEqual(before);
  });

  it.each([
    ['SKIP', { created: 0, updated: 0, skipped: 1 }, 0],
    ['CREATE_NEW', { created: 1, updated: 0, skipped: 0 }, 1],
  ])('says what an import with %s does with a channel that is here', async (collisionMode, counts, changes) => {
    const file = [withDestination(await exported(channel), { query: 'SELECT 5' })];
    const before = await database();
    const { data } = await send(admin, file, { collisionMode, dryRun: true });
    expect(data).toMatchObject({ ...counts, errors: [] });
    expect(data.preview!.changes).toHaveLength(changes);
    expect(data.preview!.changes.map((c) => c.id)).not.toContain(channel);
    expect(await database()).toEqual(before);
  });

  it('says that a credential would change, which the files do not show', async () => {
    const { data } = await send(admin, [withDestination(await exported(channel), { password: 'another' })], { collisionMode: 'OVERWRITE', dryRun: true });
    expect(data.preview!.changes).toEqual([]);
    expect(data.notices).toEqual([expect.stringMatching(/would get credentials that it does not have now.*destination "Lab" \(password\)$/)]);
    expect(JSON.stringify(data)).not.toContain('another');
  });

  it('names the channels that the file lacks, of those the caller may read, and refuses what the caller may not change', async () => {
    const mine = await createChannel(`${NAME} lab`);
    await mods.pool.query('DELETE FROM channel_group_members WHERE channel_id = $1', [mine]);
    await mods.pool.query('INSERT INTO channel_group_members (channel_group_id, channel_id) VALUES ($1, $2)', [lab, mine]);
    const file = [withDestination(await exported(channel), { query: 'SELECT 3' })];
    const { data } = await send(labDeveloper, file, { collisionMode: 'OVERWRITE', dryRun: true });
    expect(data).toMatchObject({ updated: 0, errors: [expect.stringContaining('you cannot change')], preview: { changes: [], onlyHere: [{ id: mine, name: `${NAME} lab` }] } });
    const all = (await send(admin, file, { collisionMode: 'OVERWRITE', dryRun: true })).data.preview!.onlyHere.map((c) => c.id);
    expect(all).toContain(mine);
    expect(all).not.toContain(channel);
  });

  it('does not show a channel to someone who may change channels and not read them', async () => {
    const { data } = await send(writer, [withDestination(await exported(channel), { query: 'SELECT 4' })], { collisionMode: 'OVERWRITE', dryRun: true });
    expect(data).toMatchObject({ updated: 1, notices: [expect.stringContaining('you may not read that channel')], preview: { changes: [], onlyHere: [] } });
  });

  it('does not guess what becomes of the second of two channels with one ID', async () => {
    const entry = await exported(channel);
    const { data } = await send(admin, [entry, { ...entry, name: `${NAME} twice` }], { collisionMode: 'OVERWRITE', dryRun: true });
    expect(data).toMatchObject({ updated: 1, errors: [expect.stringContaining('the file has its ID twice')] });
  });

  it('does the same for code template libraries', async () => {
    const libraries = async (): Promise<Buffer> => {
      const res = await fetch(`${base}/api/v1/code-templates/export/files`, { headers: { authorization: `Bearer ${admin.token}` } });
      return Buffer.from(await res.arrayBuffer());
    };
    const create = async (name: string): Promise<string> => {
      const { json } = await apiCall<{ id: string }>(base, admin.token, 'POST', '/code-templates/libraries', { name, channelIds: null });
      expect((await apiCall(base, admin.token, 'POST', '/code-templates', { libraryId: json.data!.id, name: 'one', type: 'FUNCTION', code: 'function one() {}', contexts: ['SOURCE_RECEIVER'] })).status).toBe(201);
      return json.data!.id;
    };
    const [changed, absent] = [await create(`${NAME} changed`), await create(`${NAME} absent`)];
    const tar = await changedTar(await libraries(), (path, text) => {
      if (!path.includes(`${NAME.replaceAll(' ', '-')}-changed-`)) return undefined;
      return path.endsWith('one.js') ? 'function one() { return 1; }\n' : text;
    });
    const post = async (who: TestUser, query: string): Promise<{ readonly status: number; readonly data?: ImportResult }> => {
      const res = await fetch(`${base}/api/v1/code-templates/import/files?collisionMode=OVERWRITE&${query}`, {
        method: 'POST', headers: { authorization: `Bearer ${who.token}`, 'content-type': 'application/x-tar' }, body: new Uint8Array(tar),
      });
      return { status: res.status, ...await res.json() as { data?: ImportResult } };
    };
    const before = await database();
    const dry = await post(admin, 'dryRun=true');
    expect(dry.data).toMatchObject({
      updated: 1,
      preview: { changes: [{ id: changed, name: `${NAME} changed`, files: [{ path: 'one.js', before: 'function one() {}\n', after: 'function one() { return 1; }\n' }] }] },
    });
    expect(dry.data!.preview!.onlyHere).toContainEqual({ id: absent, name: `${NAME} absent` });
    expect((await post(writer, 'dryRun=true')).status).toBe(403);
    expect((await post(admin, 'dryrun=true')).status).toBe(400);
    expect(await database()).toEqual(before);
    const { preview: _preview, ...told } = dry.data!;
    expect((await post(admin, 'dryRun=false')).data).toEqual(told);
  });
});
