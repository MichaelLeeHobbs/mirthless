// Rows with one time or one name have no order of their own, so a page can repeat one and leave another out (#613).
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { deleteTestChannel, describeIntegration, insertTestChannel, loadServerModules, unwrap, type ServerModules } from './_setup.js';

const COUNT = 40;
const PAGE = 7;
/** Later than anything else in the database, so that a list without a filter starts with these. */
const AT = new Date('2099-01-02T03:04:05.678Z');
/** 1 to 40, stored in an order that no index gives. */
const STORED = Array.from({ length: COUNT }, (_, i) => ((i + 1) * 7) % (COUNT + 1));
const DESCENDING = [...STORED].sort((a, b) => b - a);

async function pages<T>(read: (offset: number, page: number) => Promise<readonly T[]>, total: number): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; (page - 1) * PAGE < total; page += 1) all.push(...await read((page - 1) * PAGE, page));
  return all;
}

describeIntegration('a list read page by page, of rows that nothing but their id tells apart (real Postgres)', () => {
  let mods: ServerModules;
  const channelIds: string[] = [];

  beforeAll(async () => { mods = await loadServerModules(); });

  afterEach(async () => {
    const { db, schema, eq } = mods;
    for (const id of channelIds.splice(0)) {
      await db.delete(schema.events).where(eq(schema.events.channelId, id));
      await deleteTestChannel(mods, id);
    }
  });

  afterAll(async () => { await mods?.pool.end(); });

  function newChannelId(): string {
    const id = randomUUID();
    channelIds.push(id);
    return id;
  }

  async function messagesOfOneTime(channelId: string): Promise<void> {
    await mods.db.insert(mods.schema.messages).values(STORED.map((id) => ({ id, channelId, serverId: 'itest', receivedAt: AT })));
  }

  it('Traffic shows each message once, by message id and then by channel', async () => {
    const both = [newChannelId(), newChannelId()].sort();
    for (const id of both) await messagesOfOneTime(id);

    const read = await pages(async (offset) => unwrap(await mods.CrossChannelSearchService.search({ channelIds: both.join(','), limit: PAGE, offset })).items, COUNT * 2);

    expect(read.map((m) => [m.messageId, m.channelId])).toEqual(DESCENDING.flatMap((id) => both.map((channelId) => [id, channelId])));
  });

  it.each([['desc', DESCENDING], ['asc', [...DESCENDING].reverse()]] as const)('the message browser shows each message of a channel once, %s', async (sortDir, expected) => {
    const { MessageQueryService } = await import('../../src/services/message-query.service.js');
    const channelId = newChannelId();
    await messagesOfOneTime(channelId);

    const read = await pages(async (offset) => unwrap(await MessageQueryService.searchMessages(channelId, { status: undefined, limit: PAGE, offset, sort: 'receivedAt', sortDir })).items, COUNT);

    expect(read.map((m) => m.messageId)).toEqual(expected);
  });

  it('the message browser and Traffic show each message with a status once', async () => {
    const { MessageQueryService } = await import('../../src/services/message-query.service.js');
    const channelId = newChannelId();
    await messagesOfOneTime(channelId);
    await mods.db.insert(mods.schema.connectorMessages).values(STORED.map((messageId) => ({ channelId, messageId, metaDataId: 1, status: 'ERROR' })));

    const list = await pages(async (offset) => unwrap(await MessageQueryService.searchMessages(channelId, { status: ['ERROR'], limit: PAGE, offset, sort: 'receivedAt', sortDir: 'desc' })).items, COUNT);
    const traffic = await pages(async (offset) => unwrap(await mods.CrossChannelSearchService.search({ channelIds: channelId, status: 'ERROR', limit: PAGE, offset })).items, COUNT);

    expect(list.map((m) => m.messageId)).toEqual(DESCENDING);
    expect(traffic.map((m) => m.messageId)).toEqual(DESCENDING);
  });

  it.each([['desc', DESCENDING], ['asc', [...DESCENDING].reverse()]] as const)('the message browser shows each message once by a metadata column that has one value, %s', async (sortDir, expected) => {
    const { MessageQueryService } = await import('../../src/services/message-query.service.js');
    const channelId = newChannelId();
    await messagesOfOneTime(channelId);
    await mods.db.insert(mods.schema.messageCustomMetadata).values(STORED.map((messageId) => ({ channelId, messageId, metaDataId: 0, metadata: { SITE: 'NORTH' } })));

    const read = await pages(async (offset) => unwrap(await MessageQueryService.searchMessages(channelId, { status: undefined, limit: PAGE, offset, sort: 'receivedAt', sortMetaDataColumn: 'SITE', sortDir })).items, COUNT);

    expect(read.map((m) => m.messageId)).toEqual(expected);
  });

  it('a message export that is cut short has the messages with the highest ids', async () => {
    const { MessageExportService } = await import('../../src/services/message-export.service.js');
    const channelId = newChannelId();
    await messagesOfOneTime(channelId);

    const { rows, truncated } = unwrap(await MessageExportService.collect(channelId, { format: 'json', status: undefined, limit: PAGE, includeContent: false, reason: 'itest' }));

    expect(rows.map((r) => r.messageId)).toEqual(DESCENDING.slice(0, PAGE));
    expect(truncated).toBe(true);
  });

  async function eventsOfOneTime(channelId: string): Promise<number[]> {
    const { rows } = await mods.pool.query<{ id: string }>(`SELECT nextval(pg_get_serial_sequence('events', 'id')) AS id FROM generate_series(1, ${String(COUNT)})`);
    const ids = rows.map((r) => Number(r.id));
    await mods.db.insert(mods.schema.events).values(STORED.map((n) => ({ id: ids[n - 1]!, channelId, level: 'INFO', name: 'ITEST', outcome: 'SUCCESS', createdAt: AT })));
    return ids.reverse();
  }

  it.each(['of one channel', 'without a filter'])('the event list shows each event once, %s', async (which) => {
    const { EventService } = await import('../../src/services/event.service.js');
    const channelId = newChannelId();
    const expected = await eventsOfOneTime(channelId);

    const read = await pages(async (_offset, page) => unwrap(await EventService.list({ ...(which === 'of one channel' ? { channelId } : {}), page, pageSize: PAGE })).data, COUNT);

    expect(read.slice(0, COUNT).map((e) => e.id)).toEqual(expected);
  });

  it.each(['of one channel', 'without a filter'])('an event export that is cut short has the events with the highest ids, %s', async (which) => {
    const { EventExportService } = await import('../../src/services/event-export.service.js');
    const channelId = newChannelId();
    const expected = await eventsOfOneTime(channelId);

    const file = unwrap(await EventExportService.exportAsJson({ format: 'json', maxRows: PAGE, reason: 'itest' }, which === 'of one channel' ? [channelId] : 'all'));

    expect((JSON.parse(file.text) as { id: number }[]).map((e) => e.id)).toEqual(expected.slice(0, PAGE));
    expect(file.exported).toBe(PAGE);
    if (which === 'of one channel') expect(file.matched).toBe(COUNT);
  });

  it('a reprocess job shows its messages in the order in which it does them, each once', async () => {
    const { ReprocessJobService } = await import('../../src/services/reprocess-job.service.js');
    const { REPROCESS_ITEMS_PAGE } = await import('@galvanigraph/core-models');
    const total = REPROCESS_ITEMS_PAGE * 2 + 1;
    const channelId = newChannelId();
    await insertTestChannel(mods, channelId);
    const { rows: [job] } = await mods.pool.query<{ id: string }>(
      `INSERT INTO reprocess_jobs (channel_id, started_by, rate_per_minute, deployment, state) VALUES ($1, $2, 1, '', 'DONE') RETURNING id`, [channelId, randomUUID()]);
    await mods.pool.query('INSERT INTO reprocess_items (job_id, position, message_id, original_id) SELECT $1, n, 1, 1 FROM generate_series(1, $2::int) n ORDER BY n * 7 % 101', [job!.id, total]);
    await mods.pool.query('UPDATE reprocess_items SET message_id = position WHERE job_id = $1', [job!.id]);

    const read: number[] = [];
    for (const page of [1, 2, 3]) read.push(...unwrap(await ReprocessJobService.items(channelId, job!.id, { page })).items.map((i) => i.messageId));

    expect(read).toEqual(Array.from({ length: total }, (_, i) => i + 1));
  });

  it('the channel list shows each channel once when they have one name', async () => {
    const ids = STORED.map(() => newChannelId());
    await mods.db.insert(mods.schema.channels).values(ids.map((id) => ({
      id, name: 'itest one name', inboundDataType: 'RAW', outboundDataType: 'RAW', sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {},
    })));

    const read = await pages(async (_offset, page) => unwrap(await mods.ChannelService.list({ page, pageSize: PAGE }, ids)).data, COUNT);

    expect(read.map((c) => c.id)).toEqual([...ids].sort());
  });
});
