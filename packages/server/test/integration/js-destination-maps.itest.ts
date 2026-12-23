// What the script of a JavaScript destination changes in the maps of its message goes on (#728, D-544).

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CONTENT_TYPE, createChannelSchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, unwrap, WAIT, type ServerModules, type TestActor } from './_setup.js';

const ORDER = `
  if ($c('draft') !== 'from the source') throw new Error('no draft');
  $c('orderId', 7);
  $c('draft', undefined);
  $c('orderNo', $co('orderNo'));
  $co('step', $co('step') + 1);
  delete connectorMap.gone;
  $r('notes', $r('notes').concat('ordered'));
  return 'ordered';`;
const SEEN = "return JSON.stringify([$c('orderId') ?? null, $c('draft') ?? null, $c('orderNo') ?? null, $r('notes')]);";
const AFTER = '[7,null,"5",["routed","ordered"]]';
const TRANSFORMED = '7|no draft|2|not there|routed,ordered';

describeIntegration('The maps after a JavaScript destination (real Postgres, real scripts)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let engineMod: typeof import('../../src/engine.js');
  let channelId: string | null = null;

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    engineMod = await import('../../src/engine.js');
  });

  afterEach(async () => {
    if (channelId === null) return;
    await deployment.stop(channelId, actor);
    await deployment.undeploy(channelId, actor);
    await deleteTestChannel(mods, channelId);
    channelId = null;
  });

  afterAll(async () => {
    if (engineMod) await engineMod.getEngine().dispose();
    await mods?.pool.end();
  });

  async function send(queueMode: string): Promise<{ readonly messageId: number; readonly response?: string | undefined }> {
    const script = (name: string, code: string, rest: Record<string, unknown> = {}): Record<string, unknown> =>
      ({ name, enabled: true, connectorType: 'JAVASCRIPT', properties: { script: code }, ...rest });
    const { id } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-728-${randomUUID()}`, enabled: true, inboundDataType: 'RAW', outboundDataType: 'RAW', responseMode: 'POSTPROCESSOR',
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];', pollingIntervalMs: 600_000 },
      scripts: { postprocessor: SEEN },
      transformers: [
        { inboundDataType: 'RAW', outboundDataType: 'RAW', steps: [{ type: 'JAVASCRIPT', script: "$c('draft', 'from the source'); $r('notes', ['routed']);" }] },
        { metaDataId: 1, inboundDataType: 'RAW', outboundDataType: 'RAW', steps: [{ type: 'JAVASCRIPT', script: "$co('orderNo', '5'); $co('step', 1); $co('gone', 'G');" }] },
      ],
      destinations: [
        script('Order', ORDER, {
          queueMode, responseTransformer: "return [$c('orderId'), $c('draft') ?? 'no draft', $co('step'), $co('gone') ?? 'not there', $r('notes')].join('|');", responseTransformerLanguage: 'JAVASCRIPT',
        }),
        script('After it', SEEN, { waitForPrevious: true }),
      ],
    }), actor));
    channelId = id;
    unwrap(await deployment.deploy(id, actor));
    if (engineMod.getEngine().getRuntime(id)!.runtime.getState() !== 'STARTED') unwrap(await deployment.start(id, actor));
    return unwrap(await engineMod.getEngine().getRuntime(id)!.processMessage('a patient'));
  }

  const content = async (messageId: number, metaDataId: number, contentType: Parameters<ServerModules['MessageService']['loadContent']>[3]): Promise<string | null> =>
    unwrap(await mods.MessageService.loadContent(channelId!, messageId, metaDataId, contentType));

  it('reaches its response transformer, the destination that waits for it and the postprocessor', async () => {
    const { messageId, response } = await send('NEVER');

    expect(await content(messageId, 1, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe(TRANSFORMED);
    expect(await content(messageId, 2, CONTENT_TYPE.RESPONSE)).toBe(AFTER);
    expect(response).toBe(AFTER);
  });

  it('reaches its response transformer from the queue', async () => {
    const { messageId } = await send('ALWAYS');

    await vi.waitFor(async () => { expect(await content(messageId, 1, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe(TRANSFORMED); }, WAIT);
  });

  it('is what it was the first time when the message is sent again, since that starts with the maps as they were routed', async () => {
    const { MessageReprocessService } = await import('../../src/services/message-reprocess.service.js');
    const { messageId } = await send('ALWAYS');
    const status = async (): Promise<unknown> =>
      (await mods.pool.query('SELECT status FROM connector_messages WHERE channel_id = $1 AND message_id = $2 AND meta_data_id = 1', [channelId, messageId])).rows[0]?.status;
    await vi.waitFor(async () => { expect(await status()).toBe('SENT'); }, WAIT);
    await mods.pool.query('DELETE FROM message_content WHERE channel_id = $1 AND message_id = $2 AND meta_data_id = 1 AND content_type = $3', [channelId, messageId, CONTENT_TYPE.RESPONSE_TRANSFORMED]);

    unwrap(await MessageReprocessService.resendDestination(channelId!, messageId, 1));

    await vi.waitFor(async () => { expect(await content(messageId, 1, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe(TRANSFORMED); }, WAIT);
  });
});
