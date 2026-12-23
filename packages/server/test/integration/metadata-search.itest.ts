import { beforeAll, afterAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { desc, sql } from 'drizzle-orm';
import { createChannelSchema, messageSearchQuerySchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, unwrap, type ServerModules } from './_setup.js';

describeIntegration('Message search by custom metadata (real Postgres)', () => {
  let mods: ServerModules;
  let MessageQueryService: typeof import('../../src/services/message-query.service.js').MessageQueryService;
  const channelId = randomUUID();
  const ids: Record<string, number> = {};

  beforeAll(async () => {
    mods = await loadServerModules();
    ({ MessageQueryService } = await import('../../src/services/message-query.service.js'));
    const rows = [['first', { ACCESSION: 'ACC-1', SITE: 'NORTH' }], ['second', { ACCESSION: 'ACC-2', SITE: 'NORTH' }], ['bare', null]] as const;
    for (const [name, metadata] of rows) {
      const { messageId } = unwrap(await mods.MessageService.createMessage(channelId, 'itest'));
      if (metadata) unwrap(await mods.MessageService.storeCustomMetadata(channelId, messageId, 0, metadata));
      ids[name] = messageId;
    }
    // Storing again replaces the values.
    unwrap(await mods.MessageService.storeCustomMetadata(channelId, ids['second']!, 0, { ACCESSION: 'ACC-2', SITE: 'SOUTH' }));
  });

  afterAll(async () => {
    if (mods) await deleteTestChannel(mods, channelId);
    await mods?.pool.end();
  });

  async function search(query: Record<string, string>): Promise<ReadonlyArray<{ messageId: number; metaData: Readonly<Record<string, unknown>> }>> {
    const page = unwrap(await MessageQueryService.searchMessages(channelId, messageSearchQuerySchema.parse({ ...query, sortDir: 'asc', sort: 'messageId' })));
    return page.items;
  }

  it('finds only the message whose column equals the value, with its column values', async () => {
    expect(await search({ metaDataColumn: 'ACCESSION', metaDataValue: 'ACC-2' }))
      .toEqual([expect.objectContaining({ messageId: ids['second'], metaData: { ACCESSION: 'ACC-2', SITE: 'SOUTH' } })]);
  });

  it('finds the messages that have a column when no value is given', async () => {
    expect((await search({ metaDataColumn: 'SITE' })).map((m) => m.messageId)).toEqual([ids['first'], ids['second']]);
  });

  it('treats the column name and value as data, not SQL', async () => {
    expect(await search({ metaDataColumn: "ACCESSION' OR '1'='1", metaDataValue: 'ACC-1' })).toEqual([]);
  });

  it('finds a number and a yes or no by what a person types', async () => {
    const other = randomUUID();
    const stored = async (metadata: Record<string, unknown>): Promise<number> => {
      const { messageId } = unwrap(await mods.MessageService.createMessage(other, 'itest'));
      unwrap(await mods.MessageService.storeCustomMetadata(other, messageId, 0, metadata));
      return messageId;
    };
    try {
      const [three, , asText] = [await stored({ COUNT: 3, STAT: true }), await stored({ COUNT: 30, STAT: false }), await stored({ COUNT: '3', STAT: 'true' })];
      const find = async (metaDataColumn: string, metaDataValue: string): Promise<number[]> =>
        unwrap(await MessageQueryService.searchMessages(other, messageSearchQuerySchema.parse({ metaDataColumn, metaDataValue, sort: 'messageId', sortDir: 'asc' }))).items.map((m) => m.messageId);

      expect(await find('COUNT', '3')).toEqual([three, asText]);
      expect(await find('COUNT', '3.0')).toEqual([three]);
      expect(await find('COUNT', ' 3 ')).toEqual([three, asText]);
      expect(await find('STAT', 'true')).toEqual([three, asText]);
      expect(await find('COUNT', '')).toEqual([]);
    } finally {
      await deleteTestChannel(mods, other);
    }
  });

  it.each([['asc', [2, 10, 10.5]], ['desc', [10.5, 10, 2]]] as const)('orders by a column, %s, with numbers as numbers and the messages without a value last', async (sortDir, expected) => {
    const other = randomUUID();
    try {
      for (const metadata of [{ COUNT: 10 }, null, { COUNT: 2 }, { SITE: 'NORTH' }, { COUNT: 10.5 }]) {
        const { messageId } = unwrap(await mods.MessageService.createMessage(other, 'itest'));
        if (metadata) unwrap(await mods.MessageService.storeCustomMetadata(other, messageId, 0, metadata));
        // What a destination stores is not what the list shows.
        unwrap(await mods.MessageService.storeCustomMetadata(other, messageId, 1, { COUNT: 1 }));
      }
      const { items, total } = unwrap(await MessageQueryService.searchMessages(other, messageSearchQuerySchema.parse({ sortMetaDataColumn: 'COUNT', sortDir })));
      expect(items.map((m) => m.metaData['COUNT'])).toEqual([...expected, undefined, undefined]);
      expect(total).toBe(5);
    } finally {
      await deleteTestChannel(mods, other);
    }
  });

  it('orders the messages that a filter leaves', async () => {
    const { items } = unwrap(await MessageQueryService.searchMessages(channelId, messageSearchQuerySchema.parse({ metaDataColumn: 'SITE', sortMetaDataColumn: 'ACCESSION', sortDir: 'desc' })));
    expect(items.map((m) => m.messageId)).toEqual([ids['second'], ids['first']]);
  });

  it('looks a rare value up, rather than read every message until it has a page of them', async () => {
    const { messageConditions } = await import('../../src/lib/message-filter.js');
    const { db, schema } = mods;
    const { id: other } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-rare-value-${randomUUID()}`, inboundDataType: 'RAW', outboundDataType: 'RAW',
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: {},
    }), await adminActor(mods.pool)));
    const partition = (table: string): string => `${table}_p_${other.replaceAll('-', '_')}`;
    try {
      await db.execute(sql`INSERT INTO messages (id, channel_id, server_id, received_at) SELECT g, ${other}, 'itest', now() - g * interval '1 second' FROM generate_series(1, 50000) g`);
      await db.execute(sql`INSERT INTO message_custom_metadata (channel_id, message_id, meta_data_id, metadata) SELECT ${other}, g, 0, jsonb_build_object('MRN', g::text) FROM generate_series(1, 50000) g`);
      await db.execute(sql.raw(`ANALYZE ${partition('messages')}, ${partition('message_custom_metadata')}`));

      const page = db.select({ id: schema.messages.id }).from(schema.messages)
        .where(messageConditions(other, messageSearchQuerySchema.parse({ metaDataColumn: 'MRN', metaDataValue: '4000' })))
        .orderBy(desc(schema.messages.receivedAt), desc(schema.messages.id)).limit(25);
      const { rows } = await db.execute<{ 'QUERY PLAN': string }>(sql`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${page}`);
      const scans = rows.map((r) => r['QUERY PLAN']).filter((line) => line.includes(` on ${partition('messages')}`));

      expect(await page).toEqual([{ id: 4000 }]);
      expect(scans).toEqual([expect.stringMatching(/actual rows=1(\.00)? /)]);
    } finally {
      await deleteTestChannel(mods, other);
    }
  });

  it('gives a message without metadata an empty record', async () => {
    const all = await search({});
    expect(all.find((m) => m.messageId === ids['bare'])?.metaData).toEqual({});
  });
});
