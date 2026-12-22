// A routing loop between channels whose Channel Writers queue (#512). The queue sends each message
// after the hand-off that made it is over, so only what is stored with the message can count the hops.

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CONTENT_TYPE, createChannelSchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, lookedTwice, unwrap, WAIT, type ServerModules, type TestActor } from './_setup.js';

const HL7 = 'MSH|^~\\&|LAB|HOSP|EHR|HOSP|20261222080000||ADT^A01|M1|P|2.5\rPID|1||4711';
const MAX_HOPS = 10;

describeIntegration('A routing loop through queued Channel Writers (real Postgres)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js');
  let engineMod: typeof import('../../src/engine.js');
  let shutdown: typeof import('../../src/lib/shutdown.js');
  const created: string[] = [];

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    deployment = await import('../../src/services/deployment.service.js');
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

  /**
   * Under PRODUCTION, which keeps the source map of no other message. The second splits batches, so it
   * records no hand-off, and sends each message back to the channel it came from.
   */
  async function create(next: string, processBatch: boolean, queueMode = 'ALWAYS'): Promise<string> {
    const { id } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-512-loop-${randomUUID()}`, enabled: true, responseMode: 'AUTO_AFTER_DESTINATIONS', inboundDataType: 'HL7V2', outboundDataType: 'HL7V2',
      properties: { initialState: 'STARTED', messageStorageMode: 'PRODUCTION' },
      sourceConnectorType: 'CHANNEL', sourceConnectorProperties: { processBatch },
      transformers: [{ inboundDataType: 'HL7V2', outboundDataType: 'HL7V2', steps: [{ type: 'JAVASCRIPT', script: `$c('next', ${next});` }] }],
      destinations: [{ name: 'Next', connectorType: 'CHANNEL', queueMode, retryIntervalMs: 100, properties: { targetChannelId: '${next}' } }],
    }), actor));
    created.push(id);
    return id;
  }

  interface Sent { readonly status: string; readonly error: string | null }

  /** Each message's Channel Writer, in the order the messages were made. */
  async function sends(channels: readonly string[]): Promise<Sent[]> {
    return (await mods.pool.query<Sent>(
      `SELECT cm.status, c.content AS error FROM connector_messages cm
       LEFT JOIN message_content c ON c.channel_id = cm.channel_id AND c.message_id = cm.message_id AND c.meta_data_id = cm.meta_data_id AND c.content_type = $2
       WHERE cm.channel_id = ANY($1) AND cm.meta_data_id = 1 ORDER BY cm.message_id`, [channels, CONTENT_TYPE.ERROR],
    )).rows;
  }

  it('ends after 10 hops, with an error on the last message', { timeout: 4 * WAIT.timeout }, async () => {
    const second = await create("$s('sourceChannelId')", true);
    const first = await create(`'${second}'`, false);
    for (const id of [second, first]) unwrap(await deployment.DeploymentService.deploy(id, actor));

    unwrap(await engineMod.getEngine().sendMessage(first, HL7));

    const delivered = Array.from({ length: MAX_HOPS }, () => ({ status: 'SENT', error: null }));
    await vi.waitFor(async () => {
      expect(await sends([first, second])).toEqual([...delivered, { status: 'ERROR', error: expect.stringContaining('routing loop') }]);
    }, { ...WAIT, timeout: 3 * WAIT.timeout });
    await lookedTwice();
    expect(await sends([first, second])).toHaveLength(MAX_HOPS + 1);
  });

  it('counts on for a message that is run again after a restart', async () => {
    const second = await create("$s('sourceChannelId')", false);
    const first = await create(`'${second}'`, false, 'NEVER');
    unwrap(await mods.MessageService.initializeMessage(first, 'itest', 'Source', [
      { metaDataId: 0, contentType: CONTENT_TYPE.RAW, content: HL7, dataType: 'HL7V2' },
      { metaDataId: 0, contentType: CONTENT_TYPE.SOURCE_MAP, content: JSON.stringify({ connectorType: 'CHANNEL', channelHops: MAX_HOPS }), dataType: 'JSON' },
    ]));

    for (const id of [second, first]) unwrap(await deployment.DeploymentService.deploy(id, actor));

    await vi.waitFor(async () => {
      expect(await sends([first, second])).toEqual([{ status: 'ERROR', error: expect.stringContaining('routing loop') }]);
    }, WAIT);
  });
});
