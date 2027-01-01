// A message whose own text begins as stored encrypted content does (#903, D-696). Needs CONTENT_ENCRYPTION_KEY.

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CONTENT_TYPE, createChannelSchema, messageExportQuerySchema, updateChannelSchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, unwrap, WAIT, type ServerModules, type TestActor } from './_setup.js';
import { databaseDestination } from './_database-destination.js';

const textOf = (name: string): string => `enc:v1:a partner wrote this: ${name}`;

describeIntegration('A message that begins as encrypted content does (real Postgres, real database destination)', () => {
  const TABLE = 'itest_encrypted_marker';
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let MessageQueryService: typeof import('../../src/services/message-query.service.js').MessageQueryService;
  let MessageExportService: typeof import('../../src/services/message-export.service.js').MessageExportService;
  let MessageReprocessService: typeof import('../../src/services/message-reprocess.service.js').MessageReprocessService;
  let engineMod: typeof import('../../src/engine.js');
  let channelId: string;

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    ({ MessageQueryService } = await import('../../src/services/message-query.service.js'));
    ({ MessageExportService } = await import('../../src/services/message-export.service.js'));
    ({ MessageReprocessService } = await import('../../src/services/message-reprocess.service.js'));
    engineMod = await import('../../src/engine.js');
  });

  beforeEach(async () => {
    await mods.pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
    await mods.pool.query(`CREATE TABLE ${TABLE} (message_id bigint, content text)`);
    channelId = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-903-${randomUUID()}`, enabled: true, inboundDataType: 'RAW', outboundDataType: 'RAW',
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];', pollingIntervalMs: 600_000 },
      destinations: [databaseDestination('Partner', 'ALWAYS', `INSERT INTO ${TABLE} VALUES (\${messageId}::bigint, \${content})`)],
    }), actor)).id;
  });

  afterEach(async () => {
    await deployment.stop(channelId, actor);
    await deployment.undeploy(channelId, actor);
    await deleteTestChannel(mods, channelId);
    await mods.pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
  });

  afterAll(async () => {
    if (engineMod) await engineMod.getEngine().dispose();
    await mods?.pool.end();
  });

  async function deploy(): Promise<void> {
    if (engineMod.getEngine().getRuntime(channelId)) unwrap(await deployment.redeploy(channelId, actor));
    else unwrap(await deployment.deploy(channelId, actor));
    if (engineMod.getEngine().getRuntime(channelId)!.runtime.getState() !== 'STARTED') unwrap(await deployment.start(channelId, actor));
  }

  async function deployWith(encryptData: boolean): Promise<void> {
    const { revision } = unwrap(await mods.ChannelService.getById(channelId));
    unwrap(await mods.ChannelService.update(channelId, updateChannelSchema.parse({ revision, enabled: true, properties: { encryptData } }), actor));
    await deploy();
  }

  const send = async (text: string): Promise<number> => unwrap(await engineMod.getEngine().getRuntime(channelId)!.processMessage(text)).messageId;

  const atPartner = async (): Promise<unknown[]> =>
    (await mods.pool.query(`SELECT message_id::int AS "messageId", content FROM ${TABLE} ORDER BY message_id`)).rows;

  const delivered = (...messages: readonly { readonly messageId: number; readonly content: string }[]): Promise<void> =>
    vi.waitFor(async () => { expect(await atPartner()).toEqual([...messages].sort((a, b) => a.messageId - b.messageId)); }, WAIT);

  /** Whether each stored content of a message is flagged as encrypted, and begins as such content does. */
  async function stored(messageId: number): Promise<unknown[]> {
    return (await mods.pool.query(
      `SELECT DISTINCT is_encrypted AS flag, content NOT LIKE '%a partner wrote this%' AS hidden FROM message_content
        WHERE channel_id = $1 AND message_id = $2 AND content_type IN ($3, $4)`, [channelId, messageId, CONTENT_TYPE.RAW, CONTENT_TYPE.SENT],
    )).rows;
  }

  async function shown(messageId: number): Promise<unknown> {
    const { connectors } = unwrap(await MessageQueryService.getMessageDetail(channelId, messageId));
    return { raw: connectors.find((c) => c.metaDataId === 0)?.content['raw'], sent: connectors.find((c) => c.metaDataId === 1)?.content['sent'] };
  }

  const exportAll = (): ReturnType<typeof MessageExportService.collect> =>
    MessageExportService.collect(channelId, messageExportQuerySchema.parse({ includeContent: 'true', reason: 'itest' }));

  it('MSG-ENC-03: is delivered from a queue, shown, exported, resent and reprocessed, also when the encryption of its channel was turned on and off', async () => {
    const messages: { messageId: number; content: string }[] = [];
    for (const [name, encryptData] of [['before', false], ['on', true], ['off again', false]] as const) {
      await deployWith(encryptData);
      messages.push({ messageId: await send(textOf(name)), content: textOf(name) });
      await delivered(...messages);
      expect(await stored(messages.at(-1)!.messageId)).toEqual([{ flag: encryptData, hidden: encryptData }]);
    }

    for (const { messageId, content } of messages) expect(await shown(messageId)).toEqual({ raw: content, sent: content });
    expect(unwrap(await exportAll()).rows.map((r) => [r.messageId, r.content])).toEqual([...messages].reverse().map((m) => [m.messageId, m.content]));

    await mods.pool.query(`DELETE FROM ${TABLE}`);
    for (const { messageId } of messages) {
      await vi.waitFor(async () => { unwrap(await MessageReprocessService.resendDestination(channelId, messageId, 1)); }, WAIT);
    }
    await delivered(...messages);

    await mods.pool.query(`DELETE FROM ${TABLE}`);
    const again: typeof messages = [];
    for (const { messageId, content } of messages) again.push({ messageId: unwrap(await MessageReprocessService.reprocessMessage(channelId, messageId)).newMessageId, content });
    await delivered(...again);
  });

  it('MSG-ENC-03: is delivered by crash recovery and from a queue, of both kinds, after a start', async () => {
    const left: { messageId: number; content: string }[] = [];
    for (const encryptData of [false, true]) {
      const store = engineMod.createMessageStoreAdapter({ messageStorageMode: 'PRODUCTION', removeContentOnCompletion: false, removeAttachmentsOnCompletion: false, encryptData });
      const unfinished = textOf(`unfinished, encrypted ${String(encryptData)}`);
      const { messageId } = unwrap(await store.initializeMessage!(channelId, 'itest', 'Source', [
        { metaDataId: 0, contentType: CONTENT_TYPE.RAW, content: unfinished, dataType: 'RAW' },
        { metaDataId: 0, contentType: CONTENT_TYPE.SOURCE_MAP, content: '{}', dataType: 'JSON' },
      ]));
      left.push({ messageId, content: unfinished });

      const waiting = textOf(`on the queue, encrypted ${String(encryptData)}`);
      const queued = unwrap(await store.createMessage(channelId, 'itest')).messageId;
      unwrap(await store.createConnectorMessage(channelId, queued, 0, 'Source', 'SENT'));
      unwrap(await store.createConnectorMessage(channelId, queued, 1, 'Partner', 'QUEUED'));
      unwrap(await store.storeContent(channelId, queued, 1, CONTENT_TYPE.SENT, waiting, 'RAW'));
      unwrap(await store.markProcessed(channelId, queued));
      left.push({ messageId: queued, content: waiting });
    }

    await deploy();

    await delivered(...left);
  });

  it('MSG-ENC-04: is not shown, exported or reprocessed when it is flagged as encrypted and cannot be decrypted, and the export names it', async () => {
    await deploy();
    const fine = await send(textOf('fine'));
    const broken = await send(textOf('broken'));
    await delivered({ messageId: fine, content: textOf('fine') }, { messageId: broken, content: textOf('broken') });
    await mods.pool.query('UPDATE message_content SET is_encrypted = true WHERE channel_id = $1 AND message_id = $2', [channelId, broken]);

    expect(await MessageQueryService.getMessageDetail(channelId, broken)).toMatchObject({ ok: false, value: null });
    expect(await MessageReprocessService.reprocessMessage(channelId, broken)).toMatchObject({ ok: false, value: null });
    expect((await exportAll()).error).toMatchObject({ code: 'INTERNAL', message: expect.stringContaining(`of message ${String(broken)} cannot be decrypted`) as string });
    expect(await shown(fine)).toEqual({ raw: textOf('fine'), sent: textOf('fine') });
  });
});
