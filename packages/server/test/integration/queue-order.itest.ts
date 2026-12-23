// While a destination that queues on failure has a message waiting, later ones wait behind it (D-469, #568).
// Only Postgres shows that the check and the queue consumer cannot miss each other.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createChannelSchema, type MessageStatus } from '@galvanigraph/core-models';
import {
  adminActor, closeServer, deleteTestChannel, describeIntegration, heldTransactions, listen, loadServerModules, madeUpChannelIds, unwrap, WAIT,
  type ServerModules, type TestActor,
} from './_setup.js';

describeIntegration('PIPE-QUE-04: the order of a destination that queues on failure (real Postgres)', () => {
  let mods: ServerModules;
  const channelIds = madeUpChannelIds(() => mods);
  const held = heldTransactions(() => mods.pool);

  beforeAll(async () => {
    mods = await loadServerModules();
  });

  afterEach(async () => {
    await held.endAll();
    await channelIds.removeAll();
  });

  afterAll(async () => {
    await mods?.pool.end();
  });

  async function message(channelId: string, status: MessageStatus, metaDataId = 1): Promise<number> {
    const { MessageService } = mods;
    const { messageId } = unwrap(await MessageService.createMessage(channelId, 'itest'));
    unwrap(await MessageService.createConnectorMessage(channelId, messageId, metaDataId, 'Partner', status));
    return messageId;
  }

  async function statusOf(channelId: string, messageId: number): Promise<string | undefined> {
    const { rows } = await mods.pool.query<{ status: string }>('SELECT status FROM connector_messages WHERE channel_id = $1 AND message_id = $2', [channelId, messageId]);
    return rows[0]?.status;
  }

  describe('a new message', () => {
    it.each(['QUEUED', 'PENDING'] as const)('waits behind an earlier one that is %s', async (status) => {
      const channelId = channelIds.next();
      await message(channelId, status);
      const later = await message(channelId, 'RECEIVED');

      expect(unwrap(await mods.MessageService.enqueueBehind(channelId, later, 1))).toBe(true);
      expect(await statusOf(channelId, later)).toBe('QUEUED');
    });

    it.each(['SENT', 'ERROR', 'FILTERED', 'RECEIVED'] as const)('does not wait for an earlier one that is %s, and is left as it was', async (status) => {
      const channelId = channelIds.next();
      await message(channelId, status);
      const later = await message(channelId, 'RECEIVED');

      expect(unwrap(await mods.MessageService.enqueueBehind(channelId, later, 1))).toBe(false);
      expect(await statusOf(channelId, later)).toBe('RECEIVED');
    });

    it('does not wait for a later message, another destination or another channel', async () => {
      const [channelId, other] = [channelIds.next(), channelIds.next()];
      await message(channelId, 'QUEUED', 2);
      await message(other, 'QUEUED');
      const own = await message(channelId, 'RECEIVED');
      await message(channelId, 'QUEUED');

      expect(unwrap(await mods.MessageService.enqueueBehind(channelId, own, 1))).toBe(false);
    });

    it('does not wait for one that no queue sends, as its number was another destination\'s', async () => {
      const channelId = channelIds.next();
      const waiting = await message(channelId, 'QUEUED');
      await mods.pool.query('UPDATE connector_messages SET number_kept = false WHERE channel_id = $1 AND message_id = $2', [channelId, waiting]);
      const later = await message(channelId, 'RECEIVED');

      expect(unwrap(await mods.MessageService.enqueueBehind(channelId, later, 1))).toBe(false);
    });

    it('waits when the queue is just delivering the last one, and the queue then takes it', async () => {
      const channelId = channelIds.next();
      const last = await message(channelId, 'QUEUED');
      unwrap(await mods.MessageService.dequeue(channelId, 1, 10));
      const later = await message(channelId, 'RECEIVED');
      const delivery = await held.hold("UPDATE connector_messages SET status = 'SENT' WHERE channel_id = $1 AND message_id = $2", [channelId, last]);

      expect(unwrap(await mods.MessageService.enqueueBehind(channelId, later, 1))).toBe(true);
      await held.end(delivery, 'COMMIT');

      expect(unwrap(await mods.MessageService.dequeue(channelId, 1, 10)).map((m) => m.messageId)).toEqual([later]);
    });
  });

  describe('of a running channel', () => {
    let actor: TestActor;
    let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
    let engineMod: typeof import('../../src/engine.js');
    let partner: Server | undefined;
    let base = '';
    let respond: (body: string, res: ServerResponse) => void = () => {};
    const created: string[] = [];

    beforeAll(async () => {
      actor = await adminActor(mods.pool);
      ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
      engineMod = await import('../../src/engine.js');
      ({ server: partner, base } = await listen((req: IncomingMessage, res) => {
        let body = '';
        req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        req.on('end', () => { respond(body, res); });
      }));
    });

    afterEach(async () => {
      for (const id of created.splice(0)) {
        await deployment.stop(id, actor);
        await deployment.undeploy(id, actor);
        await deleteTestChannel(mods, id);
      }
    });

    afterAll(async () => {
      if (engineMod) await engineMod.getEngine().dispose();
      await closeServer(partner);
    });

    async function deploy(destination: Readonly<Record<string, unknown>> = {}): Promise<string> {
      const { id } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
        name: `itest-568-${randomUUID()}`, enabled: true, inboundDataType: 'RAW', outboundDataType: 'RAW',
        properties: { initialState: 'STARTED' }, sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {},
        destinations: [{ name: 'Partner', connectorType: 'HTTP', queueMode: 'ON_FAILURE', retryIntervalMs: 50, properties: { url: `${base}/` }, ...destination }],
      }), actor));
      created.push(id);
      unwrap(await deployment.deploy(id, actor));
      return id;
    }

    const send = async (id: string, body: string): Promise<void> => { unwrap(await engineMod.getEngine().sendMessage(id, body)); };

    it('is the order the messages came in, however the partner fails, and none is lost or sent twice', { timeout: 6 * WAIT.timeout }, async () => {
      const accepted: string[] = [];
      const refused = new Set<string>();
      respond = (body, res) => {
        if (Number(body) % 9 === 4 && !refused.has(body)) {
          refused.add(body);
          res.writeHead(503).end();
          return;
        }
        // A try from the queue takes long, so that new messages come in while it lasts.
        setTimeout(() => { accepted.push(body); res.writeHead(200).end(); }, refused.has(body) ? 150 : 5);
      };
      const id = await deploy();

      const sent = Array.from({ length: 60 }, (_, i) => String(i));
      for (const body of sent) {
        await send(id, body);
        await new Promise((resolve) => { setTimeout(resolve, 40); });
      }

      await vi.waitFor(() => { expect(accepted.length).toBeGreaterThanOrEqual(sent.length); }, { ...WAIT, timeout: 3 * WAIT.timeout });
      expect(accepted).toEqual(sent);
      expect(refused.size).toBeGreaterThan(1);
    });

    it('goes back to sending at once when the queue is empty', { timeout: 4 * WAIT.timeout }, async () => {
      let down = true;
      respond = (_body, res) => { res.writeHead(down ? 503 : 200).end(); };
      const id = await deploy();
      const statuses = async (): Promise<string[]> => (await mods.pool.query<{ status: string }>(
        'SELECT status FROM connector_messages WHERE channel_id = $1 AND meta_data_id = 1 ORDER BY message_id', [id],
      )).rows.map((r) => r.status);

      for (const body of ['1', '2', '3']) await send(id, body);
      expect((await statuses()).every((s) => s === 'QUEUED' || s === 'PENDING')).toBe(true);
      down = false;
      await vi.waitFor(async () => { expect(await statuses()).toEqual(['SENT', 'SENT', 'SENT']); }, WAIT);

      await send(id, '4');
      expect(await statuses()).toEqual(['SENT', 'SENT', 'SENT', 'SENT']);
    });

    it('is not kept by a destination that skips past a failed message', { timeout: 4 * WAIT.timeout }, async () => {
      const accepted: string[] = [];
      respond = (body, res) => {
        if (body !== '1') accepted.push(body);
        res.writeHead(body === '1' ? 503 : 200).end();
      };
      const id = await deploy({ rotateQueue: true, retryIntervalMs: 60_000 });

      for (const body of ['1', '2']) await send(id, body);

      expect(accepted).toEqual(['2']);
    });
  });
});
