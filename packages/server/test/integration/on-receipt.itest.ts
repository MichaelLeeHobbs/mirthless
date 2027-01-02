// A channel that answers "On receipt" (#718): the message is stored, the sender is answered, and the
// channel works on it afterwards, one at a time and in order.

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CONTENT_TYPE, createChannelSchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, heldTransactions, loadServerModules, lookedTwice, unwrap, WAIT, waitForBlocked, type ServerModules, type TestActor } from './_setup.js';
import { databaseDestination } from './_database-destination.js';
import { startAndDie, WAITS_FOR_THE_LOCK, withDeaths } from './support/killed-server.js';

describeIntegration('A channel that answers on receipt (real Postgres)', () => {
  const TABLE = 'itest_on_receipt';
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let statistics: typeof import('../../src/services/statistics.service.js').StatisticsService;
  let deletion: typeof import('../../src/services/message-delete-helper.js');
  let engineMod: typeof import('../../src/engine.js');
  let shutdown: typeof import('../../src/lib/shutdown.js');
  const created: string[] = [];
  const silent = { error: (): void => {} };
  const held = heldTransactions(() => mods.pool);

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    ({ StatisticsService: statistics } = await import('../../src/services/statistics.service.js'));
    deletion = await import('../../src/services/message-delete-helper.js');
    engineMod = await import('../../src/engine.js');
    shutdown = await import('../../src/lib/shutdown.js');
  });

  beforeEach(async () => {
    await mods.pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
    await mods.pool.query(`CREATE TABLE ${TABLE} (n serial, content text)`);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await held.endAll();
    await shutdown.undeployAll(engineMod.getEngine(), silent);
    for (const id of created.splice(0).reverse()) await deleteTestChannel(mods, id);
    await mods.pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
  });

  afterAll(async () => {
    if (engineMod) await engineMod.getEngine().dispose();
    await mods?.pool.end();
  });

  const WRITES = databaseDestination('Partner', 'NEVER', `INSERT INTO ${TABLE} (content) VALUES (\${content})`);
  const jsDestination = (script: string): Record<string, unknown> => ({ name: 'Partner', connectorType: 'JAVASCRIPT', queueMode: 'NEVER', properties: { script } });

  /** It waits in its transformer while the resources table is locked, and fails a message that says so. */
  async function channel(over: Record<string, unknown> = {}, properties: Record<string, unknown> = {}): Promise<{ readonly id: string; readonly name: string }> {
    const name = `itest-718-${randomUUID()}`;
    const { id } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name, enabled: true, responseMode: 'AUTO_BEFORE', inboundDataType: 'RAW', outboundDataType: 'RAW',
      properties: { initialState: 'STARTED', ...properties },
      sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {},
      transformers: [{ inboundDataType: 'RAW', outboundDataType: 'RAW', steps: [{ type: 'JAVASCRIPT', script: `${WAITS_FOR_THE_LOCK} if (String(msg).startsWith('bad')) throw new Error('refused');` }] }],
      destinations: [WRITES],
      ...over,
    }), actor));
    created.push(id);
    return { id, name };
  }

  async function deployed(over: Record<string, unknown> = {}, properties: Record<string, unknown> = {}): Promise<{ readonly id: string; readonly name: string }> {
    const made = await channel(over, properties);
    unwrap(await deployment.deploy(made.id, actor));
    return made;
  }

  const send = async (id: string, content: string): Promise<{ readonly status: string; readonly messageId: number }> => unwrap(await engineMod.getEngine().sendMessage(id, content));
  const sendAll = async (id: string, contents: readonly string[]): Promise<void> => { for (const content of contents) await send(id, content); };
  const lockScripts = (): ReturnType<typeof held.hold> => held.hold('LOCK TABLE resources IN ACCESS EXCLUSIVE MODE');

  async function delivered(): Promise<string[]> {
    return (await mods.pool.query<{ content: string }>(`SELECT content FROM ${TABLE} ORDER BY n`)).rows.map((r) => r.content);
  }

  /** Status of the source, and how many runs of it count as interrupted, for each message in order. */
  async function sources(id: string): Promise<[string, number][]> {
    return (await mods.pool.query<{ status: string; runs: number }>(
      'SELECT status, interrupted_runs AS runs FROM connector_messages WHERE channel_id = $1 AND meta_data_id = 0 ORDER BY message_id', [id],
    )).rows.map((r) => [r.status, r.runs]);
  }

  async function allProcessed(id: string, count: number): Promise<void> {
    await vi.waitFor(async () => {
      const { rows } = await mods.pool.query<{ processed: boolean }>('SELECT processed FROM messages WHERE channel_id = $1', [id]);
      expect(rows.map((r) => r.processed)).toEqual(Array.from({ length: count }, () => true));
    }, WAIT);
  }

  const queuedIn = async (id: string): Promise<number> => unwrap(await statistics.getAllChannelStatistics([id]))[0]!.queued;

  /** A script of the first message waits for the lock. */
  const firstIsUnderWay = (): Promise<void> => waitForBlocked(mods.pool, 'select %"resources"');

  const restart = async (): Promise<void> => {
    await shutdown.undeployAll(engineMod.getEngine(), silent);
    unwrap(await deployment.autoDeployChannels());
  };

  it('answers while the messages wait, shows how many do, and delivers them in order', async () => {
    const { id } = await deployed();
    const lock = await lockScripts();

    const answers = [await send(id, 'one'), await send(id, 'two'), await send(id, 'three')];

    expect(answers.map((a) => a.status)).toEqual(['PROCESSED', 'PROCESSED', 'PROCESSED']);
    await firstIsUnderWay();
    expect(await sources(id)).toEqual([['RECEIVED', 0], ['RECEIVED', -1], ['RECEIVED', -1]]);
    expect(await queuedIn(id)).toBe(2);
    expect(await delivered()).toEqual([]);

    await held.end(lock, 'ROLLBACK');
    await allProcessed(id, 3);
    expect(await delivered()).toEqual(['one', 'two', 'three']);
    expect(await sources(id)).toEqual([['SENT', 0], ['SENT', 0], ['SENT', 0]]);
    expect(await queuedIn(id)).toBe(0);
    const { rows } = await mods.pool.query('SELECT received::int, sent::int, errored::int FROM message_statistics WHERE channel_id = $1 AND meta_data_id = 0', [id]);
    expect(rows).toEqual([{ received: 3, sent: 3, errored: 0 }]);
  });

  it('keeps the order over 50 messages, and one that fails holds nothing up', async () => {
    const { id } = await deployed();
    const contents = Array.from({ length: 50 }, (_, i) => (i % 10 === 3 ? `bad ${String(i)}` : `good ${String(i)}`));

    await sendAll(id, contents);

    await allProcessed(id, 50);
    expect(await delivered()).toEqual(contents.filter((c) => c.startsWith('good')));
    expect((await sources(id)).map(([status]) => status)).toEqual(contents.map((c) => (c.startsWith('good') ? 'SENT' : 'ERROR')));
  });

  it('ends the message under way at a stop, takes nothing meanwhile, and goes on with the rest at the next start', async () => {
    const { id } = await deployed();
    const lock = await lockScripts();
    await sendAll(id, ['one', 'two', 'three']);
    await firstIsUnderWay();

    const stopped = deployment.stop(id, actor);
    await vi.waitFor(async () => { expect((await engineMod.getEngine().sendMessage(id, 'late')).ok).toBe(false); }, WAIT);
    await held.end(lock, 'ROLLBACK');
    unwrap(await stopped);

    expect(await sources(id)).toEqual([['SENT', 0], ['RECEIVED', -1], ['RECEIVED', -1]]);
    expect(await delivered()).toEqual(['one']);

    unwrap(await deployment.start(id, actor));
    await allProcessed(id, 3);
    expect(await delivered()).toEqual(['one', 'two', 'three']);
  });

  it('ends the message under way in ERROR at a halt, and goes on with the rest at the next start', async () => {
    const { id } = await deployed();
    const lock = await lockScripts();
    await sendAll(id, ['one', 'two']);
    await firstIsUnderWay();

    unwrap(await deployment.halt(id, actor));
    await held.end(lock, 'ROLLBACK');
    unwrap(await deployment.start(id, actor));

    await allProcessed(id, 2);
    expect((await sources(id)).map(([status]) => status)).toEqual(['ERROR', 'SENT']);
    expect(await delivered()).toEqual(['two']);
  });

  it('works on what waits while it is paused', async () => {
    const { id } = await deployed();
    const lock = await lockScripts();
    await sendAll(id, ['one', 'two']);

    unwrap(await deployment.pause(id, actor));
    await held.end(lock, 'ROLLBACK');

    await allProcessed(id, 2);
    expect(await delivered()).toEqual(['one', 'two']);
  });

  it('keeps what waits over a restart of the server', async () => {
    const { id } = await deployed();
    const lock = await lockScripts();
    await sendAll(id, ['one', 'two', 'three']);
    await firstIsUnderWay();
    const restarted = restart();
    await held.end(lock, 'ROLLBACK');

    await restarted;

    await allProcessed(id, 3);
    expect(await delivered()).toEqual(['one', 'two', 'three']);
  });

  it('PIPE-REC-04: ends the message in ERROR that the server died in 3 times, and goes on with the one behind it', { timeout: withDeaths(3) }, async () => {
    const { id } = await deployed();
    const lock = await lockScripts();
    await sendAll(id, ['stops it', 'two']);
    await firstIsUnderWay();
    // The stop takes the first run with it: it was asked for, so that run is not counted.
    unwrap(await deployment.halt(id, actor));
    await mods.pool.query("UPDATE connector_messages SET status = 'RECEIVED', interrupted_runs = -1 WHERE channel_id = $1 AND meta_data_id = 0", [id]);
    await mods.pool.query('UPDATE messages SET processed = false, processed_at = NULL WHERE channel_id = $1', [id]);
    // Of the halt. A server that dies leaves none, and a message that has one is not run again (D-695).
    const { rowCount } = await mods.pool.query('DELETE FROM message_content WHERE channel_id = $1 AND content_type = $2', [id, CONTENT_TYPE.PROCESSING_ERROR]);
    expect(rowCount).toBe(1);
    await held.end(lock, 'ROLLBACK');
    await shutdown.undeployAll(engineMod.getEngine(), silent);

    for (const runs of [0, 1, 2]) {
      await startAndDie(mods.pool);
      expect(await sources(id)).toEqual([['RECEIVED', runs], ['RECEIVED', -1]]);
    }
    unwrap(await deployment.autoDeployChannels());

    await allProcessed(id, 2);
    expect((await sources(id)).map(([status]) => status)).toEqual(['ERROR', 'SENT']);
    expect(await delivered()).toEqual(['two']);
  });

  it('goes on with what a deployment before it had begun to deliver, in its turn', async () => {
    const { id } = await deployed();
    await shutdown.undeployAll(engineMod.getEngine(), silent);
    const { messageId } = unwrap(await mods.MessageService.initializeMessage(id, 'itest', 'Source', [
      { metaDataId: 0, contentType: CONTENT_TYPE.RAW, content: 'routed', dataType: 'RAW' },
      { metaDataId: 0, contentType: CONTENT_TYPE.SOURCE_MAP, content: '{}', dataType: 'JSON' },
    ]));
    unwrap(await mods.MessageService.updateConnectorMessageStatus(id, messageId, 0, 'TRANSFORMED'));
    unwrap(await mods.MessageService.createConnectorMessage(id, messageId, 1, 'Partner', 'RECEIVED'));
    unwrap(await mods.MessageService.storeContent(id, messageId, 1, CONTENT_TYPE.SENT, 'routed', 'RAW'));

    unwrap(await deployment.autoDeployChannels());
    await send(id, 'new');

    await allProcessed(id, 2);
    expect(await delivered()).toEqual(['routed', 'new']);
  });

  it('starts on what waits only once every channel is deployed, so that one it hands on to is there', async () => {
    const target = await deployed({ responseMode: 'AUTO_AFTER_DESTINATIONS', transformers: [] });
    const { id } = await deployed({ destinations: [jsDestination(`const r = await routeMessage('${target.name}', rawData); if (!r.success) throw new Error(r.error); return 'ok';`)] });
    const lock = await lockScripts();
    await sendAll(id, ['one', 'two']);
    await firstIsUnderWay();
    const stopped = shutdown.undeployAll(engineMod.getEngine(), silent);
    await held.end(lock, 'ROLLBACK');
    await stopped;
    await mods.pool.query(`DELETE FROM ${TABLE}`);

    await engineMod.getEngine().deployAll(async () => {
      unwrap(await deployment.deploy(id, actor));
      await lookedTwice();
      expect(await delivered()).toEqual([]);
      unwrap(await deployment.deploy(target.id, actor));
    });

    await vi.waitFor(async () => { expect(await delivered()).toEqual(['two']); }, WAIT);
  });

  it.each(['METADATA', 'DISABLED'])('is not deployed with a storage mode that keeps no message (%s)', async (messageStorageMode) => {
    const { id } = await channel({}, { messageStorageMode });

    const result = await deployment.deploy(id, actor);

    expect(!result.ok && result.error.message).toMatch(/answers on receipt.*storage mode (METADATA|DISABLED) stores no message.*Use DEVELOPMENT or PRODUCTION or RAW storage/);
  });

  it.each(['DEVELOPMENT', 'PRODUCTION', 'RAW'])('gives scripts the source map in storage mode %s', async (messageStorageMode) => {
    const { id } = await deployed({ sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: "return 'order';", pollingIntervalMs: 200 },
      transformers: [{ inboundDataType: 'RAW', outboundDataType: 'RAW', steps: [{ type: 'JAVASCRIPT', script: "msg = 'from ' + String($s('connectorType'));" }] }] }, { messageStorageMode });

    await vi.waitFor(async () => { expect((await delivered()).length).toBeGreaterThan(0); }, WAIT);

    expect(new Set(await delivered())).toEqual(new Set(['from JAVASCRIPT']));
    unwrap(await deployment.stop(id, actor));
  });

  it.each([
    ['routeMessage', (target: { readonly id: string; readonly name: string }) => jsDestination(`const r = await routeMessage('${target.name}', rawData); return JSON.stringify({ success: r.success, filtered: r.filtered, error: r.error });`), JSON.stringify({ success: true, filtered: false })],
    ['a Channel Writer', (target: { readonly id: string }) => ({ name: 'To target', connectorType: 'CHANNEL', queueMode: 'NEVER', properties: { targetChannelId: target.id } }), null],
  ])('answers %s at once, whatever becomes of the message', async (_what, destination, response) => {
    const target = await deployed();
    const from = await deployed({ responseMode: 'AUTO_AFTER_DESTINATIONS', transformers: [], destinations: [destination(target)] });
    const lock = await lockScripts();

    expect((await send(from.id, 'bad order')).status).toBe('PROCESSED');
    expect(await sources(target.id)).toEqual([['RECEIVED', expect.any(Number)]]);

    await held.end(lock, 'ROLLBACK');
    await allProcessed(target.id, 1);
    expect((await sources(target.id)).map(([status]) => status)).toEqual(['ERROR']);
    expect((await sources(from.id)).map(([status]) => status)).toEqual(['SENT']);
    if (response === null) return;
    const { rows } = await mods.pool.query('SELECT content FROM message_content WHERE channel_id = $1 AND meta_data_id = 1 AND content_type = $2', [from.id, CONTENT_TYPE.RESPONSE]);
    expect(rows).toEqual([{ content: response }]);
  });

  it('ends a loop between two such channels at the hop limit', async () => {
    const [a, b] = [`itest-718-a-${randomUUID()}`, `itest-718-b-${randomUUID()}`];
    const to = (name: string): Record<string, unknown> => ({ transformers: [], destinations: [jsDestination(`const r = await routeMessage('${name}', rawData); if (!r.success) throw new Error(r.error); return 'ok';`)] });
    const first = await deployed({ ...to(b), name: a });
    const second = await deployed({ ...to(a), name: b });

    await send(first.id, 'round');

    await vi.waitFor(async () => {
      const all = [...await sources(first.id), ...await sources(second.id)];
      expect(all.map(([status]) => status)).toContain('ERROR');
    }, WAIT);
    const count = (await sources(first.id)).length;
    await lookedTwice();
    expect(await sources(first.id)).toHaveLength(count);
  });

  it('refuses a message that holds half of a character, which the store could not keep', async () => {
    const { id } = await deployed();

    const answer = await engineMod.getEngine().sendMessage(id, `Ren${String.fromCharCode(0xD83D)}`);

    expect(!answer.ok && answer.error.message).toContain('A message was not taken: it holds half of a character');
    expect(await sources(id)).toEqual([]);
  });

  it('goes past messages that were deleted while they waited', async () => {
    const { id } = await deployed();
    const lock = await lockScripts();
    await sendAll(id, ['one', 'two', 'three']);
    await firstIsUnderWay();
    const stopped = deployment.stop(id, actor);
    await vi.waitFor(async () => { expect((await engineMod.getEngine().sendMessage(id, 'late')).ok).toBe(false); }, WAIT);
    await held.end(lock, 'ROLLBACK');
    unwrap(await stopped);
    const { rows } = await mods.pool.query<{ id: number }>('SELECT id::int FROM messages WHERE channel_id = $1 ORDER BY id', [id]);
    await deletion.deleteMessagesByIds(id, [rows[1]!.id], { unfinished: () => true, queued: true });

    unwrap(await deployment.start(id, actor));

    await allProcessed(id, 2);
    expect(await delivered()).toEqual(['one', 'three']);
  });

  it('goes on once the database can be read again', async () => {
    const { id } = await deployed();
    const failed = vi.spyOn(mods.MessageService, 'unfinishedIds').mockResolvedValueOnce({ ok: false, value: null, error: new Error('no database') } as Awaited<ReturnType<typeof mods.MessageService.unfinishedIds>>);

    await sendAll(id, ['one', 'two']);

    await allProcessed(id, 2);
    expect(failed).toHaveBeenCalled();
    expect(await delivered()).toEqual(['one', 'two']);
  });

  it('runs nothing when it is halted while it reads the message', async () => {
    const { id } = await deployed();
    const { loadContent } = mods.MessageService;
    let reached = (): void => undefined;
    const reading = new Promise<void>((resolve) => { reached = resolve; });
    let goOn = (): void => undefined;
    const paused = new Promise<void>((resolve) => { goOn = resolve; });
    vi.spyOn(mods.MessageService, 'loadContent').mockImplementationOnce(async (...args) => {
      reached();
      await paused;
      return loadContent.apply(mods.MessageService, args);
    });
    await send(id, 'one');
    await reading;

    const halted = deployment.halt(id, actor);
    goOn();
    unwrap(await halted);

    expect(await sources(id)).toEqual([['RECEIVED', -1]]);
    unwrap(await deployment.start(id, actor));
    await allProcessed(id, 1);
    expect(await delivered()).toEqual(['one']);
  });
});
