import { describe, expect, it } from 'vitest';
import { importedTestCaseSchema, MAX_CASES_BYTES_PER_CHANNEL, MAX_CASES_PER_CHANNEL } from '@galvanigraph/core-models';
import { importedCases } from '../imported-cases.js';

const CASE = importedTestCaseSchema.parse({
  name: 'Admit', description: '',
  case: {
    input: 'hello', time: '2026-12-24T08:30:00Z', answers: [{ metaDataId: 1, status: 'SENT' }, { metaDataId: 2, status: 'SENT' }],
    calls: [{ at: 0, kind: 'getResource', target: 'codes', result: 'A' }, { at: 'DEPLOY', kind: 'getResource', target: 'codes', result: 'A' }, { at: 2, kind: 'getResource', target: 'codes', result: 'A' }],
  },
  expected: { destinations: [{ metaDataId: 2, content: 'hello' }] },
});

describe('The test cases of an imported channel', () => {
  it('go by the numbers that its destinations get here', () => {
    const { cases, notices } = importedCases('ADT', [CASE], new Map([[1, 2], [2, 5]]));

    expect(notices).toEqual([]);
    expect(cases[0]?.case.answers.map((a) => a.metaDataId)).toEqual([2, 5]);
    expect(cases[0]?.case.calls.map((c) => c.at)).toEqual([0, 'DEPLOY', 5]);
    expect(cases[0]?.expected.destinations).toEqual([{ metaDataId: 5, content: 'hello' }]);
  });

  it('stay as they are when the numbers do, also with a destination the channel lost', () => {
    expect(importedCases('ADT', [CASE], new Map([[1, 1]]))).toEqual({ cases: [CASE], notices: [] });
  });

  it('are left out with the reason, and never stop the channel', () => {
    const { cases, notices } = importedCases('ADT', [{ ...CASE, name: 'Old', case: { input: 'a' } }, { ...CASE, name: 'Lost' }, { ...CASE, case: { ...CASE.case, answers: [], calls: [] }, expected: { outcome: 'ERROR' } }, { ...CASE, case: { ...CASE.case, answers: [], calls: [] }, expected: { outcome: 'FILTERED' } }], new Map([[1, 7]]));

    expect(cases.map((c) => [c.name, c.expected])).toEqual([['Admit', { outcome: 'ERROR' }]]);
    expect(notices).toEqual([
      expect.stringContaining('Channel "ADT": its test case "Old" was left out: case.time: '),
      'Channel "ADT": its test case "Lost" was left out: it names destination 2, which the channel does not have',
      'Channel "ADT": its test case "Admit" was left out: another one has its name',
    ]);
  });

  it('are left out one by one, whatever is in the list', () => {
    const { description: _none, ...undescribed } = CASE;
    const { cases, notices } = importedCases('ADT', [CASE, null, { ...undescribed, name: 'Bare' }, { ...CASE, name: `a${String.fromCharCode(0)}` }, { ...CASE, name: 'New', later: true }], new Map());

    expect(cases).toEqual([CASE]);
    expect(notices).toEqual([
      expect.stringContaining('test case number 2 was left out'), expect.stringContaining('"Bare" was left out: description: '),
      expect.stringContaining('was left out: name: It holds the character U+0000'), expect.stringContaining('"New" was left out'),
    ]);
  });

  it('take no more room than a channel has for them', () => {
    const large = { ...CASE, case: { ...CASE.case, input: 'x'.repeat(500 * 1024) } };
    const many = Array.from({ length: 12 }, (_, i) => ({ ...large, name: String(i) }));
    const { cases, notices } = importedCases('ADT', many, new Map());

    expect(JSON.stringify(cases).length).toBeLessThanOrEqual(MAX_CASES_BYTES_PER_CHANNEL);
    expect([cases.length, notices.length]).toEqual([10, 2]);
    expect(notices[0]).toContain('5 MB');
  });

  it('are no more than a channel can have', () => {
    const many = Array.from({ length: MAX_CASES_PER_CHANNEL + 1 }, (_, i) => ({ ...CASE, name: String(i) }));
    const { cases, notices } = importedCases('ADT', many, new Map());

    expect([cases.length, notices.length]).toEqual([MAX_CASES_PER_CHANNEL, 1]);
  });
});
