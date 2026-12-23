import { describe, expect, it } from 'vitest';
import type { ChannelTestResult, TestCaseDetail } from '@galvanigraph/core-models';
import { testDifferences } from '@galvanigraph/core-util';
import {
  blankTestCase, canExpect, checkLabel, checksOfResult, choicesFor, formOfTestCase, readExpected, readForSave, readTestCase, withMissing, withoutCheck, withValue,
  type TestCaseForm,
} from '../test-case-form.js';

const AT = '2026-12-01T10:00:00.000Z';
const NONE_MISSING = { calls: [], answers: [], configuration: [] };

const RESULT: ChannelTestResult = {
  outcome: 'PROCESSED', error: null, reply: { status: 'PROCESSED', response: 'ACK', queued: false },
  destinations: [
    { metaDataId: 1, name: 'Lab', status: 'SENT', content: 'a\rb', variables: { mrn: '7', gone: null }, response: 'ok', error: null },
    { metaDataId: 2, name: 'Archive', status: 'FILTERED', content: null, variables: {}, response: null, error: null },
  ],
  metadata: { MRN: '7' }, calls: [], logs: [], missing: NONE_MISSING, timeZone: 'UTC', durationMs: 1,
};

const DETAIL: TestCaseDetail = {
  id: 'c1', name: 'One', description: 'Why', revision: 1, updatedAt: AT,
  case: {
    input: 'MSH|', time: AT, sourceMap: { a: 1 }, maps: { global: {}, globalChannel: {}, configuration: { 'x.y': 'z' } },
    answers: [{ metaDataId: 1, status: 'ERROR', content: '', error: 'down', final: false }],
    calls: [{ at: 0, kind: 'getResource', target: 'codes', result: null }],
  },
  expected: { outcome: 'ERROR', reply: { response: null }, destinations: [{ metaDataId: 1, status: 'QUEUED', variables: { mrn: '7' } }], metadata: { MRN: 7 } },
};

const form = (more: Partial<TestCaseForm> = {}): TestCaseForm => ({ ...blankTestCase(new Date(AT)), name: 'One', checks: [{ metaDataId: null, what: 'outcome', value: 'PROCESSED' }], ...more });
const problemOf = (more: Partial<TestCaseForm>): string => {
  const read = readForSave(form(more));
  return read.ok ? '' : read.problem;
};

describe('the checks of a result', () => {
  it('expect all that came out, so the same result differs in nothing', () => {
    const expected = readExpected(checksOfResult(RESULT));
    expect(expected).not.toBeNull();
    expect(testDifferences(expected!, RESULT)).toEqual([]);
  });

  it('have a line for each value, and only a status for a destination that got nothing', () => {
    expect(checksOfResult(RESULT).map(({ metaDataId, what }) => `${String(metaDataId)} ${what}`)).toEqual([
      'null outcome', 'null reply.status', 'null reply.response',
      '1 status', '1 content', '1 response', '1 variables.mrn', '1 variables.gone', '2 status', 'null metadata.MRN',
    ]);
  });

  it('are none for a test that did not run to its end', () => {
    expect(checksOfResult({ ...RESULT, outcome: 'NOT_RUN', error: 'Out of time' })).toEqual([]);
  });

  it('find what another result changed', () => {
    const [lab, archive] = RESULT.destinations;
    const changed = { ...RESULT, destinations: [{ ...lab!, content: 'a\nb', variables: { mrn: '8', gone: null } }, archive!] };
    expect(testDifferences(readExpected(checksOfResult(RESULT))!, changed)).toEqual([
      { metaDataId: 1, what: 'content', expected: 'a\rb', actual: 'a\nb' },
      { metaDataId: 1, what: 'variables.mrn', expected: '7', actual: '8' },
    ]);
  });

  it('are changed and taken out one at a time, by destination', () => {
    const checks = checksOfResult(RESULT);
    const status = { metaDataId: 2, what: 'status' };
    expect(withValue(checks, status, 'SENT').filter((c) => c.what === 'status').map((c) => c.value)).toEqual(['SENT', 'SENT']);
    expect(withoutCheck(checks, status).filter((c) => c.what === 'status').map((c) => c.metaDataId)).toEqual([1]);
  });

  it('are nothing to expect while there are none', () => {
    expect(readExpected([])).toBeNull();
  });
});

