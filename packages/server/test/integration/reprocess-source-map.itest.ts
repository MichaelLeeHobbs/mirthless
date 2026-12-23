// A reprocess runs with the source map that the message came with (#756).

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { CONTENT_TYPE, createChannelSchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, unwrap, type ServerModules, type TestActor } from './_setup.js';

describeIntegration('The source map of a reprocessed message (real Postgres)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let reprocess: typeof import('../../src/services/message-reprocess.service.js').MessageReprocessService;
  let engineMod: typeof import('../../src/engine.js');
  let shutdown: typeof import('../../src/lib/shutdown.js');
  const created: string[] = [];

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    ({ MessageReprocessService: reprocess } = await import('../../src/services/message-reprocess.service.js'));
    engineMod = await import('../../src/engine.js');
    shutdown = await import('../../src/lib/shutdown.js');
  });

  afterEach(async () => {
    await shutdown.undeployAll(engineMod.getEngine(), { error: () => {} });
    for (const id of created.splice(0).reverse()) await deleteTestChannel(mods, id);
  });

  afterAll(async () => {
    if (engineMod) await engineMod.getEngine().dispose();
    await mods?.pool.end();
  });

  const ANSWERS = { name: 'Partner', connectorType: 'JAVASCRIPT', queueMode: 'NEVER', properties: { script: 'return msg;' } };

  /** Takes only a message of the file a.txt. */
  async function channel(properties: Readonly<Record<string, unknown>>, destination: Readonly<Record<string, unknown>> = ANSWERS): Promise<string> {
    const { id } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-756-${randomUUID()}`, enabled: true, responseMode: 'AUTO_AFTER_DESTINATIONS', inboundDataType: 'RAW', outboundDataType: 'RAW',
      properties: { initialState: 'STARTED', ...properties },
      sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {},
      filters: [{ rules: [{ type: 'JAVASCRIPT', script: "return sourceMap.file === 'a.txt';" }] }],
      transformers: [{ inboundDataType: 'RAW', outboundDataType: 'RAW', steps: [{ type: 'JAVASCRIPT', script: "msg = [msg, sourceMap.file, sourceMap.reprocessedFrom].join(' ');" }] }],
      destinations: [destination],
    }), actor));
    created.push(id);
    unwrap(await deployment.deploy(id, actor));
    return id;
  }

  const send = async (id: string, sourceMap: Record<string, unknown>): Promise<number> => unwrap(await engineMod.getEngine().sendMessage(id, 'order', sourceMap)).messageId;

  async function statuses(id: string, messageId: number): Promise<string[]> {
    const { rows } = await mods.pool.query<{ status: string }>('SELECT status FROM connector_messages WHERE channel_id = $1 AND message_id = $2 ORDER BY meta_data_id', [id, messageId]);
    return rows.map(({ status }) => status);
  }

  it.each([
    ['DEVELOPMENT', false], ['PRODUCTION', false], ['PRODUCTION', true], ['RAW', false],
  ])('passes the same filter again in the %s mode (encrypted: %s), also when it is reprocessed once more', async (messageStorageMode, encryptData) => {
    const id = await channel({ messageStorageMode, encryptData });
    const first = await send(id, { file: 'a.txt' });

    const second = unwrap(await reprocess.reprocessMessage(id, first)).newMessageId;
    const third = unwrap(await reprocess.reprocessMessage(id, second)).newMessageId;

    expect([await statuses(id, second), await statuses(id, third)]).toEqual([['SENT', 'SENT'], ['SENT', 'SENT']]);
    const { rows } = await mods.pool.query<{ content: string }>('SELECT content FROM message_content WHERE channel_id = $1 AND content_type = $2 AND meta_data_id = 0 ORDER BY message_id', [id, CONTENT_TYPE.SOURCE_MAP]);
    expect(rows).toHaveLength(3);
    expect(rows.some(({ content }) => content.includes('a.txt'))).toBe(!encryptData);
    if (messageStorageMode === 'RAW') return;
    expect(unwrap(await mods.MessageService.loadContent(id, second, 1, CONTENT_TYPE.RESPONSE))).toBe(`order a.txt ${String(first)}`);
    expect(unwrap(await mods.MessageService.loadContent(id, third, 1, CONTENT_TYPE.RESPONSE))).toBe(`order a.txt ${String(second)}`);
  });

  it('sends a message again that a loop had ended', async () => {
    const target = await channel({ messageStorageMode: 'PRODUCTION' }, ANSWERS);
    const id = await channel({ messageStorageMode: 'PRODUCTION' }, { name: 'Next', connectorType: 'CHANNEL', queueMode: 'ALWAYS', retryIntervalMs: 100, properties: { targetChannelId: target } });
    const first = await send(id, { file: 'a.txt', connectorType: 'SCRIPT', channelHops: 25 });
    await expect.poll(() => statuses(id, first)).toEqual(['SENT', 'ERROR']);

    const second = unwrap(await reprocess.reprocessMessage(id, first)).newMessageId;

    await expect.poll(() => statuses(id, second)).toEqual(['SENT', 'SENT']);
  });

  it('is not made from one that cannot be read', async () => {
    const id = await channel({ messageStorageMode: 'PRODUCTION' });
    const first = await send(id, { file: 'a.txt' });
    await mods.pool.query("UPDATE message_content SET content = 'a.txt' WHERE channel_id = $1 AND content_type = $2", [id, CONTENT_TYPE.SOURCE_MAP]);

    expect(await reprocess.reprocessMessage(id, first)).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringContaining('cannot be read') as string } });

    const { rows } = await mods.pool.query('SELECT id FROM messages WHERE channel_id = $1', [id]);
    expect(rows).toHaveLength(1);
  });
});
