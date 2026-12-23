import { beforeAll, afterAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { describeIntegration, loadServerModules, madeUpChannelIds, unwrap, type ServerModules } from './_setup.js';

const DAY_MS = 86_400_000;

describeIntegration('DataPruner (real Postgres)', () => {
  let mods: ServerModules;
  const channelIds = madeUpChannelIds(() => mods);

  beforeAll(async () => {
    mods = await loadServerModules();
  });

  afterAll(async () => {
    await channelIds.removeAll();
    await mods?.pool.end();
  });

  async function seedMessage(
    channelId: string,
    ageDays: number,
    state: { processed?: boolean; destinationStatus?: 'SENT' | 'QUEUED' | 'PENDING' | 'ERROR' } = {},
  ): Promise<number> {
    const { db, schema, MessageService } = mods;
    const receivedAt = new Date(Date.now() - ageDays * DAY_MS);
    const [row] = await db
      .insert(schema.messages)
      .values({ channelId, serverId: 'itest', receivedAt, processed: state.processed ?? true })
      .returning({ id: schema.messages.id });
    const messageId = row!.id;

    unwrap(await MessageService.createConnectorMessage(channelId, messageId, 0, 'source', 'SENT'));
    if (state.destinationStatus) {
      unwrap(await MessageService.createConnectorMessage(channelId, messageId, 1, 'dest', state.destinationStatus));
    }
    unwrap(await MessageService.storeContent(channelId, messageId, 0, 1, 'MSH|^~\\&|', 'HL7V2'));
    unwrap(await MessageService.storeAttachment(channelId, messageId, randomUUID(), 'text/plain', 'PHI', 3, false));
    return messageId;
  }

  // Guards the `ANY(${ids}::bigint[])` cast in message-delete-helper.ts: an
  // untyped JS array fails in Postgres with "malformed array literal", which
  // mock-DB unit tests never see.
  it('pruneChannel deletes aged-out messages and their child rows in one transaction', async () => {
    const { db, schema, eq, and, DataPrunerService } = mods;
    const channelId = channelIds.next();
    const oldId = await seedMessage(channelId, 40);
    const recentId = await seedMessage(channelId, 1);

    const result = await DataPrunerService.pruneChannel(channelId, 30);

    expect(result.ok).toBe(true);

    const remaining = await db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .where(eq(schema.messages.channelId, channelId));
    expect(remaining.map((r) => r.id)).toEqual([recentId]);

    const orphanContent = await db
      .select({ messageId: schema.messageContent.messageId })
      .from(schema.messageContent)
      .where(and(eq(schema.messageContent.channelId, channelId), eq(schema.messageContent.messageId, oldId)));
    expect(orphanContent).toHaveLength(0);

    const keptContent = await db
      .select({ messageId: schema.messageContent.messageId })
      .from(schema.messageContent)
      .where(and(eq(schema.messageContent.channelId, channelId), eq(schema.messageContent.messageId, recentId)));
    expect(keptContent.length).toBeGreaterThan(0);

    const attachments = await db.select({ messageId: schema.messageAttachments.messageId }).from(schema.messageAttachments).where(eq(schema.messageAttachments.channelId, channelId));
    expect(attachments).toEqual([{ messageId: recentId }]);
  });

  async function remainingIds(channelId: string): Promise<number[]> {
    const { db, schema, eq } = mods;
    const rows = await db.select({ id: schema.messages.id }).from(schema.messages).where(eq(schema.messages.channelId, channelId));
    return rows.map((r) => r.id).sort((a, b) => a - b);
  }

  // One bind parameter per message id hit Postgres's 65,535-parameter limit, so a
  // channel with more aged-out messages than that could never be pruned at all.
  it('prunes a channel with more aged-out messages than one statement can bind', async () => {
    const { db, sql, DataPrunerService } = mods;
    const channelId = channelIds.next();
    const total = 70_000;
    await db.execute(sql`
      INSERT INTO messages (channel_id, server_id, received_at, processed)
      SELECT ${channelId}::uuid, 'itest', now() - interval '40 days', true
      FROM generate_series(1, ${total})
    `);
    const recentId = await seedMessage(channelId, 1);

    const result = await DataPrunerService.pruneChannel(channelId, 30);

    expect(result.ok ? result.value.deletedCount : result.error.message).toBe(total);
    expect(await remainingIds(channelId)).toEqual([recentId]);
  });

  it('keeps an aged-out message that has not finished processing', async () => {
    const { DataPrunerService } = mods;
    const channelId = channelIds.next();
    const finished = await seedMessage(channelId, 40, { destinationStatus: 'SENT' });
    const errored = await seedMessage(channelId, 40, { destinationStatus: 'ERROR' });
    const unprocessed = await seedMessage(channelId, 40, { processed: false });
    const queued = await seedMessage(channelId, 40, { destinationStatus: 'QUEUED' });
    const pending = await seedMessage(channelId, 40, { destinationStatus: 'PENDING' });

    const result = unwrap(await DataPrunerService.pruneChannel(channelId, 30));

    expect(result.deletedCount).toBe(2);
    expect(await remainingIds(channelId)).toEqual([unprocessed, queued, pending].sort((a, b) => a - b));
    expect([finished, errored]).not.toEqual(expect.arrayContaining(await remainingIds(channelId)));
  });

  // Between the read of what is old and its deletion, a resend can put a message back on its queue (#403).
  it('keeps a message that a resend is putting on its queue, and prunes the others', async () => {
    const { pool, DataPrunerService } = mods;
    const channelId = channelIds.next();
    const resent = await seedMessage(channelId, 40, { destinationStatus: 'ERROR' });
    await seedMessage(channelId, 40, { destinationStatus: 'ERROR' });
    const resend = await pool.connect();
    try {
      await resend.query('BEGIN');
      await resend.query(`UPDATE connector_messages SET status = 'QUEUED' WHERE channel_id = $1 AND message_id = $2 AND meta_data_id = 1`, [channelId, resent]);

      expect(unwrap(await DataPrunerService.pruneChannel(channelId, 30)).deletedCount).toBe(1);
    } finally {
      await resend.query('COMMIT');
      resend.release();
    }
    expect(await remainingIds(channelId)).toEqual([resent]);
  });

  async function insertChannel(settings: { readonly pruningEnabled: boolean; readonly pruningMaxAgeDays?: number }): Promise<string> {
    const { db, schema } = mods;
    const [channel] = await db
      .insert(schema.channels)
      .values({
        id: channelIds.next(), name: `itest-prune-${randomUUID().slice(0, 8)}`, sourceConnectorType: 'HTTP', sourceConnectorProperties: {},
        inboundDataType: 'HL7V2', outboundDataType: 'HL7V2', ...settings,
      } as never)
      .returning({ id: schema.channels.id });
    return channel!.id;
  }

  it('counts only messages it would actually prune in the statistics', async () => {
    const { DataPrunerService } = mods;
    const channelId = await insertChannel({ pruningEnabled: true, pruningMaxAgeDays: 30 });
    await seedMessage(channelId, 40);
    await seedMessage(channelId, 40, { destinationStatus: 'QUEUED' });
    await seedMessage(channelId, 1);

    const stats = unwrap(await DataPrunerService.getStatistics());

    expect(stats.find((s) => s.channelId === channelId)?.prunableCount).toBe(1);
    const all = unwrap(await DataPrunerService.pruneAll());
    expect(all.failedChannelIds).toEqual([]);
    expect(await remainingIds(channelId)).toHaveLength(2);
  });

  it('goes on pruning a deleted channel by the settings it had (#202)', async () => {
    const { ChannelService, DataPrunerService } = mods;
    const ten = await insertChannel({ pruningEnabled: true, pruningMaxAgeDays: 10 });
    const noAge = await insertChannel({ pruningEnabled: true });
    const off = await insertChannel({ pruningEnabled: false, pruningMaxAgeDays: 10 });
    const kept: Record<string, number[]> = {};
    for (const id of [ten, noAge, off]) {
      const old = await seedMessage(id, 40);
      const inBetween = await seedMessage(id, 20);
      const recent = await seedMessage(id, 5);
      const unfinished = [await seedMessage(id, 40, { processed: false }), await seedMessage(id, 40, { destinationStatus: 'QUEUED' })];
      kept[id] = id === off ? [old, inBetween, recent, ...unfinished] : id === ten ? [recent, ...unfinished] : [inBetween, recent, ...unfinished];
      unwrap(await ChannelService.delete(id));
    }

    const stats = new Map(unwrap(await DataPrunerService.getStatistics()).map((s) => [s.channelId, s.prunableCount]));
    expect([ten, noAge, off].map((id) => stats.get(id))).toEqual([2, 1, undefined]);
    expect(unwrap(await DataPrunerService.pruneAll()).failedChannelIds).toEqual([]);

    for (const id of [ten, noAge, off]) expect(await remainingIds(id)).toEqual(kept[id]);
  });
});
