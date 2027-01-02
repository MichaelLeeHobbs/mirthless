// A new channel's partitions lock the message tables one after the other, until the channel is stored. What
// names several of them must wait for the first it needs and hold none of the later ones, or the two wait
// for each other and Postgres ends one of them (#602, D-434).

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { CONTENT_TYPE, channelExportSchema, createChannelSchema, type MessageStatus } from '@galvanigraph/core-models';
import type { Result } from 'stderr-lib';
import {
  adminActor, deleteTestChannel, describeIntegration, heldTransactions, insertTestChannel, loadServerModules, unwrap, waitForBlocked,
  type ServerModules, type TestActor,
} from './_setup.js';

describeIntegration('A new channel and what reads or writes several message tables (real Postgres)', () => {
  /** In the order `create_channel_partitions` takes them. */
  const TABLES = ['messages', 'connector_messages', 'message_content', 'message_statistics', 'message_attachments', 'message_custom_metadata'] as const;
  let mods: ServerModules;
  let actor: TestActor;
  let channelId: string;
  const held = heldTransactions(() => mods.pool);

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
  });

  beforeEach(async () => {
    // The sweep goes through the channels by id, and in one of another suite's it would wait elsewhere.
    channelId = `00000000${randomUUID().slice(8)}`;
    await insertTestChannel(mods, channelId);
    unwrap(await mods.PartitionManagerService.createPartitions(channelId));
  });

  afterEach(async () => {
    await held.endAll();
    await deleteTestChannel(mods, channelId);
  });

  afterAll(async () => {
    await mods?.pool.query('DELETE FROM users WHERE id = $1', [actor.userId]);
    await mods?.pool.end();
  });

  const lock = (tables: readonly string[]): string => `LOCK TABLE ONLY ${tables.join(', ONLY ')} IN ACCESS EXCLUSIVE MODE`;

  /** Runs `work` while a new channel has the tables up to `first`, and lets the channel take the others once `work` waits. */
  async function duringCreation<T>(first: (typeof TABLES)[number], work: () => Promise<T>, waitsWith = ''): Promise<T> {
    const taken = TABLES.indexOf(first) + 1;
    const creation = await held.hold(lock(TABLES.slice(0, taken)));
    const working = work();
    await waitForBlocked(mods.pool, waitsWith);
    const [created, worked] = await Promise.allSettled([
      creation.query(lock(TABLES.slice(taken))).then(() => held.end(creation, 'ROLLBACK')),
      working,
    ]);
    expect(created).toEqual({ status: 'fulfilled', value: undefined });
    if (worked.status === 'rejected') throw worked.reason;
    return worked.value;
  }

  async function message(source: MessageStatus, destination?: MessageStatus): Promise<number> {
    const { MessageService } = mods;
    const { messageId } = unwrap(await MessageService.createMessage(channelId, 'itest'));
    unwrap(await MessageService.createConnectorMessage(channelId, messageId, 0, 'Source', source));
    if (destination !== undefined) unwrap(await MessageService.createConnectorMessage(channelId, messageId, 1, 'Lab', destination));
    return messageId;
  }

  async function statuses(messageId: number): Promise<unknown[]> {
    return unwrap(await mods.MessageService.getConnectorMessages(channelId, messageId)).map((c) => c.status);
  }

  const processed = async (messageId: number): Promise<unknown> =>
    (await mods.pool.query<{ processed: boolean }>('SELECT processed FROM messages WHERE channel_id = $1 AND id = $2', [channelId, messageId])).rows[0]?.processed;

  it('the creation takes the tables in the order these tests go by', async () => {
    const { rows } = await mods.pool.query<{ source: string }>(`SELECT prosrc AS source FROM pg_proc WHERE proname = 'create_channel_partitions'`);
    const list = /ARRAY\[([^\]]*)\]/.exec(rows[0]!.source)![1]!;
    expect([...list.matchAll(/'(\w+)'/g)].map((m) => m[1])).toEqual(TABLES);
  });

  it('the dashboard\'s statistics are read', async () => {
    const { StatisticsService } = await import('../../src/services/statistics.service.js');
    await message('SENT', 'QUEUED');

    const read = unwrap(await duringCreation('connector_messages', () => StatisticsService.getAllChannelStatistics()));

    expect(read.find((c) => c.channelId === channelId)).toMatchObject({ queued: 1 });
  });

  it('the messages of all channels are searched', async () => {
    const messageId = await message('SENT');
    const found = unwrap(await duringCreation('messages', () => mods.CrossChannelSearchService.search({ limit: 25, offset: 0 }, [channelId])));
    expect(found.items.map((m) => m.messageId)).toEqual([messageId]);
  });

  it('the messages of a channel are listed by a metadata column', async () => {
    const { MessageQueryService } = await import('../../src/services/message-query.service.js');
    const messageId = await message('SENT');

    const found = unwrap(await duringCreation('messages', () => MessageQueryService.searchMessages(channelId, {
      status: ['SENT'], limit: 25, offset: 0, sort: 'receivedAt', sortMetaDataColumn: 'SITE', sortDir: 'asc',
    })));

    expect(found.items.map((m) => m.messageId)).toEqual([messageId]);
  });

  it.each([['whole', undefined], ['for a destination', [1]]])('the messages to reprocess are chosen, %s', async (_what, destinations) => {
    const { selectForReprocess, deliveredTo } = await import('../../src/services/reprocess-selection.js');
    const messageId = await message('SENT', 'ERROR');
    unwrap(await mods.MessageService.storeContent(channelId, messageId, destinations === undefined ? 0 : 1, destinations === undefined ? CONTENT_TYPE.RAW : CONTENT_TYPE.SENT, 'x', 'RAW'));
    unwrap(await mods.MessageService.markProcessed(channelId, messageId));
    const query = { channelId, input: { filter: { status: undefined }, destinations, again: false }, throughId: messageId, queuing: [1] };

    const { items } = await duringCreation('messages', () => selectForReprocess(mods.db, query));

    expect(items.map((i) => i.messageId)).toEqual([messageId]);
    expect(await duringCreation('messages', () => deliveredTo(mods.db, channelId, items))).toEqual(new Map());
  });

  it('a message is received', async () => {
    const { messageId } = unwrap(await duringCreation('messages', () =>
      mods.MessageService.initializeMessage(channelId, 'itest', 'Source', [{ metaDataId: 0, contentType: CONTENT_TYPE.RAW, content: 'PHI', dataType: 'RAW' }])));
    expect(await statuses(messageId)).toEqual(['RECEIVED']);
  });

  it('a message is finished, and counted', async () => {
    const messageId = await message('TRANSFORMED');

    unwrap(await duringCreation('messages', () => mods.MessageService.finalizeMessage(channelId, messageId, 'itest', 'SENT')));

    expect([await statuses(messageId), await processed(messageId)]).toEqual([['SENT'], true]);
    expect((await mods.pool.query('SELECT sent::int AS sent FROM message_statistics WHERE channel_id = $1 AND meta_data_id = 0', [channelId])).rows).toEqual([{ sent: 1 }]);
  });

  it.each<[string, MessageStatus, boolean, (id: number) => Promise<Result<unknown>>]>([
    ['resetToReceived', 'RECEIVED', false, (id) => mods.MessageService.resetToReceived(channelId, id)],
    ['failUnrouted', 'ERROR', true, (id) => mods.MessageService.failUnrouted(channelId, id, 'itest', { content: 'stopped too often', isEncrypted: false })],
  ])('crash recovery\'s %s takes a message', async (_action, status, isProcessed, take) => {
    const messageId = await message('TRANSFORMED');

    unwrap(await duringCreation('messages', () => take(messageId)));

    expect([await statuses(messageId), await processed(messageId)]).toEqual([[status], isProcessed]);
  });

  it('crash recovery reads what is unfinished', async () => {
    const messageId = await message('RECEIVED');

    const found = unwrap(await duringCreation('messages', () => mods.MessageService.getUnprocessedMessages(channelId, { afterId: 0, maxId: messageId }, 10)));

    expect(found.map((m) => [m.id, m.interruptedRuns])).toEqual([[messageId, 0]]);
  });

  it('a channel that handed a message on reads what became of it', async () => {
    const messageId = await message('SENT', 'ERROR');

    const state = unwrap(await duringCreation('messages', () => mods.MessageService.sourceState(channelId, messageId)));

    expect(state).toMatchObject({ status: 'SENT', routed: true });
  });

  it('whether an input is done with is looked up', async () => {
    const { inputStates } = await import('../../src/services/input-state.js');
    const messageId = await message('SENT', 'SENT');
    unwrap(await mods.MessageService.markProcessed(channelId, messageId));
    const { correlationId } = unwrap(await mods.MessageService.originOf(channelId, messageId))!;

    const states = unwrap(await duringCreation('messages', () => inputStates(channelId, [correlationId])));

    expect(states).toEqual(new Map([[correlationId, 'DONE']]));
  });

  it('messages are deleted', async () => {
    const { deleteMessagesByIds } = await import('../../src/services/message-delete-helper.js');
    const messageId = await message('SENT');
    unwrap(await mods.MessageService.markProcessed(channelId, messageId));

    await duringCreation('messages', () => deleteMessagesByIds(channelId, [messageId], { unfinished: () => false, queued: false }));

    expect(await processed(messageId)).toBeUndefined();
  });

  /** In place of the test's channel: a whole one, as the API makes it. */
  async function withStoredChannel(work: () => Promise<void>): Promise<void> {
    const channel = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-602-${randomUUID()}`, enabled: true, inboundDataType: 'RAW', outboundDataType: 'RAW',
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];', pollingIntervalMs: 600_000 },
      destinations: [{ name: 'Lab', enabled: true, connectorType: 'JAVASCRIPT', queueMode: 'ALWAYS', properties: { script: "return 'ok';" } }],
    }), actor));
    const before = channelId;
    channelId = channel.id;
    try {
      await work();
    } finally {
      await held.endAll();
      await deleteTestChannel(mods, channelId);
      channelId = before;
    }
  }

  it('a destination is resent to', async () => {
    const { DeploymentService } = await import('../../src/services/deployment.service.js');
    const { MessageReprocessService } = await import('../../src/services/message-reprocess.service.js');
    const { getEngine } = await import('../../src/engine.js');
    await withStoredChannel(async () => {
      const messageId = await message('SENT', 'ERROR');
      unwrap(await mods.MessageService.storeContent(channelId, messageId, 1, CONTENT_TYPE.SENT, 'PHI', 'RAW'));
      unwrap(await mods.MessageService.markProcessed(channelId, messageId));
      try {
        unwrap(await DeploymentService.deploy(channelId, actor));
        if (getEngine().getRuntime(channelId)!.runtime.getState() !== 'STARTED') unwrap(await DeploymentService.start(channelId, actor));

        const resent = await duringCreation('messages', () => MessageReprocessService.resendDestination(channelId, messageId, 1, actor), 'select "connector_messages"."status"');
        expect(unwrap(resent)).toMatchObject({ status: 'QUEUED' });
      } finally {
        await held.endAll();
        await getEngine().dispose();
      }
    });
  });

  it('an import brings a deleted channel back', async () => {
    const { ChannelExportService } = await import('../../src/services/channel-export.service.js');
    const { ChannelImportService } = await import('../../src/services/channel-import.service.js');
    await withStoredChannel(async () => {
      await message('SENT', 'QUEUED');
      const file = channelExportSchema.parse(JSON.parse(JSON.stringify(unwrap(await ChannelExportService.exportChannel(channelId)))));
      unwrap(await mods.ChannelService.delete(channelId));

      const imported = unwrap(await duringCreation('messages', () => ChannelImportService.importChannels(file.channels, 'OVERWRITE', actor, {})));

      expect(imported).toMatchObject({ created: 1, errors: [], notices: [expect.stringContaining('Messages not delivered yet: 1.')] });
    });
  });

  it('rows that a deleted message left behind are deleted', async () => {
    const { sweepLeftoverRows } = await import('../../src/services/leftover-rows.js');
    const messageId = await message('SENT');
    await mods.pool.query('DELETE FROM messages WHERE channel_id = $1 AND id = $2', [channelId, messageId]);
    await message('SENT');
    // It leaves what is younger than a day, going by the messages of every channel.
    await mods.pool.query(`UPDATE messages SET received_at = now() - interval '2 days' WHERE received_at > now() - interval '2 days'`);
    // The sweep reads `messages` before it deletes, so a creation that began first would stop it there.
    const beforeDelete = await held.hold('LOCK TABLE ONLY connector_messages IN ACCESS EXCLUSIVE MODE');
    const sweeping = sweepLeftoverRows(3_600_000);
    await waitForBlocked(mods.pool, '%SELECT max(message_id)');

    const swept = await duringCreation('messages', async () => {
      await held.end(beforeDelete, 'ROLLBACK');
      return sweeping;
    }, '%DELETE FROM');

    expect(swept).toMatchObject({ failed: false });
    expect(await statuses(messageId)).toEqual([]);
  });
});
