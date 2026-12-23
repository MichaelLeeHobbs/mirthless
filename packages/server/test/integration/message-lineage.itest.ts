// Which messages were made by reprocessing (#339).

import { afterAll, beforeAll, expect, it } from 'vitest';
import { describeIntegration, loadServerModules, madeUpChannelIds, unwrap, type ServerModules } from './_setup.js';

describeIntegration('MSG-REP-02: the messages made of one message (real Postgres)', () => {
  let mods: ServerModules;
  const channels = madeUpChannelIds(() => mods);
  const channelId = channels.next();
  let lineageOf: (channelId: string, messageId: number) => Promise<unknown>;

  beforeAll(async () => {
    mods = await loadServerModules();
    const { MessageQueryService } = await import('../../src/services/message-query.service.js');
    lineageOf = async (channel, id) => unwrap(await MessageQueryService.getMessageDetail(channel, id)).lineage;
  });

  afterAll(async () => {
    if (!mods) return;
    await channels.removeAll();
    await mods.pool.end();
  });

  async function store(channel: string, original: number | null = null): Promise<number> {
    const { rows } = await mods.pool.query<{ id: string }>('INSERT INTO messages (channel_id, original_message_id) VALUES ($1, $2) RETURNING id', [channel, original]);
    return Number(rows[0]!.id);
  }

  it('are named on each of them, by the first one and by those made later', async () => {
    const first = await store(channelId);
    const second = await store(channelId, first);
    const third = await store(channelId, first);
    await store(channelId);
    await store(channels.next(), first);

    expect(await lineageOf(channelId, first)).toEqual({ original: null, later: [second, third], moreLater: false });
    expect(await lineageOf(channelId, second)).toEqual({ original: { messageId: first, stored: true }, later: [third], moreLater: false });
    expect(await lineageOf(channelId, third)).toEqual({ original: { messageId: first, stored: true }, later: [], moreLater: false });
  });

  it('still name the first one after it was deleted', async () => {
    const first = await store(channelId);
    const second = await store(channelId, first);
    await mods.pool.query('DELETE FROM messages WHERE channel_id = $1 AND id = $2', [channelId, first]);

    expect(await lineageOf(channelId, second)).toEqual({ original: { messageId: first, stored: false }, later: [], moreLater: false });
  });

  it('are cut off after a hundred, which the answer says', async () => {
    const first = await store(channelId);
    await mods.pool.query('INSERT INTO messages (channel_id, original_message_id) SELECT $1, $2 FROM generate_series(1, 101)', [channelId, first]);

    expect(await lineageOf(channelId, first)).toMatchObject({ later: { length: 100 }, moreLater: true });
  });
});
