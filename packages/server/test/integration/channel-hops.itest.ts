// A routing loop through a queue, by Channel Writers (#512) and by scripts (#588). The queue sends each
// message after the hand-off that made it is over, so only what is stored with it can count the hops.

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CONTENT_TYPE, createAlertSchema, createChannelSchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, lookedTwice, unwrap, WAIT, type ServerModules, type TestActor } from './_setup.js';

const HL7 = 'MSH|^~\\&|LAB|HOSP|EHR|HOSP|20261222080000||ADT^A01|M1|P|2.5\rPID|1||4711';
const MAX_HOPS = 25;

describeIntegration('PIPE-RTE-07: a routing loop through a queue (real Postgres)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js');
  let engineMod: typeof import('../../src/engine.js');
  let shutdown: typeof import('../../src/lib/shutdown.js');
  let alerts: typeof import('../../src/services/alert.service.js').AlertService;
  const created: string[] = [];
  const createdAlerts: string[] = [];

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    deployment = await import('../../src/services/deployment.service.js');
    engineMod = await import('../../src/engine.js');
    shutdown = await import('../../src/lib/shutdown.js');
    alerts = (await import('../../src/services/alert.service.js')).AlertService;
  });

  afterEach(async () => {
    await shutdown.undeployAll(engineMod.getEngine(), { error: () => {} });
    for (const id of createdAlerts.splice(0)) unwrap(await alerts.delete(id));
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

  it('ends after 25 hops, with an error on the last message', { timeout: 4 * WAIT.timeout }, async () => {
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

  interface Routed {
    readonly name: string;
    readonly source: 'CHANNEL' | 'JAVASCRIPT';
    readonly transformer?: string;
    readonly destination: Readonly<Record<string, unknown>>;
  }

  /** Under PRODUCTION too. A JAVASCRIPT source gives no message of its own here. */
  async function createRouted({ name, source, transformer, destination }: Routed): Promise<string> {
    const { id } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name, enabled: true, responseMode: 'AUTO_AFTER_DESTINATIONS', inboundDataType: 'HL7V2', outboundDataType: 'HL7V2',
      properties: { initialState: 'STARTED', messageStorageMode: 'PRODUCTION' }, sourceConnectorType: source,
      sourceConnectorProperties: source === 'CHANNEL' ? {} : { script: 'return null;', pollingIntervalMs: 3_600_000 },
      transformers: transformer === undefined ? [] : [{ inboundDataType: 'HL7V2', outboundDataType: 'HL7V2', steps: [{ type: 'JAVASCRIPT', script: transformer }] }],
      destinations: [{ name: 'Next', retryIntervalMs: 100, retryCount: 0, ...destination }],
    }), actor));
    created.push(id);
    return id;
  }

  /** One for each message of the channels, in the order they were made: the error of its source or its destination, or null. */
  async function errorsOf(channels: readonly string[]): Promise<(string | null)[]> {
    return (await mods.pool.query<{ error: string | null }>(
      `SELECT max(c.content) AS error FROM messages m
       LEFT JOIN message_content c ON c.channel_id = m.channel_id AND c.message_id = m.id AND c.content_type = ANY($2)
       WHERE m.channel_id = ANY($1) GROUP BY m.id ORDER BY m.id`, [channels, [CONTENT_TYPE.ERROR, CONTENT_TYPE.PROCESSING_ERROR]],
    )).rows.map((r) => r.error);
  }

  async function endsAtTheLimit(channels: readonly string[]): Promise<void> {
    await vi.waitFor(async () => {
      expect((await errorsOf(channels)).at(-1)).toContain('routing loop');
    }, { ...WAIT, timeout: 3 * WAIT.timeout });
    await lookedTwice();
    expect(await errorsOf(channels)).toHaveLength(MAX_HOPS + 1);
  }

  it('ends when a script hands on what a queued Channel Writer sent (#588)', { timeout: 4 * WAIT.timeout }, async () => {
    const firstName = `itest-588-first-${randomUUID()}`;
    const second = await createRouted({
      name: `itest-588-second-${randomUUID()}`, source: 'CHANNEL', transformer: `await routeMessage('${firstName}', rawData);`,
      destination: { connectorType: 'JAVASCRIPT', queueMode: 'NEVER', properties: { script: 'return 1;' } },
    });
    const first = await createRouted({
      name: firstName, source: 'JAVASCRIPT', destination: { connectorType: 'CHANNEL', queueMode: 'ALWAYS', properties: { targetChannelId: second } },
    });
    for (const id of [second, first]) unwrap(await deployment.DeploymentService.deploy(id, actor));

    unwrap(await engineMod.getEngine().sendMessage(first, HL7));

    await endsAtTheLimit([first, second]);
  });

  it('ends when a queued JavaScript destination hands on (#588)', { timeout: 4 * WAIT.timeout }, async () => {
    const name = `itest-588-script-${randomUUID()}`;
    const id = await createRouted({
      name, source: 'JAVASCRIPT',
      destination: { connectorType: 'JAVASCRIPT', queueMode: 'ALWAYS', properties: { script: `await routeMessage('${name}', rawData);` } },
    });
    unwrap(await deployment.DeploymentService.deploy(id, actor));

    unwrap(await engineMod.getEngine().sendMessage(id, HL7));

    await endsAtTheLimit([id]);
  });

  it('ends when the response transformer of a queued destination hands on (#416)', { timeout: 4 * WAIT.timeout }, async () => {
    const name = `itest-416-response-${randomUUID()}`;
    const id = await createRouted({
      name, source: 'JAVASCRIPT',
      destination: {
        connectorType: 'JAVASCRIPT', queueMode: 'ALWAYS', properties: { script: 'return 1;' },
        responseTransformer: `await routeMessage('${name}', rawData);`, responseTransformerLanguage: 'JAVASCRIPT',
      },
    });
    unwrap(await deployment.DeploymentService.deploy(id, actor));

    unwrap(await engineMod.getEngine().sendMessage(id, HL7));

    await endsAtTheLimit([id]);
  });

  it('does not hold the queue of a JavaScript destination that is refused, which gives up at once (#588)', async () => {
    const id = await createRouted({
      name: `itest-588-held-${randomUUID()}`, source: 'JAVASCRIPT',
      destination: { connectorType: 'JAVASCRIPT', queueMode: 'ALWAYS', properties: { script: "if (rawData === 'refused') await routeMessage('anywhere', rawData);" } },
    });
    const { MessageService } = mods;
    for (const [content, sourceMap] of [['refused', { connectorType: 'SCRIPT', channelHops: MAX_HOPS }], ['behind it', {}]] as const) {
      const { messageId } = unwrap(await MessageService.initializeMessage(id, 'itest', 'Source', [
        { metaDataId: 0, contentType: CONTENT_TYPE.RAW, content, dataType: 'HL7V2' },
        { metaDataId: 0, contentType: CONTENT_TYPE.SOURCE_MAP, content: JSON.stringify(sourceMap), dataType: 'JSON' },
      ]));
      unwrap(await MessageService.createConnectorMessage(id, messageId, 1, 'Next', 'QUEUED'));
      unwrap(await MessageService.storeContent(id, messageId, 1, CONTENT_TYPE.SENT, content, 'HL7V2'));
      unwrap(await MessageService.storeContent(id, messageId, 1, CONTENT_TYPE.CHANNEL_MAP, '{}', 'JSON'));
      unwrap(await MessageService.markProcessed(id, messageId));
    }

    unwrap(await deployment.DeploymentService.deploy(id, actor));

    await vi.waitFor(async () => {
      expect(await sends([id])).toEqual([{ status: 'ERROR', error: expect.stringContaining('routing loop') }, { status: 'SENT', error: null }]);
    }, WAIT);
  });

  /** A channel that takes plain text and passes it on to another, which ends there. */
  async function alertRoute(): Promise<readonly [end: string, first: string]> {
    const common = {
      enabled: true, responseMode: 'AUTO_AFTER_DESTINATIONS', inboundDataType: 'RAW', outboundDataType: 'RAW',
      properties: { initialState: 'STARTED' }, sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {},
    };
    const end = unwrap(await mods.ChannelService.create(createChannelSchema.parse({ ...common, name: `itest-512-end-${randomUUID()}` }), actor)).id;
    created.push(end);
    const first = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      ...common, name: `itest-512-alert-${randomUUID()}`,
      destinations: [{ name: 'On', connectorType: 'CHANNEL', queueMode: 'NEVER', properties: { targetChannelId: end } }],
    }), actor)).id;
    created.push(first);
    return [end, first];
  }

  /** A message that has made all its hops, on a channel that stopped before it sent it on. */
  async function atTheLimit(next: string): Promise<string> {
    const id = await create(`'${next}'`, false, 'NEVER');
    unwrap(await mods.MessageService.initializeMessage(id, 'itest', 'Source', [
      { metaDataId: 0, contentType: CONTENT_TYPE.RAW, content: HL7, dataType: 'HL7V2' },
      { metaDataId: 0, contentType: CONTENT_TYPE.SOURCE_MAP, content: JSON.stringify({ connectorType: 'CHANNEL', channelHops: MAX_HOPS }), dataType: 'JSON' },
    ]));
    return id;
  }

  it('counts on for a message that is run again after a restart', async () => {
    const second = await create("$s('sourceChannelId')", false);
    const first = await atTheLimit(second);

    for (const id of [second, first]) unwrap(await deployment.DeploymentService.deploy(id, actor));

    await vi.waitFor(async () => {
      expect(await sends([first, second])).toEqual([{ status: 'ERROR', error: expect.stringContaining('routing loop') }]);
    }, WAIT);
  });

  it('starts the count again for the alert about it, which a Channel Writer sends on', async () => {
    const [end, alertChannel] = await alertRoute();
    const first = await atTheLimit(end);
    createdAlerts.push(unwrap(await alerts.create(createAlertSchema.parse({
      name: `itest-512-alert-${randomUUID()}`, channelIds: [first],
      trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: null },
      actions: [{ type: 'CHANNEL', channelId: alertChannel }],
    }))).id);

    for (const id of [end, alertChannel, first]) unwrap(await deployment.DeploymentService.deploy(id, actor));

    await vi.waitFor(async () => {
      expect(await sends([alertChannel])).toEqual([{ status: 'SENT', error: null }]);
    }, WAIT);
  });
});
