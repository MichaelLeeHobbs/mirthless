import { beforeAll, afterAll, afterEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { MessageStatus } from '@galvanigraph/core-models';
import { deleteTestChannel, describeIntegration, heldTransactions, insertTestChannel, loadServerModules, unwrap, waitForBlocked, type ServerModules } from './_setup.js';

describeIntegration('CrossChannelSearchService (real Postgres)', () => {
  let mods: ServerModules;
  const channelIds: string[] = [];
  const held = heldTransactions(() => mods.pool);

  beforeAll(async () => {
    mods = await loadServerModules();
  });

  afterEach(async () => {
    await held.endAll();
    const { db, schema, eq } = mods;
    for (const id of channelIds.splice(0)) {
      await db.delete(schema.messages).where(eq(schema.messages.channelId, id));
    }
  });

  afterAll(async () => {
    await mods?.pool.end();
  });

  /** metaDataId 0 is the source. */
  async function seedMessage(
    channelId: string,
    connectors: ReadonlyArray<{ metaDataId: number; name: string; status: MessageStatus }>,
  ): Promise<number> {
    const { db, schema, MessageService } = mods;
    const [row] = await db
      .insert(schema.messages)
      .values({ channelId, serverId: 'itest' })
      .returning({ id: schema.messages.id });
    const messageId = row!.id;
    for (const c of connectors) {
      unwrap(await MessageService.createConnectorMessage(channelId, messageId, c.metaDataId, c.name, c.status));
    }
    return messageId;
  }

  it('surfaces a DESTINATION-only error and displays the errored connector', async () => {
    const channelId = randomUUID();
    channelIds.push(channelId);
    const failedId = await seedMessage(channelId, [
      { metaDataId: 0, name: 'TCP Listener', status: 'SENT' },
      { metaDataId: 1, name: 'HTTP Writer', status: 'ERROR' },
    ]);
    // A fully-successful message must NOT appear in the ERROR triage.
    await seedMessage(channelId, [
      { metaDataId: 0, name: 'TCP Listener', status: 'SENT' },
      { metaDataId: 1, name: 'HTTP Writer', status: 'SENT' },
    ]);

    const result = unwrap(await mods.CrossChannelSearchService.search({
      status: 'ERROR', channelIds: channelId, limit: 50, offset: 0,
    }));

    expect(result.total).toBe(1);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.messageId).toBe(failedId);
    expect(result.items[0]!.status).toBe('ERROR');
    expect(result.items[0]!.connectorName).toBe('HTTP Writer');
  });

  it('does not list a message whose only errors are on a different status filter', async () => {
    const channelId = randomUUID();
    channelIds.push(channelId);
    await seedMessage(channelId, [
      { metaDataId: 0, name: 'TCP Listener', status: 'SENT' },
      { metaDataId: 1, name: 'HTTP Writer', status: 'QUEUED' },
    ]);

    const errored = unwrap(await mods.CrossChannelSearchService.search({
      status: 'ERROR', channelIds: channelId, limit: 50, offset: 0,
    }));
    expect(errored.total).toBe(0);

    const queued = unwrap(await mods.CrossChannelSearchService.search({
      status: 'QUEUED', channelIds: channelId, limit: 50, offset: 0,
    }));
    expect(queued.total).toBe(1);
    expect(queued.items[0]!.status).toBe('QUEUED');
  });

  it('shows for each message the connector with the wanted status, a failed one when none is asked for, else the source', async () => {
    const channelId = randomUUID();
    channelIds.push(channelId);
    const source = { metaDataId: 0, name: 'Source', status: 'SENT' } as const;
    const failed = await seedMessage(channelId, [source, { metaDataId: 1, name: 'Waits', status: 'QUEUED' }, { metaDataId: 2, name: 'Failed', status: 'ERROR' }]);
    const waits = await seedMessage(channelId, [{ metaDataId: 1, name: 'Waits', status: 'QUEUED' }, source]);
    const none = await seedMessage(channelId, []);
    const shown = async (status?: string): Promise<ReadonlyMap<number, unknown>> => {
      const { items } = unwrap(await mods.CrossChannelSearchService.search({ channelIds: channelId, limit: 50, offset: 0, ...(status === undefined ? {} : { status }) }));
      return new Map(items.map((i) => [i.messageId, [i.connectorName, i.status]]));
    };

    expect(await shown()).toEqual(new Map([[failed, ['Failed', 'ERROR']], [waits, ['Source', 'SENT']], [none, [null, null]]]));
    expect(await shown('QUEUED')).toEqual(new Map([[failed, ['Waits', 'QUEUED']], [waits, ['Waits', 'QUEUED']]]));
  });

  it('shows a message its own channel\'s connector when another channel has one with the same id', async () => {
    const [chA, chB] = [randomUUID(), randomUUID()];
    channelIds.push(chA, chB);
    const id = await seedMessage(chA, [{ metaDataId: 1, name: 'A dest', status: 'ERROR' }]);
    await mods.pool.query(`INSERT INTO messages (id, channel_id, server_id) VALUES ($1, $2, 'itest')`, [id, chB]);
    unwrap(await mods.MessageService.createConnectorMessage(chB, id, 1, 'B dest', 'ERROR'));

    const { items } = unwrap(await mods.CrossChannelSearchService.search({ channelIds: `${chA},${chB}`, limit: 50, offset: 0 }));

    expect(new Map(items.map((i) => [i.channelId, i.connectorName]))).toEqual(new Map([[chA, 'A dest'], [chB, 'B dest']]));
  });

  it('shows the connectors as they were when the messages were read', async () => {
    const channelId = randomUUID();
    channelIds.push(channelId);
    await seedMessage(channelId, [{ metaDataId: 0, name: 'Source', status: 'SENT' }, { metaDataId: 1, name: 'dest', status: 'SENT' }]);
    const change = await held.hold('LOCK TABLE ONLY connector_messages IN ACCESS EXCLUSIVE MODE');
    const searching = mods.CrossChannelSearchService.search({ channelIds: channelId, limit: 50, offset: 0 });
    await waitForBlocked(mods.pool, 'select distinct on');
    await change.query(`UPDATE connector_messages SET status = 'ERROR' WHERE channel_id = $1 AND meta_data_id = 1`, [channelId]);
    await held.end(change, 'COMMIT');

    expect(unwrap(await searching).items.map((i) => [i.connectorName, i.status])).toEqual([['Source', 'SENT']]);
  });

  it('is read without JIT, which took longer than the statements (#603)', async () => {
    expect((await mods.pool.query('SHOW jit')).rows).toEqual([{ jit: 'off' }]);
  });

  it('filters by channelIds (only the requested channel is returned)', async () => {
    const chA = randomUUID();
    const chB = randomUUID();
    channelIds.push(chA, chB);
    await seedMessage(chA, [{ metaDataId: 1, name: 'A dest', status: 'ERROR' }]);
    await seedMessage(chB, [{ metaDataId: 1, name: 'B dest', status: 'ERROR' }]);

    const result = unwrap(await mods.CrossChannelSearchService.search({
      status: 'ERROR', channelIds: chA, limit: 50, offset: 0,
    }));
    expect(result.total).toBe(1);
    expect(result.items[0]!.channelId).toBe(chA);
  });

  it('lists the messages of a deleted channel, and says that it is deleted (#202)', async () => {
    const live = randomUUID();
    const deleted = randomUUID();
    const noRow = randomUUID();
    channelIds.push(live, deleted, noRow);
    for (const id of [live, deleted]) await insertTestChannel(mods, id);
    try {
      for (const id of [live, deleted, noRow]) await seedMessage(id, [{ metaDataId: 1, name: 'dest', status: 'ERROR' }]);
      unwrap(await mods.ChannelService.delete(deleted));

      const { items } = unwrap(await mods.CrossChannelSearchService.search({ channelIds: `${live},${deleted},${noRow}`, limit: 50, offset: 0 }));

      expect(new Map(items.map((i) => [i.channelId, [i.channelName, i.channelDeleted]]))).toEqual(new Map([
        [live, [`itest-${live}`, false]],
        [deleted, [`itest-${deleted}`, true]],
        [noRow, ['Unknown', true]],
      ]));
    } finally {
      for (const id of [live, deleted]) await deleteTestChannel(mods, id);
    }
  });
});