describe('a stored test case', () => {
  it('comes back from the form as it was', () => {
    const read = readForSave(formOfTestCase(DETAIL));
    const { name, description, case: given, expected } = DETAIL;
    expect(read).toEqual({ ok: true, value: { name, description, case: given, expected: { ...expected, destinations: [{ ...expected.destinations![0] }] }, madeUp: true } });
  });
});

describe('a case that cannot be saved', () => {
  it.each([
    ['has no name', { name: '  ' }, 'Name: give the test case a name'],
    ['checks nothing', { checks: [] }, 'Run the case and choose what has to come out'],
    ['has no time', { time: '' }, 'Time: '],
    ['has surroundings that are no JSON', { surroundings: '{' }, 'What else the channel reads is not valid JSON: '],
    ['has surroundings that are a list', { surroundings: '[]' }, 'What else the channel reads has to be a JSON object'],
    ['names something it cannot give', { surroundings: '{"answers":[]}' }, 'What else the channel reads: "answers" is not one of sourceMap, maps, calls'],
    ['has a call without a result', { surroundings: '{"calls":[{"at":0,"kind":"dbQuery","target":"x"}]}' }, 'calls.0: Give either a result or an error'],
    ['expects a status that is none', { checks: [{ metaDataId: 1, what: 'status', value: 'GONE' }] }, 'expected.destinations.0.status: '],
  ])('%s, and says so', (_name, more, problem) => {
    expect(problemOf(more)).toContain(problem);
  });

  it('is saved with empty surroundings', () => {
    const read = readTestCase(form({ surroundings: ' ' }));
    expect(read.ok && read.value.maps).toEqual({ global: {}, globalChannel: {}, configuration: {} });
  });
});

describe('what a run found missing', () => {
  const kinds = ['httpFetch', 'dbQuery', 'routeMessage', 'getResource', 'collectionStore', 'collectionFind', 'collectionUpdate', 'collectionDelete'] as const;

  it('is added with an answer that the case can be run with, for every kind of call', () => {
    const next = withMissing(form(), { calls: kinds.map((kind) => ({ at: 0, kind, target: 'x' })), answers: [1], configuration: ['a.b'] });
    const read = readTestCase(next);
    expect(read.ok).toBe(true);
    expect(read.ok && read.value.calls.map((c) => c.kind)).toEqual(kinds);
    expect(read.ok && read.value.answers).toEqual([{ metaDataId: 1, status: 'SENT', content: '', final: false }]);
    expect(read.ok && read.value.maps.configuration).toEqual({ 'a.b': '' });
  });

  it('keeps what the case has', () => {
    const before = formOfTestCase(DETAIL);
    const read = readTestCase(withMissing(before, { calls: [{ at: 1, kind: 'dbQuery', target: 'q' }], answers: [1, 2], configuration: ['x.y'] }));
    expect(read.ok && read.value.answers.map((a) => a.status)).toEqual(['ERROR', 'SENT']);
    expect(read.ok && read.value.maps.configuration).toEqual({ 'x.y': 'z' });
    expect(read.ok && read.value.calls.map((c) => c.target)).toEqual(['codes', 'q']);
  });

  it('leaves the JSON as it was typed when only an answer is missing', () => {
    const typed = form({ surroundings: '{ "sourceMap": {} }' });
    expect(withMissing(typed, { ...NONE_MISSING, answers: [3] }).surroundings).toBe(typed.surroundings);
  });

  it('changes nothing in a case that can no longer be read', () => {
    const broken = form({ surroundings: '{' });
    expect(withMissing(broken, { ...NONE_MISSING, answers: [3] })).toBe(broken);
  });
});

describe('a check on screen', () => {
  it.each([
    ['outcome', 'Outcome'], ['variables.mrn', 'Variable mrn'], ['variables', 'Variables'], ['metadata.MRN', 'Metadata column MRN'], ['destination', 'Not in the channel'], ['new', 'new'],
    ['reply.variables.code', "Variable code, which the source's settings name"],
  ])('%s is called %s', (what, label) => { expect(checkLabel(what)).toBe(label); });

  it.each([
    ['reply.status', null, false], ['reply.response', null, true], ['content', 'new', true], ['destination', null, false], ['variables', null, false],
  ])('whose %s came out as %j can be expected so: %s', (what, actual, can) => { expect(canExpect({ what, actual })).toBe(can); });

  it('offers the statuses of a destination and the outcomes of a message', () => {
    expect(choicesFor('status')).toContain('NOT_ROUTED');
    expect(choicesFor('reply.status')).toEqual(choicesFor('outcome'));
    expect(choicesFor('content')).toBeNull();
  });
});
