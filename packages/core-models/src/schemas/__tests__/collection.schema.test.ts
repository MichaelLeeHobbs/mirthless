import { describe, it, expect } from 'vitest';
import {
  createCollectionSchema,
  updateCollectionSchema,
  storeRecordSchema,
  findRecordsSchema,
  listRecordsQuerySchema,
  updateRecordSchema,
  updateRecordRequestSchema,
  collectionRecordParamSchema,
} from '../collection.schema.js';

describe('createCollectionSchema', () => {
  it('accepts a valid collection definition', () => {
    const result = createCollectionSchema.safeParse({
      name: 'orders',
      indexedFields: ['accessionNumber', 'institutionName', 'orderControl'],
      defaultTtlSeconds: 604_800,
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.description).toBe('');
  });

  it('defaults defaultTtlSeconds to null (never expire)', () => {
    const result = createCollectionSchema.safeParse({ name: 'lookup', indexedFields: ['code'] });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.defaultTtlSeconds).toBeNull();
  });

  it('rejects an empty indexedFields list', () => {
    const result = createCollectionSchema.safeParse({ name: 'x', indexedFields: [] });
    expect(result.success).toBe(false);
  });

  it('rejects a field name that is not a safe identifier', () => {
    const result = createCollectionSchema.safeParse({ name: 'x', indexedFields: ['bad name!'] });
    expect(result.success).toBe(false);
  });

  it('rejects a field name starting with a digit', () => {
    const result = createCollectionSchema.safeParse({ name: 'x', indexedFields: ['1field'] });
    expect(result.success).toBe(false);
  });

  it('rejects a non-positive defaultTtlSeconds', () => {
    const result = createCollectionSchema.safeParse({ name: 'x', indexedFields: ['a'], defaultTtlSeconds: 0 });
    expect(result.success).toBe(false);
  });

  it('rejects an empty name', () => {
    const result = createCollectionSchema.safeParse({ name: '', indexedFields: ['a'] });
    expect(result.success).toBe(false);
  });
});

describe('updateCollectionSchema', () => {
  it('accepts a partial update', () => {
    const result = updateCollectionSchema.safeParse({ description: 'updated', revision: 2 });
    expect(result.success).toBe(true);
  });

  it('accepts nulling the TTL', () => {
    const result = updateCollectionSchema.safeParse({ defaultTtlSeconds: null, revision: 2 });
    expect(result.success).toBe(true);
  });

  it('rejects an invalid field name on update', () => {
    const result = updateCollectionSchema.safeParse({ indexedFields: ['ok', 'not ok'], revision: 2 });
    expect(result.error?.issues.map((i) => i.path)).toEqual([['indexedFields', 1]]);
  });
});

describe('storeRecordSchema', () => {
  it('accepts fields + payload', () => {
    const result = storeRecordSchema.safeParse({
      fields: { accessionNumber: 'A1', institutionName: 'North', orderControl: 'NW' },
      payload: 'MSH|...',
    });
    expect(result.success).toBe(true);
  });

  it('accepts scalar field values of mixed types', () => {
    const result = storeRecordSchema.safeParse({
      fields: { code: 42, active: true, name: 'x' },
      payload: '{}',
    });
    expect(result.success).toBe(true);
  });

  it('accepts an explicit expireAt override', () => {
    const result = storeRecordSchema.safeParse({
      fields: { a: '1' },
      payload: 'p',
      expireAt: '2026-08-01T00:00:00.000Z',
    });
    expect(result.success).toBe(true);
  });

  it('accepts a ttlSeconds override', () => {
    const result = storeRecordSchema.safeParse({ fields: { a: '1' }, payload: 'p', ttlSeconds: 3600 });
    expect(result.success).toBe(true);
  });

  it('rejects a non-string payload', () => {
    const result = storeRecordSchema.safeParse({ fields: { a: '1' }, payload: { not: 'a string' } });
    expect(result.success).toBe(false);
  });

  it('rejects a negative ttlSeconds', () => {
    const result = storeRecordSchema.safeParse({ fields: { a: '1' }, payload: 'p', ttlSeconds: -1 });
    expect(result.success).toBe(false);
  });

  it('rejects a non-ISO expireAt', () => {
    const result = storeRecordSchema.safeParse({ fields: { a: '1' }, payload: 'p', expireAt: 'not-a-date' });
    expect(result.success).toBe(false);
  });
});

