// A server that dies while crash recovery runs a message again (#401). Each of those starts is a
// process of its own, killed while the message's script waits for a table this test holds locked.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CONTENT_TYPE, createChannelSchema } from '@galvanigraph/core-models';
import type { Result } from 'stderr-lib';
import { adminActor, closeServer, deleteTestChannel, describeIntegration, listen, loadServerModules, unwrap, WAIT, type ServerModules, type TestActor } from './_setup.js';
import { startAndDie, WAITS_FOR_THE_LOCK, withDeaths } from './support/killed-server.js';

describeIntegration('A message interrupted again and again (real Postgres, killed processes)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js');
  let engineMod: typeof import('../../src/engine.js');
  let shutdown: typeof import('../../src/lib/shutdown.js');
  const created: string[] = [];
  let partner: Awaited<ReturnType<typeof listen>>;
  let partnerGot = 0;
  const silent = { error: (): void => {} };

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    deployment = await import('../../src/services/deployment.service.js');
    engineMod = await import('../../src/engine.js');
    shutdown = await import('../../src/lib/shutdown.js');
    partner = await listen((req, res) => { partnerGot += 1; req.resume(); res.end('filed'); });
  });

  afterEach(async () => {
    await shutdown.undeployAll(engineMod.getEngine(), silent);
    for (const id of created.splice(0)) await deleteTestChannel(mods, id);
  });

  afterAll(async () => {
    await closeServer(partner?.server);
    if (engineMod) await engineMod.getEngine().dispose();
    await mods?.pool.end();
  });

  /** A deployed channel whose script reads the resources table, with the server stopped. */
  async function stoppedChannel(properties: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}): Promise<{ readonly id: string; readonly name: string }> {
    const channel = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-401-${randomUUID()}`, enabled: true, properties: { initialState: 'STARTED', ...properties },
      inboundDataType: 'RAW', outboundDataType: 'RAW',
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];', pollingIntervalMs: 600_000 },
      responseMode: 'AUTO_AFTER_DESTINATIONS',
      transformers: [{ inboundDataType: 'RAW', outboundDataType: 'RAW', steps: [{ type: 'JAVASCRIPT', script: `${WAITS_FOR_THE_LOCK} msg = 'ran:' + String(msg);` }] }],
      destinations: [{ name: 'Partner', connectorType: 'JAVASCRIPT', properties: { script: "return 'ok';" } }],
      ...overrides,
    }), actor));
    created.push(channel.id);
    unwrap(await deployment.DeploymentService.deploy(channel.id, actor));
    await shutdown.undeployAll(engineMod.getEngine(), silent);
    return { id: channel.id, name: channel.name };
  }

  /** A message the server was running the source's scripts on when it stopped. */
  async function unfinishedMessage(channelId: string): Promise<number> {
    const { messageId } = unwrap(await mods.MessageService.initializeMessage(channelId, 'itest', 'Source', [
      { metaDataId: 0, contentType: CONTENT_TYPE.RAW, content: 'order', dataType: 'RAW' },
      { metaDataId: 0, contentType: CONTENT_TYPE.SOURCE_MAP, content: '{}', dataType: 'JSON' },
    ]));
    return messageId;
  }

  async function restart(): Promise<string | null> {
    await shutdown.undeployAll(engineMod.getEngine(), silent);
    const result = await deployment.DeploymentService.autoDeployChannels();
    return result.ok ? null : result.error.message;
  }

  async function messagesOf(channelId: string): Promise<unknown[]> {
    return (await mods.pool.query(`SELECT id::int, processed FROM messages WHERE channel_id = $1 ORDER BY id`, [channelId])).rows;
  }

  async function connectorsOf(channelId: string): Promise<unknown[]> {
    return (await mods.pool.query(
      `SELECT message_id::int AS message, meta_data_id AS connector, status FROM connector_messages WHERE channel_id = $1 ORDER BY 1, 2`, [channelId],
    )).rows;
  }

  async function interruptedRuns(channelId: string): Promise<unknown[]> {
    return (await mods.pool.query<{ runs: number }>(
      'SELECT interrupted_runs AS runs FROM connector_messages WHERE channel_id = $1 ORDER BY message_id, meta_data_id', [channelId],
    )).rows.map((r) => r.runs);
  }

  const reasonOf = async (channelId: string, messageId: number, metaDataId: number, contentType: 11 | 13): Promise<string | null> =>
    unwrap(await mods.MessageService.loadContent(channelId, messageId, metaDataId, contentType));

  it.each([
    ['once more', 1, false],
    ['three times more by a stop that someone asked for and that did not end in time', 3, true],
  ])('is delivered once, as the same message, after it was interrupted %s', { timeout: withDeaths(3) }, async (_how, more, asked) => {
    const { id } = await stoppedChannel();
    const messageId = await unfinishedMessage(id);

    for (let i = 0; i < more; i += 1) await startAndDie(mods.pool, asked);
    expect(await interruptedRuns(id)).toEqual([asked ? 0 : more]);
    expect(await restart()).toBeNull();

    await vi.waitFor(async () => { expect(await messagesOf(id)).not.toContainEqual(expect.objectContaining({ processed: false })); }, WAIT);
    expect(await connectorsOf(id)).toEqual([{ message: messageId, connector: 0, status: 'SENT' }, { message: messageId, connector: 1, status: 'SENT' }]);
    expect(unwrap(await mods.MessageService.loadContent(id, messageId, 1, CONTENT_TYPE.SENT))).toBe('ran:order');
    const { rows } = await mods.pool.query('SELECT received::int, sent::int, errored::int FROM message_statistics WHERE channel_id = $1 AND meta_data_id = 0', [id]);
    expect(rows.reduce((sum: Record<string, number>, r: Record<string, number>) => ({
      received: sum['received']! + r['received']!, sent: sum['sent']! + r['sent']!, errored: sum['errored']! + r['errored']!,
    }), { received: 0, sent: 0, errored: 0 })).toEqual({ received: 1, sent: 1, errored: 0 });
  });

  it('PIPE-REC-04: ends in ERROR when the server stopped 3 times in it, and one that waited behind it is delivered', { timeout: withDeaths(2) }, async () => {
    const { id } = await stoppedChannel();
    const stopsIt = await unfinishedMessage(id);
    await startAndDie(mods.pool);
    const waited = await unfinishedMessage(id);
    await startAndDie(mods.pool);
    expect(await interruptedRuns(id)).toEqual([2, 0]);

    expect(await restart()).toBeNull();

    await vi.waitFor(async () => { expect(await messagesOf(id)).toEqual([{ id: stopsIt, processed: true }, { id: waited, processed: true }]); }, WAIT);
    expect(await connectorsOf(id)).toEqual([
      { message: stopsIt, connector: 0, status: 'ERROR' },
      { message: waited, connector: 0, status: 'SENT' }, { message: waited, connector: 1, status: 'SENT' },
    ]);
    expect(await reasonOf(id, stopsIt, 0, CONTENT_TYPE.PROCESSING_ERROR)).toContain('stopped 3 times');
  });

  it.each([
    ['a JavaScript destination', 0, () => ({ connectorType: 'JAVASCRIPT', properties: { script: `${WAITS_FOR_THE_LOCK} return 'ok';` } })],
    ['a response transformer', 3, () => ({
      connectorType: 'HTTP', responseTransformer: `${WAITS_FOR_THE_LOCK} return msg;`, properties: { url: partner.base, method: 'POST' },
    })],
  ])('PIPE-REC-04: what its queue runs for %s ends in ERROR too, and runs again when a person resends it', { timeout: withDeaths(3) }, async (_what, sends, destination) => {
    const { MessageService } = mods;
    const { id } = await stoppedChannel({}, { transformers: [], destinations: [{ name: 'Partner', queueMode: 'ALWAYS', ...destination() }] });
    const { messageId } = unwrap(await MessageService.initializeMessage(id, 'itest', 'Source', [{ metaDataId: 0, contentType: CONTENT_TYPE.RAW, content: 'order', dataType: 'RAW' }]));
    unwrap(await MessageService.createConnectorMessage(id, messageId, 1, 'Partner', 'QUEUED'));
    unwrap(await MessageService.storeContent(id, messageId, 1, CONTENT_TYPE.SENT, 'order', 'RAW'));
    unwrap(await MessageService.finalizeMessage(id, messageId, 'itest', 'SENT'));
    const status = async (): Promise<unknown> => unwrap(await MessageService.getConnectorMessages(id, messageId)).find((c) => c.metaDataId === 1)?.status;

    for (let i = 0; i < 3; i += 1) await startAndDie(mods.pool);
    expect(await interruptedRuns(id)).toEqual([0, 3]);
    expect(await restart()).toBeNull();

    await vi.waitFor(async () => { expect(await status()).toBe('ERROR'); }, WAIT);
    expect(await reasonOf(id, messageId, 1, CONTENT_TYPE.ERROR)).toContain('stopped 3 times');
    expect(partnerGot).toBe(sends);

    const { MessageReprocessService } = await import('../../src/services/message-reprocess.service.js');
    unwrap(await MessageReprocessService.resendDestination(id, messageId, 1));
    await vi.waitFor(async () => { expect(await status()).toBe('SENT'); }, WAIT);
  });

  it('the guard on the scripting page keeps a script that runs again from routing twice', { timeout: withDeaths(1) }, async () => {
    const { MessageService } = mods;
    const page = readFileSync(new URL('../../../../docs/user/scripting-api.md', import.meta.url), 'utf8');
    const guard = /^### Routing once[^]*?```js\r?\n([^]*?)```/m.exec(page)![1]!;
    const target = await stoppedChannel({}, {
      sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {}, transformers: [],
      destinations: [{ name: 'Lab', connectorType: 'JAVASCRIPT', properties: { script: "return 'filed';" } }],
    });
    const collection = unwrap(await mods.CollectionService.create({ name: 'routed', description: '', indexedFields: ['message', 'target'], defaultTtlSeconds: 3600 }));
    try {
      const { id } = await stoppedChannel({}, {
        transformers: [],
        destinations: [{ name: 'Partner', connectorType: 'JAVASCRIPT', queueMode: 'ALWAYS', properties: { script: `${guard.replaceAll('Lab Results', target.name)}\n${WAITS_FOR_THE_LOCK} return result.response;` } }],
      });
      const { ChannelDependencyService } = await import('../../src/services/channel-dependency.service.js');
      unwrap(await ChannelDependencyService.setDependencies(id, { dependsOnChannelIds: [target.id] }));
      const messageId = await unfinishedMessage(id);

      await startAndDie(mods.pool);
      expect(await messagesOf(target.id)).toHaveLength(1);
      expect(await restart()).toBeNull();

      await vi.waitFor(async () => { expect(await connectorsOf(id)).toContainEqual({ message: messageId, connector: 1, status: 'SENT' }); }, WAIT);
      expect(await messagesOf(target.id)).toHaveLength(1);
      expect(unwrap(await MessageService.loadContent(id, messageId, 1, CONTENT_TYPE.RESPONSE))).toBe('filed');
    } finally {
      unwrap(await mods.CollectionService.delete(collection.id));
    }
  });

  it('ends in ERROR at the next start when its raw content is not stored (#416)', async () => {
    const { id } = await stoppedChannel({ messageStorageMode: 'METADATA' });
    const { messageId } = unwrap(await mods.MessageService.initializeMessage(id, 'itest', 'Source', []));
    unwrap(await mods.MessageService.createConnectorMessage(id, messageId, 1, 'Partner', 'RECEIVED'));
    unwrap(await mods.MessageService.storeCustomMetadata(id, messageId, 0, { mrn: '42' }));

    expect(await restart()).toBeNull();

    await vi.waitFor(async () => { expect(await messagesOf(id)).toEqual([{ id: messageId, processed: true }]); }, WAIT);
    const asLeft = [{ message: messageId, connector: 0, status: 'ERROR' }];
    expect(await connectorsOf(id)).toEqual(asLeft);
    expect((await mods.pool.query('SELECT 1 FROM message_custom_metadata WHERE message_id = $1', [messageId])).rows).toHaveLength(1);
    const errored = async (): Promise<unknown> => (await mods.pool.query('SELECT sum(errored)::int AS errored FROM message_statistics WHERE channel_id = $1 AND meta_data_id = 0', [id])).rows[0];
    await vi.waitFor(async () => { expect(await errored()).toEqual({ errored: 1 }); }, WAIT);

    expect(await restart()).toBeNull();
    expect(await connectorsOf(id)).toEqual(asLeft);
    expect(await errored()).toEqual({ errored: 1 });
  });

  describe('put back as it was received', () => {
    const { RAW, SOURCE_MAP, TRANSFORMED, SENT, PROCESSING_ERROR } = CONTENT_TYPE;
    const channelId = randomUUID();
    afterAll(async () => { await deleteTestChannel(mods, channelId); });

    async function contentsOf(messageId: number): Promise<unknown[]> {
      return (await mods.pool.query('SELECT meta_data_id AS c, content_type AS t FROM message_content WHERE message_id = $1 ORDER BY 1, 2', [messageId])).rows;
    }

    /** Stopped once its destinations were recorded, with what a first run may leave behind. */
    async function recorded(): Promise<number> {
      const { MessageService } = mods;
      const messageId = await unfinishedMessage(channelId);
      unwrap(await MessageService.storeContent(channelId, messageId, 0, TRANSFORMED, 'old', 'RAW'));
      unwrap(await MessageService.storeContent(channelId, messageId, 0, PROCESSING_ERROR, 'old', 'TEXT'));
      unwrap(await MessageService.storeCustomMetadata(channelId, messageId, 0, { mrn: 'old' }));
      unwrap(await MessageService.createConnectorMessage(channelId, messageId, 1, 'Partner', 'RECEIVED'));
      return messageId;
    }

    const statuses = async (messageId: number): Promise<unknown[]> =>
      unwrap(await mods.MessageService.getConnectorMessages(channelId, messageId)).map((r) => [r.metaDataId, r.status]);

    it('keeps what was received and its correlation, and nothing a first run added, for that message only', async () => {
      const other = await recorded();
      const messageId = await recorded();
      const { rows: [row] } = await mods.pool.query('SELECT correlation_id AS c FROM messages WHERE id = $1', [messageId]);

      expect(unwrap(await mods.MessageService.resetToReceived(channelId, messageId))).toEqual({ messageId, correlationId: (row as { c: string }).c });

      expect(await statuses(messageId)).toEqual([[0, 'RECEIVED']]);
      expect(await contentsOf(messageId)).toEqual([{ c: 0, t: RAW }, { c: 0, t: SOURCE_MAP }]);
      const metadata = async (id: number): Promise<number> => (await mods.pool.query('SELECT 1 FROM message_custom_metadata WHERE message_id = $1', [id])).rows.length;
      expect([await metadata(messageId), await metadata(other)]).toEqual([0, 1]);
      expect(await contentsOf(other)).toHaveLength(4);
      expect(await statuses(other)).toHaveLength(2);
    });

    const WHY = { content: 'stopped too often', isEncrypted: false };
    const errored = async (): Promise<unknown> =>
      (await mods.pool.query('SELECT errored::int AS errored FROM message_statistics WHERE channel_id = $1 AND meta_data_id = 0 AND server_id = $2', [channelId, 'itest-gave-up'])).rows;

    it.each<[string, string, boolean, (messageId: number) => Promise<Result<unknown>>]>([
      ['resetToReceived', 'RECEIVED', false, (id) => mods.MessageService.resetToReceived(channelId, id)],
      ['failUnrouted', 'ERROR', true, (id) => mods.MessageService.failUnrouted(channelId, id, 'itest', WHY)],
    ])('%s takes a source that was transformed and had no destinations', async (_action, status, processed, take) => {
      const messageId = await unfinishedMessage(channelId);
      unwrap<unknown>(await mods.MessageService.updateConnectorMessageStatus(channelId, messageId, 0, 'TRANSFORMED'));

      unwrap(await take(messageId));

      expect(await statuses(messageId)).toEqual([[0, status]]);
      expect((await mods.pool.query('SELECT processed FROM messages WHERE id = $1', [messageId])).rows).toEqual([{ processed }]);
    });

    it('a message that is given up is counted, and says why in place of what an earlier run left', async () => {
      const messageId = await recorded();

      unwrap(await mods.MessageService.failUnrouted(channelId, messageId, 'itest-gave-up', WHY));

      expect(await errored()).toEqual([{ errored: 1 }]);
      expect(unwrap(await mods.MessageService.loadContent(channelId, messageId, 0, PROCESSING_ERROR))).toBe(WHY.content);

      expect((await mods.MessageService.failUnrouted(channelId, messageId, 'itest-gave-up', WHY)).ok).toBe(false);
      expect(await errored()).toEqual([{ errored: 1 }]);
    });

    it.each<[string, (messageId: number) => Promise<unknown>]>([
      ['it has been routed and may have been sent', async (id) => mods.MessageService.updateConnectorMessageStatus(channelId, id, 0, 'TRANSFORMED')],
      ['a destination has been sent to', async (id) => mods.MessageService.updateConnectorMessageStatus(channelId, id, 1, 'SENT')],
      ['a destination is queued', async (id) => mods.MessageService.updateConnectorMessageStatus(channelId, id, 1, 'QUEUED')],
      ['its source has failed', async (id) => mods.MessageService.updateConnectorMessageStatus(channelId, id, 0, 'ERROR')],
      ['it is finished', async (id) => mods.MessageService.markProcessed(channelId, id)],
    ])('is refused, with nothing changed, when %s', async (_why, change) => {
      const messageId = await recorded();
      unwrap(await mods.MessageService.storeContent(channelId, messageId, 1, SENT, 'payload', 'RAW'));
      await change(messageId);
      const before = { contents: await contentsOf(messageId), statuses: await statuses(messageId) };

      const reset = await mods.MessageService.resetToReceived(channelId, messageId);
      const failed = await mods.MessageService.failUnrouted(channelId, messageId, 'itest', WHY);

      expect([reset.ok, failed.ok]).toEqual([false, false]);
      expect({ contents: await contentsOf(messageId), statuses: await statuses(messageId) }).toEqual(before);
    });

    it('is refused for a message that is gone', async () => {
      expect((await mods.MessageService.failUnrouted(channelId, 9_999_999, 'itest', WHY)).ok).toBe(false);
      expect((await mods.MessageService.resetToReceived(channelId, 9_999_999)).ok).toBe(false);
    });
  });
});
