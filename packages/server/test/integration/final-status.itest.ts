// A message is never marked processed before its source has its final status (#947). Each test holds the
// source's row, so the write of that status waits, and then ends the connection that waits for it, as the
// end of the server would.

import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createChannelSchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, heldTransactions, loadServerModules, unwrap, WAIT, waitForBlocked, type ServerModules, type TestActor } from './_setup.js';
import { WAITS_FOR_THE_LOCK } from './support/killed-server.js';

describeIntegration('The final status of a message and its processed mark (real Postgres)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let engineMod: typeof import('../../src/engine.js');
  let shutdown: typeof import('../../src/lib/shutdown.js');
  const created: string[] = [];
  const silent = { error: (): void => {} };
  const held = heldTransactions(() => mods.pool);

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    engineMod = await import('../../src/engine.js');
    shutdown = await import('../../src/lib/shutdown.js');
  });

  afterEach(async () => {
    await held.endAll();
    await shutdown.undeployAll(engineMod.getEngine(), silent);
    for (const id of created.splice(0)) await deleteTestChannel(mods, id);
  });

  afterAll(async () => {
    if (engineMod) await engineMod.getEngine().dispose();
    await mods?.pool.end();
  });

  const transformer = (script: string): Record<string, unknown> =>
    ({ transformers: [{ inboundDataType: 'RAW', outboundDataType: 'RAW', steps: [{ type: 'JAVASCRIPT', script }] }] });
  const filter = (script: string): Record<string, unknown> =>
    ({ filters: [{ rules: [{ name: 'Rule', type: 'JAVASCRIPT', operator: 'AND', script }] }] });
  const destination = (script: string): Record<string, unknown> =>
    ({ destinations: [{ name: 'Partner', connectorType: 'JAVASCRIPT', queueMode: 'NEVER', properties: { script } }] });

  async function deployed(over: Record<string, unknown>): Promise<string> {
    const { id } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-947-${randomUUID()}`, enabled: true, responseMode: 'AUTO_AFTER_DESTINATIONS', inboundDataType: 'RAW', outboundDataType: 'RAW',
      properties: { initialState: 'STARTED' }, sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {},
      ...destination("return 'taken';"), ...over,
    }), actor));
    created.push(id);
    unwrap(await deployment.deploy(id, actor));
    return id;
  }

  async function stored(channelId: string): Promise<{ readonly processed: boolean; readonly status: string }> {
    const { rows } = await mods.pool.query<{ processed: boolean; status: string }>(`
      SELECT m.processed, c.status FROM messages m
        JOIN connector_messages c ON c.channel_id = m.channel_id AND c.message_id = m.id AND c.meta_data_id = 0
       WHERE m.channel_id = $1`, [channelId]);
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  async function counted(channelId: string): Promise<unknown> {
    const { rows } = await mods.pool.query(
      `SELECT sent::int AS "SENT", filtered::int AS "FILTERED", errored::int AS "ERROR", (sent_lifetime + filtered_lifetime + errored_lifetime)::int AS lifetime
         FROM message_statistics WHERE channel_id = $1 AND meta_data_id = 0`, [channelId]);
    return rows[0];
  }

  /** What waits for a lock of `holder`. */
  async function blockedBy(holder: Awaited<ReturnType<typeof held.hold>>): Promise<number> {
    const { rows: [own] } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const waiting = async (): Promise<number[]> => (await mods.pool.query<{ pid: number }>(
      'SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))', [own!.pid],
    )).rows.map((row) => row.pid);
    await expect.poll(waiting, WAIT).toHaveLength(1);
    return (await waiting())[0]!;
  }

  /** Sends a message whose script waits for the resources table, and ends the connection that gives it its final status. */
  async function losesItsFinalStatus(id: string): Promise<void> {
    const scripts = await held.hold('LOCK TABLE resources IN ACCESS EXCLUSIVE MODE');
    const sent = engineMod.getEngine().sendMessage(id, 'an order');
    await waitForBlocked(mods.pool, 'select %"resources"');
    const row = await held.hold('SELECT 1 FROM connector_messages WHERE channel_id = $1 AND meta_data_id = 0 FOR NO KEY UPDATE', [id]);
    await held.end(scripts, 'ROLLBACK');
    await mods.pool.query('SELECT pg_terminate_backend($1)', [await blockedBy(row)]);
    await sent;
    await held.end(row, 'ROLLBACK');
  }

  async function restarted(id: string): Promise<void> {
    await shutdown.undeployAll(engineMod.getEngine(), silent);
    unwrap(await deployment.autoDeployChannels());
    await expect.poll(async () => (await stored(id)).processed, WAIT).toBe(true);
  }

  const refuses = `${WAITS_FOR_THE_LOCK} throw new Error('refused');`;

  it.each([
    ['its source transformer fails', transformer(refuses), 'RECEIVED', 'ERROR'],
    ['its source filter refuses it', { ...filter('return false;'), scripts: { preprocessor: WAITS_FOR_THE_LOCK } }, 'RECEIVED', 'FILTERED'],
    ['its destination fails', destination(refuses), 'TRANSFORMED', 'ERROR'],
    ['its postprocessor fails', { scripts: { postprocessor: refuses } }, 'TRANSFORMED', 'ERROR'],
    ['all goes well', { scripts: { postprocessor: WAITS_FOR_THE_LOCK } }, 'TRANSFORMED', 'SENT'],
  ])('a message whose final status is lost is not processed, and the next start gives it the status, when %s', async (_when, over, before, final) => {
    const id = await deployed(over);

    await losesItsFinalStatus(id);
    expect(await stored(id)).toEqual({ processed: false, status: before });
    await restarted(id);

    expect(await stored(id)).toEqual({ processed: true, status: final });
    expect(await counted(id)).toEqual({ SENT: 0, FILTERED: 0, ERROR: 0, [final]: 1, lifetime: 1 });
  });

  it('a message that had failed is not run again, though its script would pass now', async () => {
    const name = `itest-947-${randomUUID()}`;
    const id = await deployed(transformer(`await getResource('${name}');`));
    await losesItsFinalStatus(id);
    expect(await stored(id)).toEqual({ processed: false, status: 'RECEIVED' });
    const { ResourceService } = await import('../../src/services/resource.service.js');
    const resource = unwrap(await ResourceService.create({ name, description: '', mimeType: 'text/plain', content: 'x' }, actor));

    try {
      await restarted(id);

      expect(await stored(id)).toEqual({ processed: true, status: 'ERROR' });
      expect(await counted(id)).toEqual({ SENT: 0, FILTERED: 0, ERROR: 1, lifetime: 1 });
      expect((await mods.pool.query('SELECT 1 FROM connector_messages WHERE channel_id = $1 AND meta_data_id > 0', [id])).rows).toEqual([]);
      // The same script, for a message of now: it passes.
      unwrap(await engineMod.getEngine().sendMessage(id, 'another order'));
      expect(await counted(id)).toEqual({ SENT: 1, FILTERED: 0, ERROR: 1, lifetime: 2 });
    } finally {
      unwrap(await ResourceService.delete(resource.id));
    }
  });

  it.each(['SENT', 'FILTERED', 'ERROR'] as const)('the status %s, its count and the mark are written together, with a send date only when it was sent', async (status) => {
    const id = await deployed({});
    const { messageId } = unwrap(await mods.MessageService.initializeMessage(id, 'itest', 'Source', []));

    unwrap(await mods.MessageService.finalizeMessage(id, messageId, 'itest', status));

    expect(await stored(id)).toEqual({ processed: true, status });
    expect(await counted(id)).toEqual({ SENT: 0, FILTERED: 0, ERROR: 0, [status]: 1, lifetime: 1 });
    const { rows } = await mods.pool.query('SELECT send_date IS NOT NULL AS dated FROM connector_messages WHERE channel_id = $1', [id]);
    expect(rows).toEqual([{ dated: status === 'SENT' }]);
  });
});