describe('findRecordsSchema', () => {
  it('defaults match to {} and latest to false', () => {
    const result = findRecordsSchema.safeParse({});
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.match).toEqual({});
    expect(result.data.latest).toBe(false);
    expect(result.data.order).toBe('desc');
  });

  it('accepts a match plus a scalar and array filter (multiple fields)', () => {
    const result = findRecordsSchema.safeParse({
      match: { accessionNumber: 'A1', institutionName: 'North' },
      filter: { orderControl: ['XO', 'NW', 'SC'], messageCode: 'ORM' },
      latest: true,
    });
    expect(result.success).toBe(true);
  });

  it('rejects an empty IN-list in a filter', () => {
    const result = findRecordsSchema.safeParse({ filter: { orderControl: [] } });
    expect(result.success).toBe(false);
  });

  it('rejects a limit over 1000', () => {
    const result = findRecordsSchema.safeParse({ limit: 1001 });
    expect(result.success).toBe(false);
  });

  it('rejects a bad order value', () => {
    const result = findRecordsSchema.safeParse({ order: 'sideways' });
    expect(result.success).toBe(false);
  });
});

describe('listRecordsQuerySchema', () => {
  it('defaults to the first page of 25, newest first', () => {
    const result = listRecordsQuerySchema.parse({});
    expect(result).toEqual({ page: 1, pageSize: 25, sort: 'createdAt', order: 'desc' });
  });

  it('coerces query-string numbers and accepts an indexed field column', () => {
    const result = listRecordsQuerySchema.parse({ page: '3', pageSize: '100', sort: 'fields.accession', order: 'asc', q: 'A1', in: 'payload' });
    expect(result).toEqual({ page: 3, pageSize: 100, sort: 'fields.accession', order: 'asc', q: 'A1', in: 'payload' });
  });

  it('rejects a sort column that is neither a record column nor fields.<identifier>', () => {
    expect(listRecordsQuerySchema.safeParse({ sort: 'id' }).success).toBe(false);
    expect(listRecordsQuerySchema.safeParse({ sort: 'fields.bad name' }).success).toBe(false);
    expect(listRecordsQuerySchema.safeParse({ in: "fields.x'--" }).success).toBe(false);
  });

  it('caps the page size at 500', () => {
    expect(listRecordsQuerySchema.safeParse({ pageSize: '501' }).success).toBe(false);
  });
});

describe('updateRecordSchema', () => {
  it('accepts fields, payload and a null expiry', () => {
    const result = updateRecordSchema.safeParse({ fields: { accession: 'A1' }, payload: '{}', expireAt: null });
    expect(result.success).toBe(true);
  });

  it('accepts a change to the payload alone, leaving the rest as they are', () => {
    const result = updateRecordSchema.parse({ payload: 'v2' });
    expect(result).toEqual({ payload: 'v2' });
  });

  it('rejects an update that changes nothing', () => {
    expect(updateRecordSchema.safeParse({}).success).toBe(false);
  });

  it('rejects an expiry that is not an ISO date-time', () => {
    expect(updateRecordSchema.safeParse({ fields: {}, payload: '', expireAt: 'tomorrow' }).success).toBe(false);
  });
});

describe('the revision of what an update was made on (D-442)', () => {
  it('is needed for a collection', () => {
    expect(updateCollectionSchema.safeParse({ description: 'updated' }).success).toBe(false);
  });

  it.each([{ payload: 'v2' }, { payload: 'v2', revision: 4 }])('may be left out for a record sent over the API: %j', (input) => {
    expect(updateRecordRequestSchema.parse(input)).toEqual(input);
  });

  it('is not a change by itself', () => {
    expect(updateRecordRequestSchema.safeParse({ revision: 4 }).success).toBe(false);
  });

  it('is nothing a script can send: its update is not checked', () => {
    expect(updateRecordSchema.parse({ payload: 'v2', revision: 4 })).toEqual({ payload: 'v2' });
  });
});

describe('collectionRecordParamSchema', () => {
  it('requires both ids to be UUIDs', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(collectionRecordParamSchema.safeParse({ id, recordId: id }).success).toBe(true);
    expect(collectionRecordParamSchema.safeParse({ id, recordId: '1' }).success).toBe(false);
  });
});
