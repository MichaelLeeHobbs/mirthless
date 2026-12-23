// What a channel that hands a message on is told is what the target's response mode says, for a script's
// `routeMessage` and a Channel Writer alike (D-480, #582).

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CONTENT_TYPE, createChannelSchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, lookedTwice, unwrap, WAIT, type ServerModules, type TestActor } from './_setup.js';

describeIntegration('What a target channel answers to the channel that hands it a message (real Postgres)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let engineMod: typeof import('../../src/engine.js');
  const created: string[] = [];

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    engineMod = await import('../../src/engine.js');
  });

  afterEach(async () => {
    for (const id of created.splice(0).reverse()) {
      await deployment.stop(id, actor);
      unwrap(await deployment.undeploy(id, actor));
      await deleteTestChannel(mods, id);
    }
  });

  afterAll(async () => {
    if (engineMod) await engineMod.getEngine().dispose();
    await mods?.pool.end();
  });

  const common = { enabled: true, inboundDataType: 'RAW', outboundDataType: 'RAW', properties: { initialState: 'STARTED' } } as const;
  const script = (name: string, code: string): Readonly<Record<string, unknown>> => ({ name, connectorType: 'JAVASCRIPT', queueMode: 'NEVER', properties: { script: code } });

  async function deployed(channel: Readonly<Record<string, unknown>>): Promise<string> {
    const { id } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({ ...common, ...channel }), actor));
    created.push(id);
    unwrap(await deployment.deploy(id, actor));
    return id;
  }

  /** One of its two destinations fails each message. */
  async function target(responseMode: string): Promise<{ readonly id: string; readonly name: string }> {
    const name = `itest-582-target-${randomUUID()}`;
    const id = await deployed({
      name, responseMode, sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {},
      destinations: [script('Works', 'return 1;'), script('Fails', "throw new Error('refused');")],
    });
    return { id, name };
  }

  /** Queues on failure, without a limit to its retries. */
  function sender(destination: Readonly<Record<string, unknown>>): Promise<string> {
    return deployed({
      name: `itest-582-sender-${randomUUID()}`, responseMode: 'AUTO_AFTER_DESTINATIONS',
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return null;', pollingIntervalMs: 3_600_000 },
      destinations: [{ ...destination, name: 'To target', queueMode: 'ON_FAILURE', retryIntervalMs: 50, retryCount: 0 }],
    });
  }

  interface Destination { readonly status: string; readonly response: string | null; readonly error: string | null }

  async function destinationOf(channelId: string): Promise<Destination | undefined> {
    return (await mods.pool.query<Destination>(
      `SELECT status, r.content AS response, e.content AS error FROM connector_messages cm
       LEFT JOIN message_content r ON (r.channel_id, r.message_id, r.meta_data_id, r.content_type) = (cm.channel_id, cm.message_id, 1, $2)
       LEFT JOIN message_content e ON (e.channel_id, e.message_id, e.meta_data_id, e.content_type) = (cm.channel_id, cm.message_id, 1, $3)
       WHERE cm.channel_id = $1 AND cm.meta_data_id = 1`, [channelId, CONTENT_TYPE.RESPONSE, CONTENT_TYPE.ERROR],
    )).rows[0];
  }

  async function messagesIn(channelId: string): Promise<number> {
    return Number((await mods.pool.query('SELECT count(*) FROM messages WHERE channel_id = $1', [channelId])).rows[0].count);
  }

  const send = async (channelId: string): Promise<void> => { unwrap(await engineMod.getEngine().sendMessage(channelId, 'order')); };

  const answerOf = (name: string): string => `const r = await routeMessage('${name}', rawData); return JSON.stringify({ success: r.success, filtered: r.filtered, error: r.error, response: r.response });`;

  it('tells a script of the error, once: a queue makes no second message in the target when the script goes on', async () => {
    const { id, name } = await target('AUTO_AFTER_DESTINATIONS');
    const from = await sender(script('To target', answerOf(name)));

    await send(from);
    await lookedTwice();

    expect(await messagesIn(id)).toBe(1);
    const destination = await destinationOf(from);
    expect(destination?.status).toBe('SENT');
    expect(JSON.parse(destination!.response!)).toEqual({ success: false, filtered: false, response: '1', error: expect.stringMatching(/^Channel "itest-582-target-.*" recorded message \d+ with an ERROR status$/) });
  });

  it('runs a script again from the queue when it throws on the error, as on any other', async () => {
    const { id, name } = await target('AUTO_AFTER_DESTINATIONS');
    const from = await sender(script('To target', `const r = await routeMessage('${name}', rawData); if (!r.success) throw new Error(r.error);`));

    await send(from);

    await vi.waitFor(async () => { expect(await messagesIn(id)).toBeGreaterThan(2); }, WAIT);
    expect((await destinationOf(from))?.status).toMatch(/^(QUEUED|PENDING)$/);
  });

  it.each([
    ['answers before its destinations', 'AUTO_BEFORE', { response: '1' }],
    ['answers before its destinations', 'AUTO_AFTER_TRANSFORMER', { response: '1' }],
    ['sends no response', 'NONE', {}],
  ])('tells a script of a success when the target %s (%s)', async (_what, responseMode, response) => {
    const { id, name } = await target(responseMode);
    const from = await sender(script('To target', answerOf(name)));

    await send(from);

    const destination = await destinationOf(from);
    expect(destination?.status).toBe('SENT');
    expect(JSON.parse(destination!.response!)).toEqual({ success: true, filtered: false, ...response });
    expect(await messagesIn(id)).toBe(1);
  });

  it('tells whoever sends it a message from the browser of an error, also when it sends no response', async () => {
    const { id } = await target('NONE');

    expect(unwrap(await engineMod.getEngine().sendMessage(id, 'order')).status).toBe('ERROR');
  });

  it('throws into a script when the target is stopped, and the queue delivers once it runs', async () => {
    const { id, name } = await target('AUTO_BEFORE');
    unwrap(await deployment.stop(id, actor));
    const from = await sender(script('To target', answerOf(name)));

    await send(from);
    expect((await destinationOf(from))?.status).toMatch(/^(QUEUED|PENDING)$/);
    expect(await messagesIn(id)).toBe(0);

    unwrap(await deployment.start(id, actor));
    await vi.waitFor(async () => { expect((await destinationOf(from))?.status).toBe('SENT'); }, WAIT);
    expect(await messagesIn(id)).toBe(1);
  });

  it.each([
    ['AUTO_BEFORE', 'SENT'],
    ['AUTO_AFTER_TRANSFORMER', 'SENT'],
    ['NONE', 'SENT'],
    ['AUTO_AFTER_DESTINATIONS', 'ERROR'],
  ])('makes a Channel Writer to a target that answers by %s read %s, with one message there', async (responseMode, status) => {
    const { id } = await target(responseMode);
    const from = await sender({ connectorType: 'CHANNEL', properties: { targetChannelId: id } });

    await send(from);
    await lookedTwice();

    expect((await destinationOf(from))?.status).toBe(status);
    expect(await messagesIn(id)).toBe(1);
  });
});
