import { afterAll, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CONTENT_TYPE, messageExportQuerySchema, messageSearchQuerySchema } from '@galvanigraph/core-models';
import { deleteTestChannel, describeIntegration, loadServerModules, unwrap, type ServerModules } from './_setup.js';

const at = (hour: number): string => new Date(Date.UTC(2026, 0, 2, hour)).toISOString();

describeIntegration('MSG-EXP-01: an export holds the messages that the message list shows (real Postgres)', () => {
  let mods: ServerModules;
  let MessageQueryService: typeof import('../../src/services/message-query.service.js').MessageQueryService;
  let MessageExportService: typeof import('../../src/services/message-export.service.js').MessageExportService;
  const channelId = randomUUID();
  const otherId = randomUUID();

  beforeAll(async () => {
    mods = await loadServerModules();
    ({ MessageQueryService } = await import('../../src/services/message-query.service.js'));
    ({ MessageExportService } = await import('../../src/services/message-export.service.js'));
    const { db, schema } = mods;
    await db.insert(schema.messages).values([1, 2, 3].map((id) => ({ id, channelId, serverId: 'itest', receivedAt: new Date(at(id)) })));
    await db.insert(schema.messages).values({ id: 1, channelId: otherId, serverId: 'itest', receivedAt: new Date(at(1)) });
    await db.insert(schema.connectorMessages).values([
      { channelId: otherId, messageId: 1, metaDataId: 1, connectorName: 'To lab', status: 'ERROR' },
      { channelId, messageId: 1, metaDataId: 0, connectorName: 'Source', status: 'TRANSFORMED' },
      { channelId, messageId: 2, metaDataId: 0, connectorName: 'Source', status: 'TRANSFORMED' },
      { channelId, messageId: 2, metaDataId: 1, connectorName: 'To lab', status: 'SENT' },
      { channelId, messageId: 3, metaDataId: 0, connectorName: 'Source', status: 'ERROR' },
      { channelId, messageId: 3, metaDataId: 1, connectorName: 'To lab', status: 'FILTERED' },
    ]);
    await db.insert(schema.messageContent).values(['ALPHA', 'BETA', 'BETA'].map((content, i) => ({
      channelId, messageId: i + 1, metaDataId: 0, contentType: CONTENT_TYPE.RAW, content, dataType: 'RAW',
    })));
    await db.insert(schema.messageContent).values({ channelId: otherId, messageId: 1, metaDataId: 0, contentType: CONTENT_TYPE.RAW, content: 'BETA', dataType: 'RAW' });
    unwrap(await mods.MessageService.storeCustomMetadata(otherId, 3, 0, { MRN: '42' }));
    unwrap(await mods.MessageService.storeCustomMetadata(channelId, 1, 0, { MRN: '42' }));
    unwrap(await mods.MessageService.storeCustomMetadata(channelId, 2, 0, { MRN: '43' }));
  });

  afterAll(async () => {
    if (mods) for (const id of [channelId, otherId]) await deleteTestChannel(mods, id);
    await mods?.pool.end();
  });

  it.each([
    ['no filter', {}, [3, 2, 1]],
    ['a status', { status: 'ERROR' }, [3]],
    ['a time', { receivedFrom: at(2) }, [3, 2]],
    ['an end time', { receivedTo: at(2) }, [2, 1]],
    ['a message id', { messageId: '2' }, [2]],
    ['a connector', { metaDataId: '1' }, [3, 2]],
    ['a status of a connector', { metaDataId: '1', status: 'ERROR' }, []],
    ['a text', { contentSearch: 'beta' }, [3, 2]],
    ['a metadata column', { metaDataColumn: 'MRN' }, [2, 1]],
    ['a metadata value', { metaDataColumn: 'MRN', metaDataValue: '42' }, [1]],
  ])('with %s', async (_name, filter, expected) => {
    const listed = unwrap(await MessageQueryService.searchMessages(channelId, messageSearchQuerySchema.parse(filter)));
    const exported = unwrap(await MessageExportService.collect(channelId, messageExportQuerySchema.parse({ ...filter, reason: 'itest' })));

    expect(listed.items.map((m) => m.messageId)).toEqual(expected);
    expect(exported.rows.map((m) => m.messageId)).toEqual(expected);
    expect(exported.total).toBe(expected.length);
  });

  it('MSG-EXP-02: an export that is cut counts all that matched', async () => {
    const exported = unwrap(await MessageExportService.collect(channelId, messageExportQuerySchema.parse({ limit: '1', contentSearch: 'beta', reason: 'itest' })));
    expect(exported.rows.map((m) => m.messageId)).toEqual([3]);
    expect(exported).toMatchObject({ total: 2, truncated: true });
  });
});
