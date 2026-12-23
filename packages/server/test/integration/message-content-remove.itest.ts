// A queued destination that delivers after failing drops the earlier failure
// reason and nothing else.

import { beforeAll, afterAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { deleteTestChannel, describeIntegration, loadServerModules, unwrap, type ServerModules } from './_setup.js';

describeIntegration('MessageService.removeContent (real Postgres)', () => {
  let mods: ServerModules;
  const channelId = randomUUID();

  beforeAll(async () => {
    mods = await loadServerModules();
  });

  afterAll(async () => {
    if (mods) await deleteTestChannel(mods, channelId);
    await mods?.pool.end();
  });

  it('removes each content type it names, and no other', async () => {
    const { MessageService } = mods;
    const { messageId } = unwrap(await MessageService.createMessage(channelId, 'itest'));
    for (const contentType of [6, 7, 12] as const) unwrap(await MessageService.storeContent(channelId, messageId, 1, contentType, 'an answer', 'TEXT', false));

    unwrap(await MessageService.removeContent(channelId, messageId, 1, 7, 12));

    const left = await Promise.all(([6, 7, 12] as const).map(async (contentType) => unwrap(await MessageService.loadContent(channelId, messageId, 1, contentType))));
    expect(left).toEqual(['an answer', null, null]);
  });

  it('removes only the content type it names, on the connector it names', async () => {
    const { MessageService } = mods;
    const { messageId } = unwrap(await MessageService.createMessage(channelId, 'itest'));
    unwrap(await MessageService.storeContent(channelId, messageId, 1, 5, 'SENT body', 'TEXT', false));
    unwrap(await MessageService.storeContent(channelId, messageId, 1, 11, 'HTTP 500', 'TEXT', false));
    unwrap(await MessageService.storeContent(channelId, messageId, 2, 11, 'other destination', 'TEXT', false));

    unwrap(await MessageService.removeContent(channelId, messageId, 1, 11));
    unwrap(await MessageService.removeContent(channelId, messageId, 1, 11));

    expect(unwrap(await MessageService.loadContent(channelId, messageId, 1, 11))).toBeNull();
    expect(unwrap(await MessageService.loadContent(channelId, messageId, 1, 5))).toBe('SENT body');
    expect(unwrap(await MessageService.loadContent(channelId, messageId, 2, 11))).toBe('other destination');
  });
});
