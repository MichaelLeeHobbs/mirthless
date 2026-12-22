// A start puts back what a server stop left claimed. One that is slow must not put back what the queues
// of a later start have claimed since: such a message reads QUEUED while it is being sent (#468).

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CONTENT_TYPE, createChannelSchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, heldTransactions, loadServerModules, lookedTwice, unwrap, WAIT, waitForBlocked, type ServerModules, type TestActor } from './_setup.js';
import { databaseDestination } from './_database-destination.js';

describeIntegration('A start during the claim reset of an earlier start (real Postgres, real database destinations)', () => {
  const TABLE = 'itest_claim_reset';
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let engineMod: typeof import('../../src/engine.js');
  let channelId: string;
  const { hold, end, endAll } = heldTransactions(() => mods.pool);

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    engineMod = await import('../../src/engine.js');
  });

  beforeEach(async () => {
    await mods.pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
    await mods.pool.query(`CREATE TABLE ${TABLE} (partner text, message_id bigint)`);
    const partner = (name: string): Record<string, unknown> => databaseDestination(name, 'ALWAYS', `INSERT INTO ${TABLE} VALUES ('${name}', \${messageId}::bigint)`);
    channelId = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-468-${randomUUID()}`, enabled: true, properties: { initialState: 'STOPPED' }, inboundDataType: 'RAW', outboundDataType: 'RAW',
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];', pollingIntervalMs: 600_000 },
      destinations: [partner('Lab A'), partner('Clinic B')],
    }), actor)).id;
  });

  afterEach(async () => {
    await endAll();
    await deployment.stop(channelId, actor);
    await deployment.undeploy(channelId, actor);
    await deleteTestChannel(mods, channelId);
    await mods.pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
  });

  afterAll(async () => {
    if (engineMod) await engineMod.getEngine().dispose();
    await mods?.pool.end();
  });

  async function messageFor(metaDataId: number, name: string, status: 'QUEUED' | 'PENDING'): Promise<number> {
    const { MessageService } = mods;
    const { messageId } = unwrap(await MessageService.createMessage(channelId, 'itest'));
    unwrap(await MessageService.createConnectorMessage(channelId, messageId, 0, 'Source', 'SENT'));
    unwrap(await MessageService.createConnectorMessage(channelId, messageId, metaDataId, name, status));
    unwrap(await MessageService.storeContent(channelId, messageId, metaDataId, CONTENT_TYPE.SENT, 'PHI', 'RAW'));
    unwrap(await MessageService.markProcessed(channelId, messageId));
    return Number(messageId);
  }

  const status = async (messageId: number, metaDataId: number): Promise<string | undefined> =>
    unwrap(await mods.MessageService.getConnectorMessages(channelId, messageId)).find((c) => c.metaDataId === metaDataId)?.status;
  const received = async (): Promise<unknown[]> =>
    (await mods.pool.query(`SELECT partner, message_id::int AS "messageId" FROM ${TABLE} ORDER BY message_id`)).rows;

  it('claims nothing until that has ended, and then sends each message once', async () => {
    const claimed = await messageFor(1, 'Lab A', 'PENDING');
    const waiting = await messageFor(2, 'Clinic B', 'QUEUED');
    unwrap(await deployment.deploy(channelId, actor));
    const claimedRow = await hold('SELECT 1 FROM connector_messages WHERE channel_id = $1 AND message_id = $2 AND meta_data_id = 1 FOR UPDATE', [channelId, claimed]);
    const partners = await hold(`LOCK TABLE ${TABLE} IN ACCESS EXCLUSIVE MODE`);

    const first = deployment.start(channelId, actor);
    await waitForBlocked(mods.pool, 'update "connector_messages"');
    unwrap(await deployment.stop(channelId, actor));
    expect((await first).error?.message).toBe('Cannot start channel: it was stopped before it had started');
    const second = deployment.start(channelId, actor);
    await lookedTwice();
    expect(await status(waiting, 2)).toBe('QUEUED');

    await end(claimedRow, 'ROLLBACK');
    unwrap(await second);
    await vi.waitFor(async () => { expect([await status(claimed, 1), await status(waiting, 2)]).toEqual(['PENDING', 'PENDING']); }, WAIT);
    await end(partners, 'ROLLBACK');

    await vi.waitFor(async () => { expect([await status(claimed, 1), await status(waiting, 2)]).toEqual(['SENT', 'SENT']); }, WAIT);
    expect(await received()).toEqual([{ partner: 'Lab A', messageId: claimed }, { partner: 'Clinic B', messageId: waiting }]);
  });
});
