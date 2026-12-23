// A batch over HTTP gets one answer, with the status and headers that the scripts of one of its messages set (D-583, #342).

import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createChannelSchema } from '@galvanigraph/core-models';
import { adminActor, closeServer, deleteTestChannel, describeIntegration, listen, loadServerModules, unwrap, type ServerModules, type TestActor } from './_setup.js';

const message = (status: number): string => `MSH|^~\\&|SEND|FAC|RECV|RFAC|20240101||ADT^A01|${String(status)}|P|2.5.1\rPID|1||711\r`;

describeIntegration('CONN-HTTP-09: the answer to a batch (real Postgres)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let engineMod: typeof import('../../src/engine.js');
  let channelId: string | undefined;

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    engineMod = await import('../../src/engine.js');
  });

  afterEach(async () => {
    if (channelId === undefined) return;
    await deployment.stop(channelId, actor);
    unwrap(await deployment.undeploy(channelId, actor));
    await deleteTestChannel(mods, channelId);
    channelId = undefined;
  });

  afterAll(async () => {
    if (engineMod) await engineMod.getEngine().dispose();
    await mods?.pool.end();
  });

  async function deployed(): Promise<string> {
    const { server, base } = await listen(() => {});
    await closeServer(server);
    ({ id: channelId } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-342-batch-${randomUUID()}`, enabled: true, inboundDataType: 'HL7V2', outboundDataType: 'HL7V2', properties: { initialState: 'STARTED' },
      responseMode: 'AUTO_AFTER_DESTINATIONS', sourceConnectorType: 'HTTP',
      sourceConnectorProperties: {
        host: '127.0.0.1', port: Number(new URL(base).port), path: '/', method: 'POST', processBatch: true,
        responseStatusCode: '${status}', responseHeaders: { 'X-Message': '${status}' },
      },
      scripts: { preprocessor: "channelMap.status = rawData.split('|')[9]; return rawData;" },
      destinations: [{ name: 'Script', connectorType: 'JAVASCRIPT', queueMode: 'NEVER', properties: { script: "if (rawData.split('|')[9] >= '400') throw new Error('refused'); return 1;" } }],
    }), actor)));
    unwrap(await deployment.deploy(channelId, actor));
    return base;
  }

  it('is that of its first message that failed, or else of its last', async () => {
    const url = await deployed();
    const post = async (...statuses: readonly number[]): Promise<readonly [number, string | null]> => {
      const answer = await fetch(url, { method: 'POST', body: statuses.map(message).join('') });
      return [answer.status, answer.headers.get('x-message')];
    };

    expect(await post(201, 202)).toEqual([202, '202']);
    expect(await post(201, 422, 409, 202)).toEqual([422, '422']);
  });
});
