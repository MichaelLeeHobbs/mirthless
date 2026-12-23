// Nothing makes an attachment yet (#861), so each is stored here as a channel would store it.

import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { CONTENT_TYPE, messageExportQuerySchema } from '@galvanigraph/core-models';
import { describeIntegration, loadServerModules, madeUpChannelIds, unwrap, type ServerModules } from './_setup.js';

const PHI = 'Jane Doe, born 1970-01-01';

describeIntegration('Attachments of a message (real Postgres)', () => {
  let mods: ServerModules;
  let adapter: typeof import('../../src/engine.js').createMessageStoreAdapter;
  let AttachmentService: typeof import('../../src/services/attachment.service.js').AttachmentService;
  let MessageExportService: typeof import('../../src/services/message-export.service.js').MessageExportService;
  let MessageReprocessService: typeof import('../../src/services/message-reprocess.service.js').MessageReprocessService;
  const channelIds = madeUpChannelIds(() => mods);
  let channelId: string;

  beforeAll(async () => {
    mods = await loadServerModules();
    ({ createMessageStoreAdapter: adapter } = await import('../../src/engine.js'));
    ({ AttachmentService } = await import('../../src/services/attachment.service.js'));
    ({ MessageExportService } = await import('../../src/services/message-export.service.js'));
    ({ MessageReprocessService } = await import('../../src/services/message-reprocess.service.js'));
  });

  beforeEach(() => {
    channelId = channelIds.next();
  });

  afterAll(async () => {
    await channelIds.removeAll();
    await mods?.pool.end();
  });

  async function message(encryptData: boolean, ...attachmentIds: string[]): Promise<number> {
    const store = adapter({ messageStorageMode: 'PRODUCTION', removeContentOnCompletion: false, removeAttachmentsOnCompletion: false, encryptData });
    const { messageId } = unwrap(await store.createMessage(channelId, 'itest'));
    unwrap(await store.createConnectorMessage(channelId, messageId, 0, 'Source', 'SENT'));
    unwrap(await store.storeContent(channelId, messageId, 0, CONTENT_TYPE.RAW, 'MSH|raw', 'HL7V2'));
    for (const id of attachmentIds) unwrap(await store.storeAttachment!(channelId, messageId, id, 'text/plain', `${id}: ${PHI}`, 28));
    await mods.pool.query('UPDATE messages SET processed = true WHERE channel_id = $1 AND id = $2', [channelId, messageId]);
    return messageId;
  }

  async function storedRows(): Promise<Array<{ content: string; is_encrypted: boolean }>> {
    return (await mods.pool.query<{ content: string; is_encrypted: boolean }>('SELECT content, is_encrypted FROM message_attachments WHERE channel_id = $1', [channelId])).rows;
  }

  it('MSG-ENC-01: are not readable in the database on a channel that encrypts, and are in a download', async () => {
    const messageId = await message(true, 'a');

    const [row] = await storedRows();
    expect(row!.is_encrypted).toBe(true);
    expect(row!.content).toMatch(/^enc:v1:/);
    expect(row!.content).not.toContain('Jane');
    expect(unwrap(await AttachmentService.getById(channelId, messageId, 'a'))).toMatchObject({ content: `a: ${PHI}`, attachmentSize: 28, isEncrypted: true });
  });

  it('MSG-EXP-01: are in an export that holds the content, each with its own message, and in no other', async () => {
    const plain = await message(false, 'b', 'a');
    const encrypted = await message(true, 'c');
    const without = await message(true);
    const collect = async (includeContent: string): Promise<unknown> =>
      unwrap(await MessageExportService.collect(channelId, messageExportQuerySchema.parse({ includeContent, reason: 'itest' }))).rows.map((r) => [r.messageId, r.attachments]);
    const file = (id: string): unknown => ({ id, mimeType: 'text/plain', size: 28, content: `${id}: ${PHI}` });

    expect(await collect('true')).toEqual(expect.arrayContaining([[plain, [file('a'), file('b')]], [encrypted, [file('c')]], [without, []]]));
    expect(await collect('false')).toEqual(expect.arrayContaining([[plain, undefined], [encrypted, undefined], [without, undefined]]));
  });

  it('make an export fail when one cannot be decrypted, rather than be missing from it', async () => {
    await message(true, 'a');
    await mods.pool.query("UPDATE message_attachments SET content = 'enc:v1:AAAA' WHERE channel_id = $1", [channelId]);

    expect((await MessageExportService.collect(channelId, messageExportQuerySchema.parse({ includeContent: 'true', reason: 'itest' }))).ok).toBe(false);
  });

  it('MSG-RET-01: go with a message that someone deletes, and those of another stay', async () => {
    const deleted = await message(true, 'a', 'b');
    const kept = await message(true, 'c');

    unwrap(await MessageReprocessService.deleteMessage(channelId, deleted));

    expect(unwrap(await AttachmentService.listByMessage(channelId, deleted))).toEqual([]);
    expect(unwrap(await AttachmentService.listByMessage(channelId, kept))).toHaveLength(1);
    expect(await storedRows()).toHaveLength(1);
  });
});
