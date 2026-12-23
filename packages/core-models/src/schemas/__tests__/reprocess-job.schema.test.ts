import { describe, expect, it } from 'vitest';
import { REPROCESS_MAX_PER_MINUTE, reprocessItemsQuerySchema, reprocessPreviewInputSchema, reprocessStartInputSchema } from '../reprocess-job.schema.js';

const accepts = (input: unknown): boolean => reprocessPreviewInputSchema.safeParse(input).success;

describe('what a reprocess job takes', () => {
  it('is a filter as the message list has it, or messages by id', () => {
    expect(reprocessPreviewInputSchema.parse({ filter: { status: 'ERROR' } })).toEqual({ filter: { status: ['ERROR'] }, again: false });
    expect(reprocessPreviewInputSchema.parse({ messageIds: [3, 1], destinations: [2], again: true })).toEqual({ messageIds: [3, 1], destinations: [2], again: true });
  });

  it.each([
    ['neither', {}],
    ['both', { filter: {}, messageIds: [1] }],
  ])('is not %s', (_what, input) => { expect(accepts(input)).toBe(false); });

  it.each([
    ['a filter it does not know, without which it would take other messages', { filter: { statuss: 'ERROR' } }],
    ['a setting it does not know', { filter: {}, dryRun: true }],
    ['a metadata value without its column', { filter: { metaDataValue: 'x' } }],
    ['no message', { messageIds: [] }],
    ['an id that is none', { messageIds: [0] }],
    ['too many ids', { messageIds: Array.from({ length: 1_001 }, (_, i) => i + 1) }],
    ['the source as a destination', { filter: {}, destinations: [0] }],
    ['no destination', { filter: {}, destinations: [] }],
  ])('refuses %s', (_what, input) => { expect(accepts(input)).toBe(false); });
});

describe('the start of a reprocess job', () => {
  const start = { filter: {}, ratePerMinute: 60, confirmed: { throughId: 9, list: 'a'.repeat(64), deployment: 'b'.repeat(64) } };
  const accepted = (change: object): boolean => reprocessStartInputSchema.safeParse({ ...start, ...change }).success;

  it('needs what the look answered', () => {
    expect(accepted({})).toBe(true);
    expect(accepted({ confirmed: undefined })).toBe(false);
    expect(accepted({ confirmed: { ...start.confirmed, list: 'a' } })).toBe(false);
    expect(accepted({ messageIds: [1] })).toBe(false);
  });

  it('needs a rate within its limits', () => {
    expect([1, REPROCESS_MAX_PER_MINUTE].map((ratePerMinute) => accepted({ ratePerMinute }))).toEqual([true, true]);
    expect([undefined, 0, 0.5, REPROCESS_MAX_PER_MINUTE + 1].map((ratePerMinute) => accepted({ ratePerMinute }))).toEqual([false, false, false, false]);
  });
});

describe('the page of a job\'s messages', () => {
  it('is the first unless asked, and can be of one state', () => {
    expect(reprocessItemsQuerySchema.parse({})).toEqual({ page: 1 });
    expect(reprocessItemsQuerySchema.parse({ page: '2', state: 'FAILED' })).toEqual({ page: 2, state: 'FAILED' });
    expect(reprocessItemsQuerySchema.safeParse({ page: '0' }).success).toBe(false);
    expect(reprocessItemsQuerySchema.safeParse({ state: 'LOST' }).success).toBe(false);
  });
});
