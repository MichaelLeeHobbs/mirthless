// What a TCP/MLLP partner refuses ends in error and holds up nothing (#977, CONN-DST-08, D-706).

import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CONTENT_TYPE, createChannelSchema, type MessageStatus } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, lookedTwice, unwrap, WAIT, type ServerModules, type TestActor } from './_setup.js';

describeIntegration('CONN-DST-08: a refusal by a TCP/MLLP partner (real Postgres, real MLLP)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let engineMod: typeof import('../../src/engine.js');
  let alerts: typeof import('../../src/services/alert.service.js').AlertService;
  let partner: Server;
  let channelId: string | null = null;
  const sockets = new Set<Socket>();
  /** The control ids the partner got, in order. */
  let received: string[] = [];
  /** MSA of the answer to a control id, or null for none. */
  let answer: (id: string) => string | null = (id) => `AA|${id}`;

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    ({ AlertService: alerts } = await import('../../src/services/alert.service.js'));
    engineMod = await import('../../src/engine.js');
    partner = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => undefined);
      let text = '';
      socket.on('data', (chunk: Buffer) => {
        const frames = (text + chunk.toString()).split('\x1c\r');
        text = frames.pop()!;
        for (const frame of frames) {
          const id = frame.split('|')[9]!;
          received.push(id);
          const msa = answer(id);
          if (msa !== null) socket.write(`\x0bMSH|^~\\&|R|F|S|F|20260101||ACK|X|P|2.5.1\rMSA|${msa}\x1c\r`);
        }
      });
    });
    await new Promise<void>((resolve) => { partner.listen(0, '127.0.0.1', resolve); });
  });

  afterEach(async () => {
    if (channelId !== null) {
      await deployment.stop(channelId, actor);
      await deployment.undeploy(channelId, actor);
      await deleteTestChannel(mods, channelId);
      channelId = null;
    }
    received = [];
  });

  afterAll(async () => {
    if (engineMod) await engineMod.getEngine().dispose();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => { partner.close(() => { resolve(); }); });
    await mods?.pool.end();
  });

  async function create(queueMode: string, properties: Readonly<Record<string, unknown>> = {}): Promise<string> {
    const { port } = partner.address() as AddressInfo;
    ({ id: channelId } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-977-${randomUUID()}`, enabled: true, inboundDataType: 'HL7V2', outboundDataType: 'HL7V2',
      properties: { initialState: 'STARTED' }, sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {},
      destinations: [{ name: 'Partner', connectorType: 'TCP_MLLP', queueMode, retryIntervalMs: 50, properties: { host: '127.0.0.1', port, ...properties } }],
    }), actor)));
    return channelId!;
  }

  async function deployed(queueMode: string, properties?: Readonly<Record<string, unknown>>): Promise<void> {
    unwrap(await deployment.deploy(await create(queueMode, properties), actor));
  }

  const hl7 = (id: string): string => `MSH|^~\\&|S|F|R|F|20260101||ADT^A01|${id}|P|2.5.1`;

  async function dispatch(id: string): Promise<number> {
    return unwrap(await engineMod.getEngine().sendMessage(channelId!, hl7(id))).messageId;
  }

  async function statusOf(messageId: number): Promise<MessageStatus | undefined> {
    const rows = unwrap(await mods.MessageService.getConnectorMessages(channelId!, messageId));
    return rows.find((r) => r.metaDataId === 1)?.status as MessageStatus | undefined;
  }

  const REFUSALS: ReadonlyArray<readonly [string, string, string]> = [
    ['AE', 'AE|BAD', 'MSA-1=AE'], ['AR', 'AR|BAD', 'MSA-1=AR'], ['CE', 'CE|BAD', 'MSA-1=CE'], ['CR', 'CR|BAD', 'MSA-1=CR'],
    ['AA for another control ID', 'AA|OTHER', 'different message'],
  ];
  const CASES = ['NEVER', 'ON_FAILURE', 'ALWAYS'].flatMap((mode) => REFUSALS.map((refusal) => [mode, ...refusal] as const));

  it.each(CASES)('with queue mode %s, %s ends in ERROR after one send, and the next message goes out', async (mode, _what, msa, reason) => {
    answer = (id) => (id === 'BAD' ? msa : `AA|${id}`);
    await deployed(mode);

    const refused = await dispatch('BAD');
    const next = await dispatch('NEXT');

    await vi.waitFor(async () => { expect(await statusOf(next)).toBe('SENT'); }, WAIT);
    expect(await statusOf(refused)).toBe('ERROR');
    expect(received).toEqual(['BAD', 'NEXT']);
    expect(unwrap(await mods.MessageService.loadContent(channelId!, refused, 1, CONTENT_TYPE.RESPONSE))).toContain(`MSA|${msa}`);
    const errors = await Promise.all([CONTENT_TYPE.ERROR, CONTENT_TYPE.PROCESSING_ERROR].map(async (type) => unwrap(await mods.MessageService.loadContent(channelId!, refused, 1, type))));
    expect(errors.join(' ')).toContain(reason);
  });

  it.each(['ON_FAILURE', 'ALWAYS'])('with queue mode %s and Retry Refusals on, it is sent again until the partner takes it, and the next one waits', async (mode) => {
    answer = (id) => (id === 'BAD' && received.filter((r) => r === 'BAD').length < 3 ? 'AR|BAD' : `AA|${id}`);
    await deployed(mode, { retryRefusals: true });

    const refused = await dispatch('BAD');
    const next = await dispatch('NEXT');

    await vi.waitFor(async () => { expect([await statusOf(refused), await statusOf(next)]).toEqual(['SENT', 'SENT']); }, WAIT);
    expect(received).toEqual(['BAD', 'BAD', 'BAD', 'NEXT']);
  });

  it.each([['missing', null], ['unreadable', 'XX|BAD']] as const)('an answer that is %s is sent again, as before', async (_what, msa) => {
    answer = (id) => (received.length < 2 ? msa : `AA|${id}`);
    await deployed('ON_FAILURE', { responseTimeout: 300 });

    const messageId = await dispatch('BAD');

    await vi.waitFor(async () => { expect(await statusOf(messageId)).toBe('SENT'); }, WAIT);
    expect(received).toEqual(['BAD', 'BAD']);
  });

  it.each([
    ['NEVER', 'Destination error in message'],
    ['ON_FAILURE', 'Destination error in message'],
    ['ALWAYS', 'gave up on message'],
  ])('with queue mode %s, a refusal raises the alert of its channel', async (mode, text) => {
    answer = () => 'AE|BAD';
    const target = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-977-${randomUUID()}`, enabled: true, inboundDataType: 'RAW', outboundDataType: 'RAW',
      properties: { initialState: 'STARTED' }, sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {}, destinations: [],
    }), actor)).id;
    let alertId: string | undefined;
    try {
      unwrap(await deployment.deploy(target, actor));
      const watched = await create(mode);
      alertId = unwrap(await alerts.create({
        name: `itest-977-${randomUUID()}`, description: '', enabled: true, channelIds: [watched], subjectTemplate: null, bodyTemplate: '${errorType}: ${errorMessage}',
        reAlertIntervalMs: null, maxAlerts: null, trigger: { type: 'CHANNEL_ERROR', errorTypes: ['DESTINATION_CONNECTOR'], regex: null },
        actions: [{ type: 'CHANNEL', channelId: target, recipients: [] }],
      })).id;
      unwrap(await deployment.deploy(watched, actor));

      const messageId = await dispatch('BAD');

      const raised = async (): Promise<string[]> => (await mods.pool.query<{ content: string }>(
        'SELECT content FROM message_content WHERE channel_id = $1 AND meta_data_id = 0 AND content_type = $2', [target, CONTENT_TYPE.RAW])).rows.map((r) => r.content);
      await expect.poll(raised).toEqual([expect.stringContaining(`${text} ${String(messageId)}`)]);
      expect(await statusOf(messageId)).toBe('ERROR');
    } finally {
      if (alertId !== undefined) unwrap(await alerts.delete(alertId));
      await deployment.stop(target, actor);
      await deployment.undeploy(target, actor);
      await deleteTestChannel(mods, target);
    }
  });

  it('is not sent again after a restart', async () => {
    answer = (id) => (id === 'BAD' ? 'AE|BAD' : `AA|${id}`);
    await deployed('ON_FAILURE');
    const refused = await dispatch('BAD');

    unwrap(await deployment.redeploy(channelId!, actor));
    const next = await dispatch('NEXT');
    await lookedTwice();

    expect([await statusOf(refused), await statusOf(next)]).toEqual(['ERROR', 'SENT']);
    expect(received).toEqual(['BAD', 'NEXT']);
  });

  it.each(['NEVER', 'ON_FAILURE', 'ALWAYS'])('with queue mode %s, a message that a server stop interrupted is refused once after the restart', async (mode) => {
    answer = () => 'AE|BAD';
    const id = await create(mode);
    const { MessageService } = mods;
    const { messageId } = unwrap(await MessageService.createMessage(id, 'itest'));
    unwrap(await MessageService.createConnectorMessage(id, messageId, 0, 'Source', 'TRANSFORMED'));
    unwrap(await MessageService.createConnectorMessage(id, messageId, 1, 'Partner', 'RECEIVED'));
    unwrap(await MessageService.storeContent(id, messageId, 1, CONTENT_TYPE.SENT, hl7('BAD'), 'HL7V2'));

    unwrap(await deployment.deploy(id, actor));

    await vi.waitFor(async () => { expect(await statusOf(messageId)).toBe('ERROR'); }, WAIT);
    await lookedTwice();
    expect(received).toEqual(['BAD']);
  });
});
