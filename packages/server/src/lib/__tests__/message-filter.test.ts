import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { MessageFilter } from '@galvanigraph/core-models';
import { findFirstLimit, matchedMessages, messageConditions } from '../message-filter.js';

const limitOf = (filter: Partial<MessageFilter>): number => findFirstLimit({ status: undefined, ...filter });
const TEXT_LIMIT = limitOf({ contentSearch: 'DOE' });
const LIMIT = limitOf({ status: ['ERROR'] });

describe('findFirstLimit', () => {
  it.each<[string, Partial<MessageFilter>, number]>([
    ['no filter', {}, 0],
    ['an empty status', { status: [] }, 0],
    ['an empty text', { contentSearch: '' }, 0],
    ['what the messages themselves hold', { messageId: 3, receivedFrom: new Date(0), receivedTo: new Date(1) }, 0],
    ['a connector', { metaDataId: 0 }, LIMIT],
    ['a metadata column', { metaDataColumn: 'MRN' }, LIMIT],
    ['a status and a text', { status: ['ERROR'], contentSearch: 'DOE' }, TEXT_LIMIT],
  ])('for %s', (_name, filter, expected) => {
    expect(limitOf(filter)).toBe(expected);
  });

  it('is lower for a text, of which finding all matches reads all stored content', () => {
    expect(TEXT_LIMIT).toBeGreaterThan(0);
    expect(TEXT_LIMIT).toBeLessThan(LIMIT);
  });
});

describe('messageConditions', () => {
  it('looks for a text only in content that is not encrypted, whose ciphertext could match by chance', () => {
    const { sql: text } = new PgDialect().sqlToQuery(messageConditions('00000000-0000-0000-0000-000000000001', { status: undefined, contentSearch: 'abc' })!);

    expect(text).toMatch(/NOT mc\.is_encrypted\s+AND mc\.content ILIKE/);
  });
});

describe('matchedMessages', () => {
  const render = (total: number, findFirst: number): string => new PgDialect().sqlToQuery(matchedMessages(sql`true`, total, findFirst)).sql;

  it.each([[0, 10, true], [10, 10, true], [11, 10, false], [1, 0, false]])('of %i matches with a limit of %i finds them all first: %s', (total, findFirst, expected) => {
    expect(render(total, findFirst).includes('MATERIALIZED')).toBe(expected);
  });
});
