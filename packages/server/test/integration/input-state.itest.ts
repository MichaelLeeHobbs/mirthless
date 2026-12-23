// Whether a message can still need an input that its source stored, by correlation id (#753).

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { INPUT_STATE, type InputState } from '@galvanigraph/connectors';
import { CONTENT_TYPE } from '@galvanigraph/core-models';
import { deleteTestChannel, describeIntegration, heldTransactions, insertTestChannel, loadServerModules, unwrap, waitForBlocked, type ServerModules } from './_setup.js';

const { DONE, NEEDED } = INPUT_STATE;

/** The statuses of a message's connectors, its source first. */
interface Stored {
  readonly source?: string;
  readonly to?: Readonly<Record<number, string>>;
  readonly processed?: boolean;
  /** Its source has a stored error of its own. */
  readonly sourceError?: boolean;
  /** Its content is stored. */
  readonly content?: boolean;
  /** It is a reprocess of the first message. */
  readonly rerun?: boolean;
}

describeIntegration('The state of an input (real Postgres)', () => {
  let mods: ServerModules;
  let states: typeof import('../../src/services/input-state.js');
  const made: string[] = [];
  const held = heldTransactions(() => mods.pool);
  let channelId: string;
  let id: string;

  beforeAll(async () => {
    mods = await loadServerModules();
    states = await import('../../src/services/input-state.js');
  });

  beforeEach(async () => {
    channelId = await newChannel();
    id = randomUUID();
  });

  afterEach(async () => {
    await held.endAll();
    for (const channel of made.splice(0)) await deleteTestChannel(mods, channel);
  });

  afterAll(async () => { await mods?.pool.end(); });

  async function newChannel(channel: string = randomUUID()): Promise<string> {
    made.push(channel);
    await insertTestChannel(mods, channel);
    unwrap(await mods.PartitionManagerService.createPartitions(channel));
    return channel;
  }

  async function message({ source = 'SENT', to = {}, processed = true, sourceError = false, content = true }: Stored = {}, channel = channelId): Promise<number> {
    const { MessageService } = mods;
    const { messageId } = unwrap(await MessageService.createMessage(channel, 'itest', id));
    for (const [metaDataId, status] of Object.entries({ 0: source, ...to })) {
      unwrap(await MessageService.createConnectorMessage(channel, messageId, Number(metaDataId), 'Connector', status as 'SENT'));
    }
    if (content) unwrap(await MessageService.storeContent(channel, messageId, 0, CONTENT_TYPE.RAW, '/images/1.dcm', 'RAW'));
    if (sourceError) unwrap(await MessageService.storeContent(channel, messageId, 0, CONTENT_TYPE.PROCESSING_ERROR, 'broke', 'TEXT'));
    if (processed) unwrap(await MessageService.markProcessed(channel, messageId));
    return messageId;
  }

  const stateOf = async (): Promise<InputState | undefined> => unwrap(await states.inputStates(channelId, [id])).get(id);

  it.each<[string, readonly Stored[], InputState]>([
    ['every destination has it or filtered it', [{ to: { 1: 'SENT', 2: 'FILTERED' } }], DONE],
    ['the source filtered it', [{ source: 'FILTERED' }], DONE],
    ['it is still being processed', [{ to: { 1: 'SENT' }, processed: false }], NEEDED],
    ['it is only just stored', [{ source: 'RECEIVED', processed: false }], NEEDED],
    ['a queue has it', [{ to: { 1: 'SENT', 2: 'QUEUED' } }], NEEDED],
    ['a queue is sending it', [{ to: { 1: 'PENDING' } }], NEEDED],
    ['a destination failed', [{ to: { 1: 'SENT', 2: 'ERROR' } }], NEEDED],
    ['a destination was given up before it was sent to', [{ to: { 1: 'TRANSFORMED' } }], NEEDED],
    ['the message failed before it had a destination', [{ source: 'ERROR' }], NEEDED],
    ['the source failed after its destinations delivered', [{ source: 'ERROR', to: { 1: 'SENT' }, sourceError: true }], NEEDED],
    ['the source failed after its destinations delivered, and no content is stored that says so', [{ source: 'ERROR', to: { 1: 'SENT' }, content: false }], NEEDED],
    ['the source is marked failed for a destination that was sent again since', [{ source: 'ERROR', to: { 1: 'SENT' } }], DONE],
    ['a reprocess delivered what failed', [{ source: 'ERROR', to: { 1: 'ERROR' } }, { to: { 1: 'SENT' }, rerun: true }], DONE],
    ['the second reprocess delivered what failed', [{ to: { 1: 'ERROR' } }, { to: { 1: 'ERROR' }, rerun: true }, { to: { 1: 'SENT' }, rerun: true }], DONE],
    ['another message with the id delivered what failed', [{ to: { 1: 'ERROR' } }, { to: { 1: 'SENT' } }], NEEDED],
    ['a reprocess delivered to another destination only', [{ to: { 1: 'SENT', 2: 'ERROR' } }, { to: { 1: 'SENT', 2: 'ERROR' }, rerun: true }], NEEDED],
    ['a reprocess filtered what failed', [{ to: { 1: 'ERROR' } }, { to: { 1: 'FILTERED' }, rerun: true }], NEEDED],
    ['a reprocess failed what was delivered', [{ to: { 1: 'SENT' } }, { source: 'ERROR', to: { 1: 'ERROR' }, rerun: true }], NEEDED],
    ['a reprocess filtered what was delivered', [{ to: { 1: 'SENT' } }, { to: { 1: 'FILTERED' }, rerun: true }], DONE],
    ['a reprocess is on a queue', [{ to: { 1: 'SENT' } }, { to: { 1: 'QUEUED' }, rerun: true }], NEEDED],
    ['a reprocess gets past where the message failed', [{ source: 'ERROR', sourceError: true }, { source: 'SENT', to: { 1: 'SENT', 2: 'SENT' }, rerun: true }], DONE],
    ['a reprocess gets past where the message failed, by a resend', [{ source: 'ERROR', sourceError: true }, { source: 'ERROR', to: { 1: 'SENT' }, rerun: true }], DONE],
    ['a reprocess gets past where the message failed, and a destination filters it', [{ source: 'ERROR', sourceError: true }, { to: { 1: 'SENT', 2: 'FILTERED' }, rerun: true }], NEEDED],
    ['a reprocess gets past where the message failed, to no destination', [{ source: 'ERROR', sourceError: true }, { rerun: true }], NEEDED],
    ['a reprocess of a message that failed is filtered', [{ source: 'ERROR', sourceError: true }, { source: 'FILTERED', rerun: true }], NEEDED],
  ])('when %s', async (_case, stored, state) => {
    let first: number | undefined;
    for (const each of stored) {
      const messageId = await message(each);
      first ??= messageId;
      if (each.rerun) await mods.pool.query('UPDATE messages SET original_message_id = $1 WHERE channel_id = $2 AND id = $3', [first, channelId, messageId]);
    }

    expect(await stateOf()).toBe(state);
  });

  it('is absent for an id that no message of the channel has', async () => {
    await message({ to: { 1: 'SENT' } }, await newChannel());
    expect(unwrap(await states.inputStates(channelId, [id]))).toEqual(new Map());
    expect(unwrap(await states.inputStates(channelId, []))).toEqual(new Map());
  });

  it('is NEEDED until every channel that the message was handed to has ended with it, and a destination of one does not make up for that of another', async () => {
    const [second, third] = [await newChannel(), await newChannel()];
    await message({ to: { 1: 'SENT' } });
    await message({ to: { 1: 'SENT' } }, second);
    expect(await stateOf()).toBe(DONE);

    const last = await message({ to: { 1: 'ERROR' } }, third);
    expect(await stateOf()).toBe(NEEDED);

    unwrap(await mods.MessageService.updateConnectorMessageStatus(third, last, 1, 'SENT'));
    expect(await stateOf()).toBe(DONE);
  });

  it('no more counts a failed message that was deleted, as long as another with the id is there', async () => {
    const { deleteMessagesByIds } = await import('../../src/services/message-delete-helper.js');
    const second = await newChannel();
    await message({ to: { 1: 'SENT' } });
    const failed = await message({ to: { 1: 'ERROR' } }, second);
    expect(await stateOf()).toBe(NEEDED);

    await deleteMessagesByIds(second, [failed], { unfinished: () => false, queued: false });

    expect(await stateOf()).toBe(DONE);
  });

  it('keeps each id apart from the others it is asked with', async () => {
    const first = id;
    await message({ to: { 1: 'SENT' } });
    id = randomUUID();
    await message({ to: { 1: 'ERROR' } });

    expect(unwrap(await states.inputStates(channelId, [first, id, randomUUID()]))).toEqual(new Map([[first, DONE], [id, NEEDED]]));
  });

  it('does not see a message that is not committed, and waits for none', async () => {
    const holder = await held.hold('INSERT INTO messages (channel_id, server_id, correlation_id) VALUES ($1, $2, $3)', [channelId, 'itest', id]);
    // The image of it stays: the Listener deletes only what is DONE.
    expect(await stateOf()).toBeUndefined();

    await held.end(holder, 'COMMIT');
    expect(await stateOf()).toBe(NEEDED);
  });

  it('is NEEDED while the delivery of the last destination is not committed', async () => {
    const messageId = await message({ to: { 1: 'PENDING' } });
    const holder = await held.hold(`UPDATE connector_messages SET status = 'SENT' WHERE channel_id = $1 AND message_id = $2 AND meta_data_id = 1`, [channelId, messageId]);
    expect(await stateOf()).toBe(NEEDED);

    await held.end(holder, 'COMMIT');
    expect(await stateOf()).toBe(DONE);
  });

  it('sees a message that was handed to a channel it had read already', async () => {
    // One statement names 50 channels, in the order of their ids.
    const target = await newChannel(`00000000${randomUUID().slice(8)}`);
    await Promise.all(Array.from({ length: 50 }, () => newChannel(`88888888${randomUUID().slice(8)}`)));
    const between = await newChannel(`ffffffff${randomUUID().slice(8)}`);
    await message({ to: { 1: 'SENT' } });
    const messageId = await message({ to: { 1: 'PENDING' } }, between);
    const holder = await held.hold(`LOCK TABLE messages_p_${between.replaceAll('-', '_')} IN ACCESS EXCLUSIVE MODE`);
    const looking = states.inputStates(channelId, [id]);
    await waitForBlocked(mods.pool, '%WITH found AS');

    await message({ to: { 1: 'QUEUED' } }, target);
    await holder.query(`UPDATE connector_messages SET status = 'SENT' WHERE channel_id = $1 AND message_id = $2 AND meta_data_id = 1`, [between, messageId]);
    await held.end(holder, 'COMMIT');

    expect(unwrap(await looking).get(id)).toBe(NEEDED);
  });

  it('is an error, and no state, when the store cannot be read', async () => {
    await message({ to: { 1: 'SENT' } });
    expect((await states.inputStates(channelId, ['no uuid'])).ok).toBe(false);
  });

  it('reads by index, in a channel with a long backlog and with as many others as one statement names', async () => {
    const others = await Promise.all(Array.from({ length: 49 }, () => newChannel()));
    const ids = Array.from({ length: 500 }, () => randomUUID());
    await mods.pool.query(`
      WITH stored AS (
        INSERT INTO messages (channel_id, server_id, correlation_id, processed)
        SELECT $1::uuid, 'itest', coalesce(($2::uuid[])[n], gen_random_uuid()), true FROM generate_series(1, 20000) n RETURNING id
      ), content AS (
        INSERT INTO message_content (channel_id, message_id, meta_data_id, content_type, content, data_type) SELECT $1::uuid, id, 0, ${String(CONTENT_TYPE.RAW)}, '/images/1.dcm', 'RAW' FROM stored
      ) INSERT INTO connector_messages (channel_id, message_id, meta_data_id, connector_name, status)
        SELECT $1::uuid, id, meta, 'Connector', CASE meta WHEN 0 THEN 'ERROR' ELSE 'SENT' END FROM stored, generate_series(0, 1) meta`, [channelId, ids]);
    const suffix = channelId.replaceAll('-', '_');
    await mods.pool.query(`ANALYZE messages_p_${suffix}, connector_messages_p_${suffix}, message_content_p_${suffix}`);

    const { sql, params } = new PgDialect().sqlToQuery(states.familiesQuery(ids, [channelId, ...others]));
    const { rows } = await mods.pool.query<{ 'QUERY PLAN': readonly { readonly Plan: Plan }[] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
    const scans = scansOf(rows[0]!['QUERY PLAN'][0]!.Plan).filter((scan) => scan['Relation Name']?.endsWith(suffix));

    expect(new Set(scans.map((scan) => scan['Relation Name']?.replace(`_p_${suffix}`, '')))).toEqual(new Set(['messages', 'connector_messages', 'message_content']));
    // The rows that a scan reads and leaves out are what a backlog adds.
    expect(scans.filter((scan) => scan['Node Type'] === 'Seq Scan' && scan['Actual Loops'] > 0)).toEqual([]);
    // A failed source has all of them read, so what is said of a plan here is of one that ran.
    expect(scans.filter((scan) => scan['Actual Loops'] === 0)).toEqual([]);
    expect(scans.map((scan) => scan['Rows Removed by Filter'] ?? 0).filter((removed) => removed > 0)).toEqual([]);
  });
});

interface Plan {
  readonly 'Node Type': string;
  readonly 'Relation Name'?: string;
  readonly 'Actual Loops': number;
  readonly 'Rows Removed by Filter'?: number;
  readonly Plans?: readonly Plan[];
}

function scansOf(root: Plan): Plan[] {
  const found: Plan[] = [];
  const open = [root];
  for (let plan = open.pop(); plan !== undefined; plan = open.pop()) {
    found.push(plan);
    open.push(...plan.Plans ?? []);
  }
  return found;
}
