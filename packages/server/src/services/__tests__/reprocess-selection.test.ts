import { describe, expect, it } from 'vitest';
import { REPROCESS_JOB_MAX_ITEMS, REPROCESS_LEFT_OUT, type ReprocessLeftOut } from '@galvanigraph/core-models';
import { deliveredTo, selectForReprocess, type SelectionQuery } from '../reprocess-selection.js';
import { fakeDb } from './support/fake-db.js';

type Reader = Parameters<typeof selectForReprocess>[0];
const row = (id: number, leftOut: ReprocessLeftOut | null = null, metaDataId: number | null = null): object =>
  ({ id: String(id), original_id: String(id), meta_data_id: metaDataId, received_at: '2026-12-23T02:00:00+00:00', left_out: leftOut });
const query = (input: Partial<SelectionQuery['input']> = {}): SelectionQuery => ({ channelId: 'ch-1', input: { filter: { status: undefined }, again: false, ...input }, throughId: 99, queuing: [1] });

function reading(rows: readonly unknown[]): { reader: Reader; texts: string[] } {
  const texts: string[] = [];
  const { db } = fakeDb(({ text }) => { texts.push(text); return rows; });
  return { reader: db as unknown as Reader, texts };
}

describe('selectForReprocess', () => {
  it('gives the messages to take in order, and counts the others by why they are left out', async () => {
    const { reader } = reading([row(1), row(2, REPROCESS_LEFT_OUT.REPROCESSED), row(3), row(4, REPROCESS_LEFT_OUT.REPROCESSED), row(5, REPROCESS_LEFT_OUT.IN_WORK)]);
    const { items, leftOut } = await selectForReprocess(reader, query());
    expect(items).toEqual([1, 3].map((id) => ({ messageId: id, originalId: id, metaDataId: null, receivedAt: '2026-12-23T02:00:00.000Z' })));
    expect(leftOut).toEqual({ REPROCESSED: 2, IN_WORK: 1 });
  });

  it('has the same digest for the same list only', async () => {
    const digestOf = async (...rows: object[]): Promise<string> => (await selectForReprocess(reading(rows).reader, query())).digest;
    const first = await digestOf(row(1), row(2));
    expect(await digestOf(row(1), row(2), row(3, REPROCESS_LEFT_OUT.IN_WORK))).toBe(first);
    expect(await digestOf(row(1), row(3))).not.toBe(first);
    expect(await digestOf(row(1), row(2, null, 1))).not.toBe(first);
  });

  it('refuses more messages than one job takes', async () => {
    const rows = Array.from({ length: REPROCESS_JOB_MAX_ITEMS + 1 }, (_, i) => row(i + 1));
    await expect(selectForReprocess(reading(rows).reader, query())).rejects.toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining(`More than ${String(REPROCESS_JOB_MAX_ITEMS)} messages`) as string });
  });

  it('counts a message once for each destination, and a destination given twice once', async () => {
    const rows = Array.from({ length: REPROCESS_JOB_MAX_ITEMS + 2 }, (_, i) => row(i + 1, null, 1 + (i % 2)));
    await expect(selectForReprocess(reading(rows).reader, query({ destinations: [1, 2, 2] }))).rejects.toMatchObject({ message: expect.stringContaining(`More than ${String(REPROCESS_JOB_MAX_ITEMS / 2)} messages match, and one job takes no more for 2 destinations`) as string });
    expect((await selectForReprocess(reading(rows.slice(2)).reader, query({ destinations: [1, 2, 2] }))).items).toHaveLength(REPROCESS_JOB_MAX_ITEMS);
  });

  it('takes the ids it is given, also on a channel that has no queue', async () => {
    const { reader, texts } = reading([row(7)]);
    expect((await selectForReprocess(reader, { ...query({ filter: undefined, messageIds: [7] }), queuing: [] })).items).toHaveLength(1);
    expect(texts[0]).toMatch(/"messages"\."id" in \(\$\d+\)/);
  });
});

describe('deliveredTo', () => {
  it('says for each destination how many of the messages it has', async () => {
    const { reader } = reading([{ meta_data_id: 1, delivered: 2 }, { meta_data_id: 3, delivered: 1 }]);
    const item = { messageId: 1, originalId: 1, metaDataId: null, receivedAt: '' };
    expect([...await deliveredTo(reader, 'ch-1', [item, item])]).toEqual([[1, 2], [3, 1]]);
  });
});
