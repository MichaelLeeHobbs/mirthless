// What the alerts on queues read, and an alert on a queue and on an error rate from what happens to the message that tells of it (#338).

import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CONTENT_TYPE, createChannelSchema, type AlertTriggerInput, type CreateAlertInput } from '@galvanigraph/core-models';
import type { ChannelDetail } from '../../src/services/channel.service.js';
import { databaseDestination } from './_database-destination.js';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, unwrap, type ServerModules, type TestActor } from './_setup.js';

const MINUTE_MS = 60_000;

describeIntegration('Alerts on queues and error rates (real Postgres)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let alerts: typeof import('../../src/services/alert.service.js').AlertService;
  let engine: ReturnType<typeof import('../../src/engine.js').getEngine>;
  const channels: string[] = [];
  const alertIds: string[] = [];

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    ({ AlertService: alerts } = await import('../../src/services/alert.service.js'));
    engine = (await import('../../src/engine.js')).getEngine();
  });

  afterEach(async () => {
    for (const id of alertIds.splice(0)) unwrap(await alerts.delete(id));
    for (const id of channels.splice(0)) {
      if (engine.getRuntime(id)) {
        await deployment.stop(id, actor);
        await deployment.undeploy(id, actor);
      }
      await deleteTestChannel(mods, id);
    }
  });

  afterAll(async () => {
    await engine?.dispose();
    await mods?.pool.end();
  });

  async function channel(sourceConnectorType: 'JAVASCRIPT' | 'CHANNEL', destinations: readonly Record<string, unknown>[] = []): Promise<ChannelDetail> {
    const made = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-338-${randomUUID()}`, enabled: true, inboundDataType: 'RAW', outboundDataType: 'RAW', sourceConnectorType,
      sourceConnectorProperties: sourceConnectorType === 'CHANNEL' ? {} : { script: 'return [];', pollingIntervalMs: 600_000 }, destinations,
    }), actor));
    channels.push(made.id);
    return made;
  }

  /** Nothing sends it: these destinations have no queue of their own. */
  const lab = (name: string): Record<string, unknown> => databaseDestination(name, 'NEVER', 'SELECT 1');

  async function queued(channelId: string, metaDataId: number, minutesOld: number, status: 'QUEUED' | 'PENDING' | 'SENT' = 'QUEUED'): Promise<void> {
    const { messageId } = unwrap(await mods.MessageService.createMessage(channelId, 'itest'));
    unwrap(await mods.MessageService.createConnectorMessage(channelId, messageId, metaDataId, 'Lab', status));
    unwrap(await mods.MessageService.markProcessed(channelId, messageId));
    await mods.pool.query(`UPDATE connector_messages SET received_at = now() - make_interval(mins => $3) WHERE channel_id = $1 AND message_id = $2`, [channelId, messageId, minutesOld]);
  }

  it('reads what waits on each queue, with one that is being sent, and how long the oldest has waited', async () => {
    const a = await channel('JAVASCRIPT', [lab('Lab'), lab('Archive')]);
    const b = await channel('JAVASCRIPT', [lab('Lab')]);
    await queued(a.id, 1, 30);
    await queued(a.id, 1, 5, 'PENDING');
    await queued(a.id, 1, 90, 'SENT');
    await queued(b.id, 1, 10);

    const read = unwrap(await mods.QueueManagerService.readQueues([
      { channelId: a.id, metaDataId: 0 }, { channelId: a.id, metaDataId: 1 }, { channelId: a.id, metaDataId: 2 }, { channelId: b.id, metaDataId: 1 },
    ]));

    const of = (channelId: string, metaDataId: number): unknown => read.find((q) => q.channelId === channelId && q.metaDataId === metaDataId);
    expect(read).toHaveLength(4);
    expect(of(a.id, 0)).toMatchObject({ waiting: 0, oldestAgeMs: null });
    expect(of(a.id, 1)).toMatchObject({ waiting: 2, oldestAgeMs: expect.closeTo(30 * MINUTE_MS, -5) });
    expect(of(a.id, 2)).toMatchObject({ waiting: 0, oldestAgeMs: null });
    expect(of(b.id, 1)).toMatchObject({ waiting: 1, oldestAgeMs: expect.closeTo(10 * MINUTE_MS, -5) });
  });

  it('reads what a channel that answers on receipt has not run yet', async () => {
    const a = await channel('JAVASCRIPT', [lab('Lab')]);
    unwrap(await mods.MessageService.receiveMessages(a.id, 'itest', [{ contentRows: [] }, { contentRows: [] }], false));

    expect(unwrap(await mods.QueueManagerService.readQueues([{ channelId: a.id, metaDataId: 0 }]))).toMatchObject([{ waiting: 2 }]);
  });

  const alertOn = (channelIds: string[], trigger: AlertTriggerInput, actions: CreateAlertInput['actions'] = []): CreateAlertInput => ({
    name: `itest-338-${randomUUID()}`, description: '', enabled: true, channelIds, actions, trigger,
    subjectTemplate: null, bodyTemplate: '${errorType}: ${errorMessage}', reAlertIntervalMs: null, maxAlerts: null,
  });

  async function watch(watched: string, target: string, trigger: AlertTriggerInput): Promise<void> {
    alertIds.push(unwrap(await alerts.create(alertOn([watched], trigger, [{ type: 'CHANNEL', channelId: target, recipients: [] }]))).id);
  }

  const deep = (destination: number | null, moreThan = 1): AlertTriggerInput => ({ type: 'QUEUE_DEPTH', depth: { moreThan, forMinutes: 5 }, oldestMinutes: null, destination });

  it('takes an alert on the queue of one destination only for the one channel that has it', async () => {
    const a = await channel('JAVASCRIPT', [lab('Lab')]);
    const b = await channel('JAVASCRIPT', [lab('Lab'), lab('Archive')]);
    const refused = async (channelIds: string[], destination: number): Promise<unknown> => {
      const made = await alerts.create(alertOn(channelIds, deep(destination)));
      if (made.ok) alertIds.push(made.value.id);
      return made.error;
    };
    for (const [channelIds, destination] of [[[], 1], [[a.id, b.id], 1], [[a.id], 2]] as const) {
      expect(await refused([...channelIds], destination)).toMatchObject({ code: 'INVALID_INPUT' });
    }

    const saved = unwrap(await alerts.create(alertOn([b.id], deep(2))));
    alertIds.push(saved.id);
    expect((await alerts.update(saved.id, { channelIds: [a.id], revision: saved.revision })).error).toMatchObject({ code: 'INVALID_INPUT' });
    expect((await alerts.update(saved.id, { trigger: deep(3), revision: saved.revision })).error).toMatchObject({ code: 'INVALID_INPUT' });
    expect(unwrap(await alerts.getById(saved.id))).toEqual(saved);
    expect((await alerts.update(saved.id, { channelIds: [a.id], trigger: deep(1), revision: saved.revision })).ok).toBe(true);
  });

  async function received(channelId: string): Promise<string[]> {
    const { rows } = await mods.pool.query<{ content: string }>(
      'SELECT content FROM message_content WHERE channel_id = $1 AND meta_data_id = 0 AND content_type = $2 ORDER BY message_id', [channelId, CONTENT_TYPE.RAW]);
    return rows.map((r) => r.content);
  }

  async function run(...deployed: readonly ChannelDetail[]): Promise<void> {
    for (const { id } of deployed) {
      unwrap(await deployment.deploy(id, actor));
      if (engine.getRuntime(id)!.runtime.getState() !== 'STARTED') unwrap(await deployment.start(id, actor));
    }
  }

  it('counts a message that fails as it runs, and one that a queue gives up on later, for an alert on the error rate', async () => {
    const NOWHERE = 'INSERT INTO itest_338_no_such_table VALUES (1)';
    const failing = await channel('JAVASCRIPT', [databaseDestination('Lab', 'NEVER', NOWHERE)]);
    const givingUp = await channel('JAVASCRIPT', [{ ...databaseDestination('Lab', 'ALWAYS', NOWHERE), retryCount: 1 }]);
    const target = await channel('CHANNEL');
    for (const { id } of [failing, givingUp]) await watch(id, target.id, { type: 'ERROR_RATE', windowMinutes: 10, moreThan: 1, percent: null });
    await run(target, failing, givingUp);
    const send = async (to: ChannelDetail): Promise<void> => { unwrap(await engine.getRuntime(to.id)!.processMessage('PHI')); };

    await send(failing);
    await send(givingUp);
    engine.checkErrorRates();
    expect(await received(target.id)).toEqual([]);

    await send(failing);
    engine.checkErrorRates();
    await expect.poll(() => received(target.id)).toEqual(['ERROR_RATE: 2 of 2 messages failed in the last 10 minutes']);

    await send(givingUp);
    await expect.poll(async () => { engine.checkErrorRates(); return received(target.id); })
      .toEqual(['ERROR_RATE: 2 of 2 messages failed in the last 10 minutes', 'ERROR_RATE: 2 of 2 messages failed in the last 10 minutes']);
  });

  it('tells once of a queue that stays too deep, and of the next time after it was empty', async () => {
    const watched = await channel('JAVASCRIPT', [lab('Lab'), lab('Archive')]);
    const target = await channel('CHANNEL');
    await watch(watched.id, target.id, deep(1));
    await run(target, watched);
    await queued(watched.id, 1, 20);
    await queued(watched.id, 1, 5);
    await queued(watched.id, 2, 60);
    const start = Date.now();
    const after = (minutes: number): Promise<void> => engine.checkQueueDepths(start + minutes * MINUTE_MS);
    const text = 'QUEUE_DEPTH: 2 messages are queued: 2 for Lab. The oldest was received 20 minutes ago';

    await after(0);
    await after(4);
    expect(await received(target.id)).toEqual([]);
    await after(5);
    await after(30);
    await expect.poll(() => received(target.id)).toEqual([text]);

    await mods.pool.query(`UPDATE connector_messages SET status = 'SENT' WHERE channel_id = $1`, [watched.id]);
    await after(31);
    await mods.pool.query(`UPDATE connector_messages SET status = 'QUEUED' WHERE channel_id = $1 AND meta_data_id = 1`, [watched.id]);
    await after(32);
    await after(37);
    await expect.poll(() => received(target.id)).toEqual([text, text]);
  });

  it('tells once of a destination that is down, and again of the next time after its queue was empty', async () => {
    const table = `itest_338_${randomUUID().replaceAll('-', '')}`;
    const watched = await channel('JAVASCRIPT', [{ ...databaseDestination('Lab', 'ALWAYS', `INSERT INTO ${table} VALUES (1)`), retryCount: 0, retryIntervalMs: 200 }]);
    const target = await channel('CHANNEL');
    await watch(watched.id, target.id, deep(null));
    await run(target, watched);
    const start = Date.now();
    const after = (minutes: number): Promise<void> => engine.checkQueueDepths(start + minutes * MINUTE_MS);
    const sendTwo = async (): Promise<void> => { for (let i = 0; i < 2; i += 1) unwrap(await engine.getRuntime(watched.id)!.processMessage('PHI')); };
    const text = expect.stringMatching(/^QUEUE_DEPTH: 2 messages are queued: 2 for Lab\./);

    await sendTwo();
    await after(0);
    await after(5);
    await after(30);
    await expect.poll(() => received(target.id)).toEqual([text]);

    await mods.pool.query(`CREATE TABLE ${table} (n int)`);
    try {
      await expect.poll(async () => unwrap(await mods.QueueManagerService.readQueues([{ channelId: watched.id, metaDataId: 1 }]))[0]?.waiting).toBe(0);
      await after(31);
    } finally {
      await mods.pool.query(`DROP TABLE ${table}`);
    }
    await sendTwo();
    await after(60);
    await after(65);
    await expect.poll(() => received(target.id)).toEqual([text, text]);
  });
});
