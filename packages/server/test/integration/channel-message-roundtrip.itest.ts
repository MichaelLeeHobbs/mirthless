// Catches schema drift the mocked-db unit tests can't.

import { beforeAll, afterAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { CreateChannelInput } from '@galvanigraph/core-models';
import { createChannelSchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, unwrap, type ServerModules, type TestActor } from './_setup.js';

describeIntegration('Channel CRUD + message round trip (real Postgres)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  const channelIds: string[] = [];

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
  });

  afterAll(async () => {
    for (const id of channelIds) await deleteTestChannel(mods, id);
    await mods?.pool.end();
  });

  function makeChannelInput(): CreateChannelInput {
    return {
      name: `itest-channel-${randomUUID()}`,
      description: 'integration test channel',
      enabled: false,
      inboundDataType: 'HL7V2',
      outboundDataType: 'HL7V2',
      sourceConnectorType: 'JAVASCRIPT',
      sourceConnectorProperties: {},
      responseMode: 'AUTO_AFTER_DESTINATIONS',
    };
  }

  it('creates, reads, round-trips a message, and soft-deletes a channel', async () => {
    const { ChannelService, MessageService } = mods;
    const input = makeChannelInput();

    const created = unwrap(await ChannelService.create(input, actor));
    expect(created.name).toBe(input.name);
    const channelId = created.id;
    channelIds.push(channelId);

    const fetched = unwrap(await ChannelService.getById(channelId));
    expect(fetched.id).toBe(channelId);
    expect(fetched.sourceConnectorType).toBe('JAVASCRIPT');

    const payload = 'MSH|^~\\&|itest|itest|dest|dest|20260712||ADT^A01|1|P|2.5';
    const message = unwrap(await MessageService.createMessage(channelId, 'itest-server'));
    unwrap(await MessageService.createConnectorMessage(channelId, message.messageId, 0, 'source', 'RECEIVED'));
    unwrap(await MessageService.storeContent(channelId, message.messageId, 0, 1, payload, 'HL7V2'));

    const loaded = unwrap(await MessageService.loadContent(channelId, message.messageId, 0, 1));
    expect(loaded).toBe(payload);

    unwrap(await ChannelService.delete(channelId));
    const afterDelete = await ChannelService.getById(channelId);
    expect(afterDelete.ok).toBe(false);
  });

  it('rejects a duplicate channel name', async () => {
    const { ChannelService } = mods;
    const input = makeChannelInput();

    channelIds.push(unwrap(await ChannelService.create(input, actor)).id);
    const dup = await ChannelService.create({ ...input }, actor);
    expect(dup.ok).toBe(false);
  });

  it('persists source filter + transformer on CREATE (regression: they were silently dropped)', async () => {
    const { ChannelService } = mods;
    const input = createChannelSchema.parse({
      name: `itest-ft-${randomUUID()}`,
      description: 'filter+transformer create',
      enabled: false,
      inboundDataType: 'RAW',
      outboundDataType: 'RAW',
      sourceConnectorType: 'JAVASCRIPT',
      sourceConnectorProperties: {},
      responseMode: 'AUTO_AFTER_DESTINATIONS',
      filters: [{ rules: [{ type: 'JAVASCRIPT', script: 'return true;' }] }],
      transformers: [{ steps: [{ type: 'JAVASCRIPT', script: "msg = String(msg) + '::x';" }] }],
    });

    const created = unwrap(await ChannelService.create(input, actor));
    channelIds.push(created.id);
    const detail = unwrap(await ChannelService.getById(created.id));

    expect(detail.transformers).toHaveLength(1);
    const transformer = detail.transformers[0];
    expect(transformer?.steps).toHaveLength(1);
    expect(transformer?.steps[0]?.script).toContain('::x');

    expect(detail.filters).toHaveLength(1);
    const filter = detail.filters[0];
    expect(filter?.rules).toHaveLength(1);
    expect(filter?.rules[0]?.type).toBe('JAVASCRIPT');
  });
});
