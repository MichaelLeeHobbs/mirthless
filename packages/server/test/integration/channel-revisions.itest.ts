// Every change to a channel keeps a revision of it, in the same transaction (CHAN-REV-01).

import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { channelExportSchema, type ChannelExport, type ImportResult } from '@galvanigraph/core-models';
import type { ChannelDetail } from '../../src/services/channel.service.js';
import { apiCall, closeServer, deleteTestChannel, describeIntegration, listen, loadServerModules, unwrap, userWithRole, type ServerModules, type TestUser } from './_setup.js';

interface Revision {
  readonly revision: number;
  readonly user_id: string | null;
  readonly comment: string | null;
  readonly snapshot: ChannelDetail & { readonly importState: unknown };
}

describeIntegration('the revisions of a channel (real Postgres)', () => {
  let mods: ServerModules;
  let server: Server;
  let base: string;
  let admin: TestUser;
  const made: string[] = [];

  beforeAll(async () => {
    process.env['API_RATE_LIMIT_MAX'] = '1000000';
    mods = await loadServerModules();
    admin = await userWithRole(mods.pool, 'admin', null);
    ({ server, base } = await listen((await import('../../src/app.js')).default));
  });

  afterAll(async () => {
    await closeServer(server);
    for (const id of made) await deleteTestChannel(mods, id);
    await mods.pool.query('DELETE FROM users WHERE id = $1', [admin.id]);
    await mods.pool.end();
  });

  const call = <T>(method: string, path: string, body?: unknown): ReturnType<typeof apiCall<T>> => apiCall<T>(base, admin.token, method, path, body);
  const read = async (id: string): Promise<ChannelDetail> => (await call<ChannelDetail>('GET', `/channels/${id}`)).json.data!;
  const keptOf = async (id: string): Promise<readonly Revision[]> =>
    (await mods.pool.query<Revision>('SELECT revision, user_id, comment, snapshot FROM channel_revisions WHERE channel_id = $1 ORDER BY revision', [id])).rows;

  async function create(settings: object = {}): Promise<ChannelDetail> {
    const answer = await call<ChannelDetail>('POST', '/channels', {
      name: `itest-revisions-${randomUUID()}`, enabled: false, inboundDataType: 'RAW', outboundDataType: 'RAW', responseMode: 'NONE',
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];' },
      destinations: [{ name: 'Lab', connectorType: 'DATABASE', properties: { host: 'db', password: 'itest-secret', query: 'SELECT 1' } }],
      ...settings,
    });
    expect(answer.status).toBe(201);
    made.push(answer.json.data!.id);
    return answer.json.data!;
  }

  async function importAs(id: string, collisionMode: string): Promise<ImportResult> {
    const { channels } = (await call<ChannelExport>('GET', `/channels/${id}/export`)).json.data!;
    const answer = await call<ImportResult>('POST', '/channels/import', { version: 1, exportedAt: '', channels, collisionMode });
    expect(answer.json.data!.errors).toEqual([]);
    return answer.json.data!;
  }

  it('keeps the whole channel, who changed it and what they did, at each change', async () => {
    const { id, name } = await create();
    const states = [await read(id)];
    const steps: ReadonlyArray<() => Promise<unknown>> = [
      () => call('PUT', `/channels/${id}`, { revision: 1, description: 'edited' }),
      () => call('PATCH', `/channels/${id}/enabled`, { enabled: true }),
      () => call('PATCH', `/channels/${id}/enabled`, { enabled: false }),
      () => importAs(id, 'OVERWRITE'),
    ];
    for (const step of steps) {
      await step();
      states.push(await read(id));
    }

    const kept = await keptOf(id);

    expect(kept.map((r) => [r.revision, r.comment, r.user_id])).toEqual(
      ['Created', null, 'Enabled', 'Disabled', 'Imported'].map((comment, i) => [i + 1, comment, admin.id]));
    expect(kept.map(({ snapshot: { importState: _importState, ...snapshot } }) => snapshot)).toEqual(states);
    expect(kept.at(-1)!.snapshot.importState).toEqual({ nextMetaDataId: 2, pending: { source: null, destinations: { [states[0]!.destinations[0]!.id]: null } } });

    const copy = await call<ChannelDetail>('POST', `/channels/${id}/clone`, { name: `${name} copy` });
    made.push(copy.json.data!.id);
    expect(await keptOf(copy.json.data!.id)).toMatchObject([{ revision: 1, comment: `Copied from "${name}"`, snapshot: { name: `${name} copy` } }]);
  });

  it('keeps one for a channel that an import makes or brings back', async () => {
    const { id, name } = await create();
    await importAs(id, 'CREATE_NEW');
    const { rows } = await mods.pool.query<{ id: string }>('SELECT id FROM channels WHERE name LIKE $1 AND id <> $2', [`${name}%`, id]);
    made.push(rows[0]!.id);
    expect(await keptOf(rows[0]!.id)).toMatchObject([{ revision: 1, comment: 'Imported', snapshot: { id: rows[0]!.id } }]);

    const { channels } = (await call<ChannelExport>('GET', `/channels/${id}/export`)).json.data!;
    expect((await call('DELETE', `/channels/${id}`)).status).toBeLessThan(300);
    await call('POST', '/channels/import', { version: 1, exportedAt: '', channels, collisionMode: 'SKIP' });
    expect((await keptOf(id)).map((r) => [r.revision, r.comment])).toEqual([[1, 'Created'], [2, 'Imported']]);
  });

  it('keeps one for a channel that a backup restores', async () => {
    const { id } = await create();
    const { channels } = channelExportSchema.parse((await call<ChannelExport>('GET', `/channels/${id}/export`)).json.data!);
    const { ChannelImportService } = await import('../../src/services/channel-import.service.js');
    unwrap(await ChannelImportService.importChannels(channels, 'OVERWRITE', { userId: admin.id, ipAddress: null }, 'restore'));
    expect((await keptOf(id)).map((r) => [r.revision, r.comment, r.user_id])).toEqual([[1, 'Created', admin.id], [2, 'Restored from a backup', admin.id]]);
  });

  it('keeps which credentials an import left missing, and no credential', async () => {
    const { id } = await create({ sourceConnectorType: 'DATABASE', sourceConnectorProperties: { host: 'db', password: 'itest-secret', selectQuery: 'SELECT 1' } });
    const { channels } = (await call<ChannelExport>('GET', `/channels/${id}/export`)).json.data!;
    const fresh = randomUUID();
    made.push(fresh);
    await call('POST', '/channels/import', { version: 1, exportedAt: '', channels: [{ ...channels[0]!, id: fresh, name: `itest-revisions-${fresh}` }], collisionMode: 'SKIP' });

    const [kept] = await keptOf(fresh);

    const missing = { connectorType: 'DATABASE', settings: { password: '__REDACTED__' } };
    expect(kept!.snapshot.importState).toEqual({ nextMetaDataId: 2, pending: { source: missing, destinations: { [kept!.snapshot.destinations[0]!.id]: missing } } });
    expect(JSON.stringify(kept)).not.toContain('itest-secret');
  });

  it('keeps each of two changes that are made at the same moment', async () => {
    const { id } = await create();
    const answers = await Promise.all([true, false].map((enabled) => call('PATCH', `/channels/${id}/enabled`, { enabled })));
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    const kept = await keptOf(id);
    expect(kept.map((r) => r.revision)).toEqual([1, 2, 3]);
    expect(kept.map((r) => r.comment).sort()).toEqual(['Created', 'Disabled', 'Enabled']);
    expect(kept.slice(1).map((r) => r.snapshot.enabled)).toEqual(kept.slice(1).map((r) => r.comment === 'Enabled'));
  });

  it.each([
    ['an edit', (id: string) => call('PUT', `/channels/${id}`, { revision: 1, description: 'edited' })],
    ['switching it on', (id: string) => call('PATCH', `/channels/${id}/enabled`, { enabled: true })],
  ])('does not save %s when its revision cannot be kept', async (_what, change) => {
    const { id } = await create();
    const before = await read(id);
    await mods.pool.query(`INSERT INTO channel_revisions (channel_id, revision, snapshot) VALUES ($1, 2, '{}')`, [id]);

    expect((await change(id)).status).toBe(500);

    expect(await read(id)).toEqual(before);
  });
});
