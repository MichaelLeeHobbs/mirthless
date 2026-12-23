import { describe, expect, it } from 'vitest';
import { createTestCaseSchema, expectedTestResultSchema, replaceTestCaseSchema } from '../channel-test-case.schema.js';

const CASE = { name: ' Admit ', description: '', case: { input: 'hello', time: '2026-12-24T08:30:00Z' }, expected: { outcome: 'PROCESSED' }, madeUp: true };

describe('A test case to save', () => {
  it('has a name without the spaces around it', () => {
    expect(createTestCaseSchema.parse(CASE).name).toBe('Admit');
    expect(createTestCaseSchema.safeParse({ ...CASE, name: ' ' }).success).toBe(false);
  });

  it.each([false, undefined])('is refused when nobody confirms that it is made up (%s)', (madeUp) => {
    expect(createTestCaseSchema.safeParse({ ...CASE, madeUp }).error?.issues[0]?.message).toBe('Confirm that the case holds no real patient data');
  });

  it('that replaces one says which revision was read', () => {
    expect(replaceTestCaseSchema.safeParse(CASE).success).toBe(false);
    expect(replaceTestCaseSchema.safeParse({ ...CASE, revision: 1 }).success).toBe(true);
  });
});

describe('What a test case expects', () => {
  it.each([{}, { reply: {} }, { destinations: [] }, { destinations: [{ metaDataId: 1 }] }, { metadata: {} }])('is refused when it checks nothing: %j', (expected) => {
    expect(expectedTestResultSchema.safeParse(expected).error?.issues[0]?.message).toBe('Say at least one thing that has to come out');
  });

  it.each([{ outcome: 'ERROR' }, { reply: { response: null } }, { destinations: [{ metaDataId: 1, content: null }] }, { metadata: { mrn: null } }])('may be a single thing: %j', (expected) => {
    expect(expectedTestResultSchema.safeParse(expected).success).toBe(true);
  });

  it('names a destination once', () => {
    expect(expectedTestResultSchema.safeParse({ destinations: [{ metaDataId: 1, status: 'SENT' }, { metaDataId: 1, content: 'a' }] }).success).toBe(false);
  });
});
