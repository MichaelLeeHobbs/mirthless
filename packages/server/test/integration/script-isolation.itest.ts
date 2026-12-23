// A script that loops or uses up its memory costs its own message, and no other channel's (#348, D-574).

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { createChannelSchema } from '@galvanigraph/core-models';
import { INTEGRATION_LIMIT_MS } from '../time-budgets.js';
import { adminActor, closeServer, deleteTestChannel, describeIntegration, listen, loadServerModules, lookedTwice, unwrap, WAIT, type ServerModules, type TestActor } from './_setup.js';

const ENDLESS = 'for (;;) {}';
const USES_UP_ITS_MEMORY = 'const kept = []; for (;;) kept.push(new Array(100000).fill(kept.length + 0.5));';
/** Answers with how many messages it had before this one. */
const COUNTS = "const n = ($gc('n') ?? 0) + 1; $gc('n', n); return n;";
const MESSAGES = 10;

describeIntegration('A script that does not end (real Postgres, real script processes)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let engineMod: typeof import('../../src/engine.js');
  let server: Server | undefined;
  let base: string;
  const channelIds: string[] = [];

  beforeAll(async () => {
    process.env['SCRIPT_MEMORY_LIMIT_MB'] = '200';
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    engineMod = await import('../../src/engine.js');
    ({ server, base } = await listen((await import('../../src/app.js')).app));
  });

  afterEach(async () => {
    for (const id of channelIds.splice(0)) {
      if (engineMod.getEngine().getRuntime(id)!.runtime.getState() !== 'STOPPED') await deployment.halt(id, actor);
      await deployment.undeploy(id, actor);
      await deleteTestChannel(mods, id);
    }
  });

  afterAll(async () => {
    await closeServer(server);
    if (engineMod) await engineMod.getEngine().dispose();
    await mods?.pool.end();
  });

  interface Scripts { readonly transformer?: string; readonly destination: string; readonly queueMode?: string; readonly timeoutSeconds?: number }

  async function deployed({ transformer, destination, queueMode = 'NEVER', timeoutSeconds = 30 }: Scripts): Promise<string> {
    const { id } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-348-${randomUUID()}`, enabled: true, inboundDataType: 'RAW', outboundDataType: 'RAW', scriptTimeoutSeconds: timeoutSeconds,
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];', pollingIntervalMs: 600_000 },
      transformers: transformer === undefined ? [] : [{ inboundDataType: 'RAW', outboundDataType: 'RAW', steps: [{ type: 'JAVASCRIPT', script: transformer }] }],
      destinations: [{ name: 'Out', enabled: true, connectorType: 'JAVASCRIPT', properties: { script: destination }, queueMode, retryIntervalMs: 100 }],
    }), actor));
    channelIds.push(id);
    unwrap(await deployment.deploy(id, actor));
    if (engineMod.getEngine().getRuntime(id)!.runtime.getState() !== 'STARTED') unwrap(await deployment.start(id, actor));
    return id;
  }

  const send = async (channelId: string): Promise<number> =>
    unwrap(await engineMod.getEngine().getRuntime(channelId)!.processMessage('a patient')).messageId;

  interface Sent { readonly status: string; readonly attempts: number; readonly error: string | null }

  const stored = async (channelId: string, metaDataId: number): Promise<readonly Sent[]> => (await mods.pool.query<Sent>(`
    SELECT cm.status, cm.send_attempts AS attempts, (SELECT string_agg(mc.content, ' ') FROM message_content mc
      WHERE mc.channel_id = cm.channel_id AND mc.message_id = cm.message_id AND mc.meta_data_id = cm.meta_data_id AND mc.content ILIKE '%script%was ended%') AS error
    FROM connector_messages cm WHERE cm.channel_id = $1 AND cm.meta_data_id = $2 ORDER BY cm.message_id`, [channelId, metaDataId])).rows;

  const timesRun = (channelId: string): Promise<unknown> => mods.pool.query(`
    SELECT mc.content FROM message_content mc WHERE mc.channel_id = $1 AND mc.meta_data_id = 1 AND mc.content_type = 6 ORDER BY mc.message_id`, [channelId])
    .then((r) => r.rows.map((row: { content: string }) => row.content));

  it('lets another channel and the health check go on while it loops, and ends at its own time limit', async () => {
    const looping = await deployed({ transformer: ENDLESS, destination: 'return 1;', timeoutSeconds: 15 });
    const other = await deployed({ destination: COUNTS });
    let loops = 2;
    const looped = Promise.all([send(looping), send(looping)].map(async (sent) => { await sent; loops -= 1; }));

    for (let i = 0; i < MESSAGES; i += 1) await send(other);
    const health = await fetch(`${base}/health/live`);

    expect(loops).toBe(2);
    expect(health.status).toBe(200);
    expect(await stored(other, 1)).toEqual(Array.from({ length: MESSAGES }, () => expect.objectContaining({ status: 'SENT' })));
    await looped;
    expect((await stored(looping, 0)).map((m) => m.status)).toEqual(['ERROR', 'ERROR']);
  });

  it('costs only its own message when it uses up its memory, and the other channel sends each message once', async () => {
    const greedy = await deployed({ transformer: USES_UP_ITS_MEMORY, destination: 'return 1;' });
    const other = await deployed({ destination: COUNTS });

    const [, sent] = await Promise.all([send(greedy), Promise.all(Array.from({ length: MESSAGES }, () => send(other)))]);

    expect(await stored(greedy, 0)).toEqual([expect.objectContaining({ status: 'ERROR', error: expect.stringContaining('used more than 200 MB of memory') as string })]);
    expect(new Set(sent).size).toBe(MESSAGES);
    expect((await stored(other, 1)).map((m) => m.status)).toEqual(Array.from({ length: MESSAGES }, () => 'SENT'));
    expect(await timesRun(other)).toEqual(Array.from({ length: MESSAGES }, (_, i) => String(i + 1)));
  });

  it('is not sent again from the queue once its process was ended, and the messages behind it are', async () => {
    const channelId = await deployed({ destination: `if (msg === 'a patient' && !$gc('greedy')) { $gc('greedy', true); ${USES_UP_ITS_MEMORY} } return 'sent';`, queueMode: 'ALWAYS' });
    await send(channelId);
    await vi.waitFor(async () => { expect((await stored(channelId, 1)).map((m) => m.status)).toEqual(['ERROR']); }, WAIT);
    await lookedTwice();

    expect(await stored(channelId, 1)).toEqual([{ status: 'ERROR', attempts: 1, error: expect.stringContaining('used more than 200 MB of memory') as string }]);
  });

  it('ends when its channel is halted', async () => {
    const channelId = await deployed({ transformer: ENDLESS, destination: 'return 1;', timeoutSeconds: 300 });
    const looped = engineMod.getEngine().getRuntime(channelId)!.processMessage('a patient');
    await vi.waitFor(async () => { expect(await stored(channelId, 0)).toHaveLength(1); }, WAIT);

    unwrap(await deployment.halt(channelId, actor));

    await looped;
    expect(engineMod.getEngine().getRuntime(channelId)!.runtime.getState()).toBe('STOPPED');
  }, INTEGRATION_LIMIT_MS);
});
