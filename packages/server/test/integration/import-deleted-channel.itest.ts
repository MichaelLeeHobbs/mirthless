// An import of a channel that was deleted here: Create new makes another one, and every other way brings
// the deleted one back under its id, with its messages (#489).

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  channelExportSchema, createChannelSchema, serverBackupSchema,
  type ChannelExportEntry, type CollisionMode, type ImportResult,
} from '@galvanigraph/core-models';
import {
  adminActor, deleteTestChannel, describeIntegration, insertTestGroup, loadServerModules, unwrap, userWithRole, waitForBlocked,
  type ServerModules, type TestActor,
} from './_setup.js';

const TABLES = ['messages', 'connector_messages', 'message_content', 'message_attachments', 'message_custom_metadata'] as const;

describeIntegration('An import of a channel that was deleted here (real Postgres)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let importer: typeof import('../../src/services/channel-import.service.js').ChannelImportService;
  let exporter: typeof import('../../src/services/channel-export.service.js').ChannelExportService;
  let backups: typeof import('../../src/services/server-backup.service.js').ServerBackupService;
  const made: string[] = [];
  const users: string[] = [];
  const groups: string[] = [];

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ ChannelImportService: importer } = await import('../../src/services/channel-import.service.js'));
    ({ ChannelExportService: exporter } = await import('../../src/services/channel-export.service.js'));
    ({ ServerBackupService: backups } = await import('../../src/services/server-backup.service.js'));
  });

  afterEach(async () => {
    for (const id of made.splice(0)) {
      for (const table of TABLES) await mods.pool.query(`DELETE FROM ${table} WHERE channel_id = $1`, [id]);
      unwrap(await mods.PartitionManagerService.dropPartitions(id));
      await deleteTestChannel(mods, id);
    }
  });

  afterAll(async () => {
    if (!mods) return;
    await mods.pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[...users, actor.userId]]);
    await mods.pool.query('DELETE FROM channel_groups WHERE id = ANY($1::uuid[])', [groups]);
    await mods.pool.end();
  });

  const lab = (name: string): Record<string, unknown> => ({ name, enabled: true, connectorType: 'JAVASCRIPT', queueMode: 'ALWAYS', properties: { script: "return 'ok';" } });

  /** A channel with the destinations 1 and 2 and its file, which are the same until a test changes one. */
  async function exported(extra: Record<string, unknown> = {}): Promise<ChannelExportEntry> {
    const channel = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-489-${randomUUID()}`, enabled: true, inboundDataType: 'RAW', outboundDataType: 'RAW',
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];', pollingIntervalMs: 600_000 },
      destinations: [lab('Lab'), lab('Clinic')], ...extra,
    }), actor));
    made.push(channel.id);
    const file = unwrap(await exporter.exportChannel(channel.id));
    return channelExportSchema.parse(JSON.parse(JSON.stringify(file))).channels[0]!;
  }

  async function message(id: string, destination: 'SENT' | 'QUEUED', processed = true): Promise<number> {
    const { rows } = await mods.pool.query<{ id: string }>(`INSERT INTO messages (channel_id, server_id, received_at, processed) VALUES ($1, 'itest', now(), $2) RETURNING id`, [id, processed]);
    const messageId = Number(rows[0]!.id);
    unwrap(await mods.MessageService.createConnectorMessage(id, messageId, 0, 'source', 'SENT'));
    unwrap(await mods.MessageService.createConnectorMessage(id, messageId, 1, 'Lab', destination));
    return messageId;
  }

  const del = async (id: string): Promise<void> => { unwrap(await mods.ChannelService.delete(id)); };
  const run = async (entries: readonly ChannelExportEntry[], mode: CollisionMode, as: TestActor = actor, groupId?: string): Promise<ImportResult> =>
    unwrap(await importer.importChannels(entries, mode, as, groupId === undefined ? {} : { groupId }));

  async function row(id: string): Promise<{ deleted: boolean; enabled: boolean; revision: number; description: string | null } | undefined> {
    const { rows } = await mods.pool.query<{ deleted: boolean; enabled: boolean; revision: number; description: string | null }>(
      'SELECT deleted_at IS NOT NULL AS deleted, enabled, revision, description FROM channels WHERE id = $1', [id]);
    return rows[0];
  }

  async function groupsOf(id: string): Promise<string[]> {
    return (await mods.pool.query<{ id: string }>('SELECT channel_group_id AS id FROM channel_group_members WHERE channel_id = $1', [id])).rows.map((r) => r.id);
  }

  async function group(): Promise<string> {
    const id = await insertTestGroup(mods.pool);
    groups.push(id);
    return id;
  }

  /** In that group only. A seeded database puts a new channel in one of its own. */
  async function moveTo(groupId: string, channelId: string): Promise<void> {
    await mods.pool.query('DELETE FROM channel_group_members WHERE channel_id = $1', [channelId]);
    await mods.pool.query('INSERT INTO channel_group_members (channel_group_id, channel_id) VALUES ($1, $2)', [groupId, channelId]);
  }

  async function writerOf(groupId: string): Promise<TestActor> {
    const { id } = await userWithRole(mods.pool, 'channel-developer', [groupId]);
    users.push(id);
    return { userId: id, ipAddress: null };
  }

  const numbered = (channel: { destinations: ReadonlyArray<{ metaDataId: number; name: string }> }): unknown[] => channel.destinations.map((d) => [d.metaDataId, d.name]);

  describe('Create new', () => {
    it('makes a channel with an id of its own, which the file\'s other channels send to, and leaves the deleted one deleted', async () => {
      const target = await exported();
      const router = await exported({ destinations: [{ name: 'To target', connectorType: 'CHANNEL', properties: { targetChannelId: target.id } }] });
      await message(target.id, 'SENT');
      await del(target.id);
      await del(router.id);

      expect(await run([router, target], 'CREATE_NEW')).toEqual({ created: 2, updated: 0, skipped: 0, errors: [], notices: [] });

      const { rows } = await mods.pool.query<{ id: string; name: string }>('SELECT id, name FROM channels WHERE name = ANY($1) AND deleted_at IS NULL', [[target.name, router.name]]);
      made.push(...rows.map((r) => r.id));
      const [copy, routerCopy] = [target.name, router.name].map((name) => rows.find((r) => r.name === name)!.id) as [string, string];
      expect([copy, routerCopy]).not.toContain(target.id);
      expect(unwrap(await mods.ChannelService.getById(routerCopy)).destinations[0]!.properties['targetChannelId']).toBe(copy);
      expect((await row(target.id))?.deleted).toBe(true);
      expect((await mods.pool.query('SELECT 1 FROM messages WHERE channel_id = $1', [copy])).rowCount).toBe(0);
    });
  });

  describe.each(['SKIP', 'OVERWRITE'] as const)('%s', (mode) => {
    it('brings the channel back under its id with the file\'s settings, its messages and its destinations\' numbers', async () => {
      const file = await exported();
      const inside = await group();
      await moveTo(inside, file.id);
      const kept = await message(file.id, 'SENT');
      const before = await row(file.id);
      await del(file.id);
      const swapped = { ...file, description: 'from the file', destinations: [...file.destinations].reverse() };

      const result = await run([swapped], mode);

      expect(result).toMatchObject({ created: 1, updated: 0, skipped: 0, errors: [] });
      expect(result.notices).toEqual([expect.stringMatching(new RegExp(`^Channel "${file.name}" was deleted here on \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC and is back under its ID, with the messages that were kept, in the channel groups it was in$`))]);
      expect(await groupsOf(file.id)).toEqual([inside]);
      expect(await row(file.id)).toEqual({ deleted: false, enabled: true, description: 'from the file', revision: before!.revision + 1 });
      expect(numbered(unwrap(await mods.ChannelService.getById(file.id)))).toEqual([[2, 'Clinic'], [1, 'Lab']]);
      expect((await mods.pool.query<{ id: string }>('SELECT id FROM messages WHERE channel_id = $1', [file.id])).rows.map((r) => Number(r.id))).toEqual([kept]);
    });
  });

  it('leaves a channel that is here alone with Skip', async () => {
    const file = await exported();
    expect(await run([{ ...file, description: 'changed' }], 'SKIP')).toEqual({ created: 0, updated: 0, skipped: 1, errors: [], notices: [] });
    expect((await row(file.id))?.description).not.toBe('changed');
  });

  it('says how many messages are not delivered: those on a queue and those a crash left unprocessed', async () => {
    const file = await exported();
    await message(file.id, 'QUEUED');
    await message(file.id, 'QUEUED', false);
    await message(file.id, 'SENT', false);
    await message(file.id, 'SENT');
    await del(file.id);

    const { notices } = await run([file], 'OVERWRITE');

    expect(notices).toEqual([expect.stringContaining('Messages not delivered yet: 3. Once it is deployed and started,')]);
  });

  it('gives no new destination the number of one that is gone, which messages are kept under', async () => {
    const file = await exported();
    await message(file.id, 'SENT');
    await del(file.id);
    const { id: _id, ...clinic } = file.destinations[1]!;
    const replaced = { ...file, destinations: [{ ...clinic, name: 'Archive' }] };

    await run([replaced], 'OVERWRITE');

    const [archive] = unwrap(await mods.ChannelService.getById(file.id)).destinations;
    expect(archive?.name).toBe('Archive');
    expect(archive?.metaDataId).toBe(3);
  });

  it('gives a channel whose partitions are gone new ones', async () => {
    const file = await exported();
    await del(file.id);
    unwrap(await mods.PartitionManagerService.dropPartitions(file.id));

    await run([file], 'OVERWRITE');

    const { rows } = await mods.pool.query<{ part: string | null }>('SELECT to_regclass($1)::text AS part', [`messages_p_${file.id.replaceAll('-', '_')}`]);
    expect(rows[0]?.part).not.toBeNull();
  });

  it('says the name the deleted channel had when the file has another', async () => {
    const file = await exported();
    await del(file.id);
    const { notices } = await run([{ ...file, name: `${file.name}-renamed` }], 'OVERWRITE');
    expect(notices).toEqual([expect.stringContaining(`Channel "${file.name}-renamed", then named "${file.name}", was deleted here`)]);
  });

  it('brings back one whose messages are in the default partition', async () => {
    const file = await exported();
    await del(file.id);
    unwrap(await mods.PartitionManagerService.dropPartitions(file.id));
    const kept = await message(file.id, 'SENT');

    expect(await run([file], 'OVERWRITE')).toMatchObject({ created: 1, errors: [] });
    expect((await mods.pool.query<{ id: string }>('SELECT id FROM messages WHERE channel_id = $1', [file.id])).rows.map((r) => Number(r.id))).toEqual([kept]);
  });

  it('has a restart deploy it only once someone has deployed it again', async () => {
    const file = await exported();
    await mods.pool.query(`INSERT INTO channel_deployments (channel_id, channel_revision, format, channel, code_templates, global_scripts) VALUES ($1, 1, 1, '{}', '[]', '{}')`, [file.id]);
    await del(file.id);

    await run([file], 'OVERWRITE');

    const { rows } = await mods.pool.query<{ undeployed: boolean }>('SELECT undeployed_at IS NOT NULL AS undeployed FROM channel_deployments WHERE channel_id = $1', [file.id]);
    expect(rows).toEqual([{ undeployed: true }]);
  });

  it('records who brought it back', async () => {
    const file = await exported();
    await del(file.id);
    await run([file], 'OVERWRITE');
    await expect.poll(async () => (await mods.pool.query<{ user_id: string }>(
      `SELECT user_id FROM events WHERE name = 'CHANNEL_UNDELETED' AND channel_id = $1`, [file.id])).rows).toEqual([{ user_id: actor.userId }]);
  });

  it('holds a Mirth channel that needs a decision first, though the deleted one was enabled', async () => {
    const file = await exported();
    await del(file.id);
    const result = unwrap(await importer.importChannels([{ ...file, enabled: false }], 'OVERWRITE', actor, { holds: { [file.id]: ['a setting was not carried'] } }));
    expect(result).toMatchObject({ created: 1, errors: [] });
    expect((await row(file.id))?.enabled).toBe(false);
  });

  describe('a restore', () => {
    it('brings it back with its enabled flag, and says so in the channels section', async () => {
      const file = await exported();
      const { backup } = unwrap(await backups.exportBackup('integration test', actor));
      const read = serverBackupSchema.parse(JSON.parse(JSON.stringify(backup)));
      await del(file.id);
      const result = unwrap(await backups.restoreBackup({
        ...read, channels: read.channels.filter((c) => c.id === file.id),
        codeTemplateLibraries: [], codeTemplates: [], alerts: [], users: [], settings: [], resources: [], channelGroups: [], tags: [],
        channelDependencies: [], configMap: [], globalMap: [], groupMemberships: [], tagAssignments: [],
      }, 'SKIP', actor));
      expect(result.sections.find((s) => s.section === 'channels')).toEqual({
        section: 'channels', created: 1, updated: 0, skipped: 0, errors: [], notices: [expect.stringContaining(`Channel "${file.name}" was deleted here`)],
      });
      expect(await row(file.id)).toMatchObject({ deleted: false, enabled: true });
    });
  });

  describe('who may', () => {
    it('is a writer of a group it was in, and it stays in that group', async () => {
      const file = await exported();
      const [inside, other] = [await group(), await group()];
      await moveTo(inside, file.id);
      await message(file.id, 'SENT');
      await del(file.id);

      const refused = await run([file], 'OVERWRITE', await writerOf(other));
      expect(refused).toMatchObject({ created: 0, notices: [], errors: [
        `Channel "${file.name}": not imported; a channel with its ID was deleted here, and you cannot change that channel. Import this one as a new channel`,
      ] });
      expect((await row(file.id))?.deleted).toBe(true);

      expect(await run([file], 'OVERWRITE', await writerOf(inside))).toMatchObject({ created: 1, errors: [] });
      expect(await groupsOf(file.id)).toEqual([inside]);
    });

    it('leaves one that was in no group in none, whatever group new channels go to, and says so', async () => {
      const file = await exported();
      const chosen = await group();
      await mods.pool.query('DELETE FROM channel_group_members WHERE channel_id = $1', [file.id]);
      await del(file.id);
      const { notices } = await run([file], 'OVERWRITE', actor, chosen);
      expect(notices).toEqual([expect.stringContaining('in no channel group, as before')]);
      expect(await groupsOf(file.id)).toEqual([]);
    });

    it('is not a writer of the group the request names, for one that was in no group', async () => {
      const file = await exported();
      const chosen = await group();
      await mods.pool.query('DELETE FROM channel_group_members WHERE channel_id = $1', [file.id]);
      await del(file.id);
      expect(await run([file], 'OVERWRITE', await writerOf(chosen), chosen)).toMatchObject({ created: 0, errors: [expect.stringContaining('you cannot change that channel')] });
      expect(await row(file.id)).toMatchObject({ deleted: true });
      expect(await groupsOf(file.id)).toEqual([]);
    });
  });

  it('does not replace a channel that someone else brought back in the meantime', async () => {
    const file = await exported();
    await del(file.id);
    const other = await mods.pool.connect();
    try {
      await other.query('BEGIN');
      await other.query('UPDATE channels SET deleted_at = NULL WHERE id = $1', [file.id]);
      const importing = run([{ ...file, description: 'second' }], 'OVERWRITE');
      await waitForBlocked(mods.pool, 'select "enabled", "deleted_at" from "channels"');
      await other.query('COMMIT');
      expect(await importing).toMatchObject({ created: 0, updated: 0, notices: [], errors: [`Channel "${file.name}": not imported; it was brought back while the import waited for it`] });
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
    expect((await row(file.id))?.description).not.toBe('second');
  });
});
