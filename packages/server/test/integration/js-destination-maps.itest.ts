// What the script of a JavaScript destination changes in the maps of its message goes on (#728, D-544).

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CONTENT_TYPE, createChannelSchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, unwrap, WAIT, type ServerModules, type TestActor } from './_setup.js';

const ORDER = `
  if ($c('draft') !== 'from the source') throw new Error('no draft');
  $c('orderId', 7);
  $c('draft', undefined);
  $co('step', 'ordered');
  $r('note', 'kept');
  return 'ordered';`;
const SEEN = "return JSON.stringify([$c('orderId') ?? null, $c('draft') ?? null, $c('note') ?? null]);";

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
      scripts: { postprocessor: "return JSON.stringify([$c('orderId') ?? null, $c('draft') ?? null, $r('note') ?? null]);" },
      transformers: [{ inboundDataType: 'RAW', outboundDataType: 'RAW', steps: [{ type: 'JAVASCRIPT', script: "$c('draft', 'from the source');" }] }],
      destinations: [
        script('Order', ORDER, {
          queueMode, responseTransformer: "return [$c('orderId'), $c('draft') ?? 'no draft', $co('step'), $r('note')].join('|');", responseTransformerLanguage: 'JAVASCRIPT',
        }),
        script('After it', SEEN, { waitForPrevious: true }),
        script('Beside it', SEEN),
      ],
    }), actor));
    channelId = id;
    unwrap(await deployment.deploy(id, actor));
    if (engineMod.getEngine().getRuntime(id)!.runtime.getState() !== 'STARTED') unwrap(await deployment.start(id, actor));
    return unwrap(await engineMod.getEngine().getRuntime(id)!.processMessage('a patient'));
  }

  const content = async (messageId: number, metaDataId: number, contentType: Parameters<ServerModules['MessageService']['loadContent']>[3]): Promise<string | null> =>
    unwrap(await mods.MessageService.loadContent(channelId!, messageId, metaDataId, contentType));

  it('reaches its response transformer, the destination that waits for it and the postprocessor, and not one beside it', async () => {
    const { messageId, response } = await send('NEVER');

    expect(await content(messageId, 1, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe('7|no draft|ordered|kept');
    expect(await content(messageId, 2, CONTENT_TYPE.RESPONSE)).toBe('[7,null,"kept"]');
    expect(await content(messageId, 3, CONTENT_TYPE.RESPONSE)).toBe('[null,"from the source",null]');
    expect(response).toBe('[7,null,"kept"]');
  });

  it('reaches its response transformer from the queue', async () => {
    const { messageId } = await send('ALWAYS');

    await vi.waitFor(async () => { expect(await content(messageId, 1, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe('7|no draft|ordered|kept'); }, WAIT);
  });
});
