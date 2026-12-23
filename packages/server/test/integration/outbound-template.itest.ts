// A transformer with an outbound template makes a new message from it, in the template's data type, and everything after it reads that one (#801, D-521).

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CONTENT_TYPE, createChannelSchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, unwrap, WAIT, type ServerModules, type TestActor } from './_setup.js';

const ORU = 'MSH|^~\\&|LAB||||||ORU^R01|42|P|2.5\rPID|1||777';

describeIntegration('Outbound templates (real Postgres, real scripts)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let engineMod: typeof import('../../src/engine.js');
  let channelId: string | null = null;

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    engineMod = await import('../../src/engine.js');
  });

  afterEach(async () => {
    if (channelId === null) return;
    if (engineMod.getEngine().getRuntime(channelId)) {
      await deployment.stop(channelId, actor);
      await deployment.undeploy(channelId, actor);
    }
    await deleteTestChannel(mods, channelId);
    channelId = null;
  });

  afterAll(async () => {
    if (engineMod) await engineMod.getEngine().dispose();
    await mods?.pool.end();
  });

  async function create(sourceTemplate: string, queueMode: string): Promise<string> {
    const step = (script: string): Record<string, unknown> => ({ type: 'JAVASCRIPT', script });
    const destination = (name: string, script: string): Record<string, unknown> => ({ name, enabled: true, connectorType: 'JAVASCRIPT', queueMode, properties: { script } });
    const { id } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-801-${randomUUID()}`, enabled: true, inboundDataType: 'HL7V2', outboundDataType: 'HL7V2', responseMode: 'POSTPROCESSOR',
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];', pollingIntervalMs: 600_000 },
      scripts: { postprocessor: 'return msg.id;' },
      transformers: [
        { inboundDataType: 'HL7V2', outboundDataType: 'JSON', outboundTemplate: sourceTemplate, steps: [step("tmp.id = msg.get('MSH.10'); tmp.patient = msg.get('PID.3');")] },
        { metaDataId: 1, inboundDataType: 'JSON', outboundDataType: 'XML', outboundTemplate: '<order><id/><patient/></order>', steps: [step('tmp.order.id = msg.id;')] },
      ],
      destinations: [
        destination('Xml', "return msg.order.id + '/' + msg.order.patient;"),
        destination('Json', 'return msg.patient;'),
      ],
    }), actor));
    channelId = id;
    return id;
  }

  const content = async (messageId: number, metaDataId: number, contentType: number): Promise<unknown> =>
    (await mods.pool.query('SELECT content, data_type FROM message_content WHERE channel_id = $1 AND message_id = $2 AND meta_data_id = $3 AND content_type = $4', [channelId, messageId, metaDataId, contentType])).rows[0];

  it.each(['NEVER', 'ALWAYS'])('gives each destination the message its transformer made, with queue mode %s', async (queueMode) => {
    const id = await create('{"id":"","patient":""}', queueMode);
    unwrap(await deployment.deploy(id, actor));
    if (engineMod.getEngine().getRuntime(id)!.runtime.getState() !== 'STARTED') unwrap(await deployment.start(id, actor));

    const { messageId, response } = unwrap(await engineMod.getEngine().getRuntime(id)!.processMessage(ORU));

    expect(response).toBe('42');
    const json = { content: '{"id":"42","patient":"777"}', data_type: 'JSON' };
    expect(await content(messageId, 0, CONTENT_TYPE.TRANSFORMED)).toEqual(json);
    expect(await content(messageId, 1, CONTENT_TYPE.SENT)).toEqual({ content: '<order><id>42</id><patient></patient></order>', data_type: 'XML' });
    expect(await content(messageId, 2, CONTENT_TYPE.SENT)).toEqual(json);
    await vi.waitFor(async () => {
      expect(await content(messageId, 1, CONTENT_TYPE.RESPONSE)).toMatchObject({ content: '42/' });
      expect(await content(messageId, 2, CONTENT_TYPE.RESPONSE)).toMatchObject({ content: '777' });
    }, WAIT);
  });

  it('refuses to deploy a channel whose template is not of its data type', async () => {
    const id = await create('{"id":', 'NEVER');

    const deployed = await deployment.deploy(id, actor);

    expect(deployed.ok ? null : deployed.error.message).toMatch(/the outbound template of the source cannot be used: it is not valid JSON: /);
    expect(engineMod.getEngine().getRuntime(id)).toBeUndefined();
  });
});
