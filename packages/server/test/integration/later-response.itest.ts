// A response transformer runs on the answer of a queued delivery, a resend and a delivery after a
// server stop, with the maps the message was routed with (#416, D-494).

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { CONTENT_TYPE, createChannelSchema, type ContentType } from '@galvanigraph/core-models';
import { adminActor, closeServer, deleteTestChannel, describeIntegration, listen, loadServerModules, unwrap, WAIT, type ServerModules, type TestActor } from './_setup.js';
import { databaseDestination } from './_database-destination.js';

describeIntegration('The response transformer of a later delivery (real Postgres, real database destination)', () => {
  const TABLE = 'itest_later_response';
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let reprocess: typeof import('../../src/services/message-reprocess.service.js').MessageReprocessService;
  let engineMod: typeof import('../../src/engine.js');
  let channelId: string | null = null;
  let partner: Server | undefined;

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    ({ MessageReprocessService: reprocess } = await import('../../src/services/message-reprocess.service.js'));
    engineMod = await import('../../src/engine.js');
  });

  beforeEach(async () => {
    await mods.pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
    await mods.pool.query(`CREATE TABLE ${TABLE} (message_id bigint)`);
  });

  afterEach(async () => {
    if (channelId !== null) {
      await deployment.stop(channelId, actor);
      await deployment.undeploy(channelId, actor);
      await deleteTestChannel(mods, channelId);
      channelId = null;
    }
    await closeServer(partner);
    partner = undefined;
    await mods.pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
  });

  afterAll(async () => {
    if (engineMod) await engineMod.getEngine().dispose();
    await mods?.pool.end();
  });

  /** The table's answer is its row count. */
  const deliver = (queueMode: string): Promise<number> =>
    deliverTo(databaseDestination('Partner', queueMode, `INSERT INTO ${TABLE} VALUES (\${messageId}::bigint)`));

  async function deliverTo(destination: Record<string, unknown>): Promise<number> {
    const channel = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-416-${randomUUID()}`, enabled: true, inboundDataType: 'RAW', outboundDataType: 'RAW', properties: { messageStorageMode: 'PRODUCTION' },
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];', pollingIntervalMs: 600_000 },
      transformers: [{ metaDataId: 1, inboundDataType: 'RAW', outboundDataType: 'RAW', steps: [{ type: 'JAVASCRIPT', script: "$co('mrn', 'MRN of ' + msg);" }] }],
      destinations: [{
        ...destination,
        responseTransformer: "return msg + ' row for ' + $co('mrn');", responseTransformerLanguage: 'JAVASCRIPT',
      }],
    }), actor));
    channelId = channel.id;
    expect(channel.messageStorageMode).toBe('PRODUCTION');
    await start();
    return unwrap(await engineMod.getEngine().getRuntime(channelId)!.processMessage('a patient')).messageId;
  }

  async function start(): Promise<void> {
    unwrap(await deployment.deploy(channelId!, actor));
    if (engineMod.getEngine().getRuntime(channelId!)!.runtime.getState() !== 'STARTED') unwrap(await deployment.start(channelId!, actor));
  }

  const content = async (messageId: number, contentType: ContentType): Promise<string | null> =>
    unwrap(await mods.MessageService.loadContent(channelId!, messageId, 1, contentType));

  const rows = async (): Promise<number> => (await mods.pool.query(`SELECT 1 FROM ${TABLE}`)).rows.length;

  const status = async (messageId: number): Promise<string | undefined> =>
    unwrap(await mods.MessageService.getConnectorMessages(channelId!, messageId)).find((c) => c.metaDataId === 1)?.status;

  async function sent(messageId: number, times: number): Promise<void> {
    await vi.waitFor(async () => {
      expect(await status(messageId)).toBe('SENT');
      expect(await rows()).toBe(times);
    }, WAIT);
  }

  async function delivered(messageId: number, times: number): Promise<void> {
    await sent(messageId, times);
    expect(await content(messageId, CONTENT_TYPE.PROCESSING_ERROR)).toBeNull();
    expect(await content(messageId, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe('1 row for MRN of a patient');
  }

  const forget = async (messageId: number): Promise<void> => {
    unwrap(await mods.MessageService.removeContent(channelId!, messageId, 1, CONTENT_TYPE.RESPONSE_TRANSFORMED));
  };

  it('from the queue, and for a resend', async () => {
    const messageId = await deliver('ALWAYS');
    await delivered(messageId, 1);

    await forget(messageId);
    unwrap(await reprocess.resendDestination(channelId!, messageId, 1));
    await delivered(messageId, 2);
  });

  it('CONN-DST-18: takes its answer to an earlier delivery with it when it is gone from the channel (#759)', async () => {
    const messageId = await deliver('ALWAYS');
    await delivered(messageId, 1);

    unwrap(await deployment.stop(channelId!, actor));
    unwrap(await deployment.undeploy(channelId!, actor));
    await mods.pool.query('UPDATE channel_connectors SET response_transformer = NULL WHERE channel_id = $1', [channelId]);
    await start();
    expect(await content(messageId, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe('1 row for MRN of a patient');
    unwrap(await reprocess.resendDestination(channelId!, messageId, 1));

    await sent(messageId, 2);
    expect(await content(messageId, CONTENT_TYPE.RESPONSE)).toBe('1');
    expect(await content(messageId, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBeNull();
  });

  it('CONN-DST-18: shows the latest answer while the queue retries, and keeps it when the partner is gone (#763)', async () => {
    let answer: { readonly status: number; readonly body: string } | null = { status: 200, body: 'taken' };
    const { server, base } = await listen((req, res) => {
      if (answer === null) { req.socket.destroy(); return; }
      res.writeHead(answer.status, { 'content-type': 'text/plain; charset=utf-8' }).end(answer.body);
    });
    partner = server;
    const messageId = await deliverTo({ name: 'Partner', enabled: true, connectorType: 'HTTP', queueMode: 'ALWAYS', retryIntervalMs: 100, properties: { url: base, method: 'POST' } });
    const shown = async (): Promise<ReadonlyArray<string | null>> =>
      [await content(messageId, CONTENT_TYPE.RESPONSE), await content(messageId, CONTENT_TYPE.RESPONSE_TRANSFORMED)];
    const reason = (): Promise<string | null> => content(messageId, CONTENT_TYPE.ERROR);
    await expect.poll(shown).toEqual(['taken', 'taken row for MRN of a patient']);
    // The queue stores an answer before it lets go of the message, and a resend in between is refused (#799).
    await expect.poll(() => status(messageId)).toBe('SENT');

    answer = { status: 503, body: 'busy' };
    unwrap(await reprocess.resendDestination(channelId!, messageId, 1));
    await expect.poll(shown).toEqual(['busy', null]);
    await expect.poll(reason).toContain('503');

    answer = null;
    await expect.poll(reason).not.toContain('503');
    expect(await shown()).toEqual(['busy', null]);

    answer = { status: 503, body: '' };
    await expect.poll(shown).toEqual([null, null]);
    await expect.poll(reason).toContain('503');

    answer = { status: 200, body: 'taken again' };
    await expect.poll(shown).toEqual(['taken again', 'taken again row for MRN of a patient']);
  });

  it('after a server stop, for a destination that never queues', async () => {
    const messageId = await deliver('NEVER');
    await delivered(messageId, 1);

    unwrap(await deployment.stop(channelId!, actor));
    unwrap(await deployment.undeploy(channelId!, actor));
    await forget(messageId);
    const as = (status: string, metaDataId: number): Promise<unknown> =>
      mods.pool.query('UPDATE connector_messages SET status = $4 WHERE channel_id = $1 AND message_id = $2 AND meta_data_id = $3', [channelId, messageId, metaDataId, status]);
    await as('TRANSFORMED', 0);
    await as('RECEIVED', 1);
    await mods.pool.query('UPDATE messages SET processed = false, processed_at = NULL WHERE channel_id = $1 AND id = $2', [channelId, messageId]);

    await start();
    await delivered(messageId, 2);
  });
});
