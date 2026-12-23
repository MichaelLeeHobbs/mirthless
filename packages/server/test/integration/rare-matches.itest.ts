// A page of the few messages that a filter matches reads those, not every message of the channel (#871).
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { CONTENT_TYPE, createChannelSchema, messageExportQuerySchema, messageSearchQuerySchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, unwrap, type ServerModules, type TestActor } from './_setup.js';

/** With fewer, Postgres looks the matches up first by itself. */
const COUNT = 50_000;
const FAILED = [40_000, 30_000, 20_000];

interface PlanNode {
  readonly 'Relation Name'?: string;
  readonly 'Actual Rows': number;
  readonly 'Actual Loops': number;
  readonly 'Rows Removed by Filter'?: number;
  readonly Plans?: readonly PlanNode[];
}

describeIntegration('a page of few matches in a channel with many messages (real Postgres)', () => {
  let mods: ServerModules;
  let channelId: string;
  let actor: TestActor | undefined;
  /** From before the first connection, as the server wraps the `query` of each one as it opens. */
  const query = vi.spyOn(pg.Client.prototype, 'query');
  const partition = (table: string): string => `${table}_p_${channelId.replaceAll('-', '_')}`;

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    channelId = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-rare-${randomUUID()}`, inboundDataType: 'RAW', outboundDataType: 'RAW',
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: {},
    }), actor)).id;
    const { db } = mods;
    await db.execute(sql`INSERT INTO messages (id, channel_id, server_id, received_at) SELECT g, ${channelId}, 'itest', now() - (${COUNT} - g) * interval '1 second' FROM generate_series(1, ${COUNT}::int) g`);
    await db.execute(sql`INSERT INTO connector_messages (channel_id, message_id, meta_data_id, status) SELECT ${channelId}, g, m, CASE WHEN m = 1 AND g IN (${sql.join(FAILED.map((id) => sql`${id}::int`), sql`, `)}) THEN 'ERROR' ELSE 'SENT' END FROM generate_series(1, ${COUNT}::int) g, generate_series(0, 1) m`);
    await db.execute(sql`INSERT INTO message_custom_metadata (channel_id, message_id, meta_data_id, metadata) SELECT ${channelId}, g, 0, jsonb_build_object('MRN', g::text) FROM generate_series(1, ${COUNT}::int) g`);
    await db.execute(sql`INSERT INTO message_content (channel_id, message_id, meta_data_id, content_type, content, data_type) SELECT ${channelId}, g, 0, ${CONTENT_TYPE.RAW}::int, 'order ' || g || '.', 'RAW' FROM generate_series(1, ${COUNT}::int) g`);
    await db.execute(sql.raw(`ANALYZE ${['messages', 'connector_messages', 'message_content', 'message_custom_metadata'].map(partition).join(', ')}`));
  });

  afterAll(async () => {
    if (channelId) await deleteTestChannel(mods, channelId);
    if (actor) await mods.pool.query('DELETE FROM users WHERE id = $1', [actor.userId]);
    await mods?.pool.end();
    query.mockRestore();
  });

  /** The steps of the plan of the page query that `run` sends, from running it again. */
  async function pagePlan(run: () => Promise<unknown>): Promise<readonly PlanNode[]> {
    query.mockClear();
    await run();
    const sent = query.mock.calls.map((args: unknown[]) => ({ text: typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text, values: args[1] as unknown[] }));
    const [page, ...others] = sent.filter(({ text }) => /\bLIMIT \$/i.test(text));
    expect(others).toEqual([]);

    const { rows } = await mods.pool.query<{ 'QUERY PLAN': readonly [{ readonly Plan: PlanNode }] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${page!.text}`, page!.values);
    const nodes = [rows[0]!['QUERY PLAN'][0].Plan];
    // An array's iterator also gives what is added to it on the way.
    for (const node of nodes) nodes.push(...node.Plans ?? []);
    return nodes;
  }

  async function messagesRead(run: () => Promise<unknown>): Promise<number> {
    return (await pagePlan(run))
      .filter((node) => node['Relation Name'] === partition('messages'))
      .reduce((read, node) => read + (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'], 0);
  }

  it.each([
    ['a status', { status: 'ERROR' }, FAILED],
    ['a metadata value', { metaDataColumn: 'MRN', metaDataValue: '4000' }, [4000]],
    ['a text', { contentSearch: 'order 4000.' }, [4000]],
  ])('the message list, by %s', async (_name, filter, expected) => {
    const { MessageQueryService } = await import('../../src/services/message-query.service.js');
    let found: readonly number[] = [];

    const read = await messagesRead(async () => { found = unwrap(await MessageQueryService.searchMessages(channelId, messageSearchQuerySchema.parse(filter))).items.map((m) => m.messageId); });

    expect(found).toEqual(expected);
    expect(read).toBe(expected.length);
  });

  it('the message list by a status, sorted by a metadata column, looks at the metadata of its own channel alone', async () => {
    const { MessageQueryService } = await import('../../src/services/message-query.service.js');

    const plan = await pagePlan(() => MessageQueryService.searchMessages(channelId, messageSearchQuerySchema.parse({ status: 'ERROR', sortMetaDataColumn: 'MRN' })));
    const tables = plan.map((node) => node['Relation Name']).filter((name) => name?.startsWith('message_custom_metadata'));

    expect(tables).toEqual([expect.stringContaining(channelId.slice(0, 8))]);
  });

  it('the export of one status', async () => {
    const { MessageExportService } = await import('../../src/services/message-export.service.js');
    let found: readonly number[] = [];

    const read = await messagesRead(async () => { found = unwrap(await MessageExportService.collect(channelId, messageExportQuerySchema.parse({ status: 'ERROR', reason: 'itest' }))).rows.map((m) => m.messageId); });

    expect(found).toEqual(FAILED);
    expect(read).toBe(FAILED.length);
  });

  it('Traffic, by a status', async () => {
    let found: readonly number[] = [];

    const read = await messagesRead(async () => { found = unwrap(await mods.CrossChannelSearchService.search({ channelIds: channelId, status: 'ERROR', limit: 25, offset: 0 })).items.map((m) => m.messageId); });

    expect(found).toEqual(FAILED);
    expect(read).toBe(FAILED.length);
  });

  it.each([['without a filter', {}], ['of a status that nearly all have', { status: 'SENT' }]])('a list %s still reads no more than its page', async (_name, filter) => {
    const { MessageQueryService } = await import('../../src/services/message-query.service.js');

    const read = await messagesRead(() => MessageQueryService.searchMessages(channelId, messageSearchQuerySchema.parse({ ...filter, limit: '10' })));

    expect(read).toBeLessThan(20);
  });
});
