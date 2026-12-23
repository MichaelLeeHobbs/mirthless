// A partner's answer with bytes that the destination could not read is kept, and everyone who gets it can tell (#722, D-514).

import * as net from 'node:net';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { MllpParser, wrapMllp } from '@galvanigraph/connectors';
import { CONTENT_TYPE, createChannelSchema, type ContentType } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, unwrap, WAIT, type ServerModules, type TestActor } from './_setup.js';

describeIntegration('CONN-DST-17: an answer that could not be read as it was sent (real Postgres, real MLLP partner)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let reprocess: typeof import('../../src/services/message-reprocess.service.js').MessageReprocessService;
  let engineMod: typeof import('../../src/engine.js');
  const created: string[] = [];
  const connected = new Set<net.Socket>();
  let partner: net.Server;
  let answer: Buffer;

  const IN_LATIN1 = wrapMllp('MSA|AA|1|Pati\u00ebnt', 'latin1');
  const STORED = 'MSA|AA|1|Pati\ufffdnt';
  const FLAG = expect.stringMatching(/^The answer could not be read as it was sent: it is not valid in the connector's charset, /) as string;

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    ({ MessageReprocessService: reprocess } = await import('../../src/services/message-reprocess.service.js'));
    engineMod = await import('../../src/engine.js');
  });

  beforeEach(async () => {
    answer = IN_LATIN1;
    partner = net.createServer((socket) => {
      const parser = new MllpParser();
      connected.add(socket);
      socket.on('error', () => undefined);
      socket.on('data', (chunk: Buffer) => { for (const _message of parser.read(chunk)) socket.write(answer); });
    });
    await new Promise<void>((resolve) => { partner.listen(0, '127.0.0.1', resolve); });
  });

  afterEach(async () => {
    for (const id of created.splice(0).reverse()) {
      await deployment.stop(id, actor);
      unwrap(await deployment.undeploy(id, actor));
      await deleteTestChannel(mods, id);
    }
    for (const socket of connected) socket.destroy();
    connected.clear();
    await new Promise((resolve) => { partner.close(resolve); });
  });

  afterAll(async () => {
    if (engineMod) await engineMod.getEngine().dispose();
    await mods?.pool.end();
  });

  async function deployed(channel: Readonly<Record<string, unknown>>): Promise<{ readonly id: string; readonly name: string }> {
    const { id, name } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-722-${randomUUID()}`, enabled: true, inboundDataType: 'RAW', outboundDataType: 'RAW',
      properties: { initialState: 'STARTED', messageStorageMode: 'PRODUCTION' }, sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {}, ...channel,
    }), actor));
    created.push(id);
    unwrap(await deployment.deploy(id, actor));
    return { id, name };
  }

  const toPartner = (queueMode: string): Promise<{ readonly id: string; readonly name: string }> => deployed({
    destinations: [{
      name: 'Partner', connectorType: 'TCP_MLLP', queueMode, properties: { host: '127.0.0.1', port: (partner.address() as net.AddressInfo).port },
      responseTransformer: "return String(responseMap.Partner.charsetError ?? 'readable');", responseTransformerLanguage: 'JAVASCRIPT',
    }],
  });

  const send = async (channelId: string): Promise<number> => unwrap(await engineMod.getEngine().sendMessage(channelId, 'order')).messageId;

  const kept = async (channelId: string, messageId: number, contentType: ContentType): Promise<string | null> =>
    unwrap(await mods.MessageService.loadContent(channelId, messageId, 1, contentType));

  async function flagged(id: string): Promise<number> {
    const messageId = await send(id);
    await vi.waitFor(async () => { expect(await kept(id, messageId, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toEqual(FLAG); }, WAIT);
    expect(await kept(id, messageId, CONTENT_TYPE.RESPONSE)).toBe(STORED);
    expect(await kept(id, messageId, CONTENT_TYPE.RESPONSE_ERROR)).toEqual(FLAG);
    return messageId;
  }

  it('is flagged on the message and for its response transformer when it is sent at once', async () => {
    await flagged((await toPartner('NEVER')).id);
  });

  it('is flagged when it is sent from the queue, and no longer once a resend is answered readably', async () => {
    const { id } = await toPartner('ALWAYS');
    const messageId = await flagged(id);
    await vi.waitFor(async () => {
      expect(unwrap(await mods.MessageService.getConnectorMessages(id, messageId)).find((c) => c.metaDataId === 1)?.status).toBe('SENT');
    }, WAIT);
    answer = wrapMllp('MSA|AA|1|Pati\u00ebnt');
    unwrap(await reprocess.resendDestination(id, messageId, 1));
    await vi.waitFor(async () => { expect(await kept(id, messageId, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe('readable'); }, WAIT);
    expect(await kept(id, messageId, CONTENT_TYPE.RESPONSE)).toBe('MSA|AA|1|Pati\u00ebnt');
    expect(await kept(id, messageId, CONTENT_TYPE.RESPONSE_ERROR)).toBeNull();
  });

  it('is flagged for a channel and a script that hand a message on and get it as the response', async () => {
    const target = await toPartner('NEVER');
    const byChannel = await deployed({ destinations: [{ name: 'To target', connectorType: 'CHANNEL', queueMode: 'NEVER', properties: { targetChannelId: target.id, waitForResponse: true } }] });
    const byScript = await deployed({ destinations: [{
      name: 'To target', connectorType: 'JAVASCRIPT', queueMode: 'NEVER', properties: { script: `return String((await routeMessage('${target.name}', rawData)).charsetError);` },
    }] });

    const [handedOn, routed] = [await send(byChannel.id), await send(byScript.id)];

    expect(await kept(byChannel.id, handedOn, CONTENT_TYPE.RESPONSE_ERROR)).toEqual(FLAG);
    expect(await kept(byScript.id, routed, CONTENT_TYPE.RESPONSE)).toEqual(FLAG);
  });
});
