import { describe, expect, it } from 'vitest';
import { channelTestCaseSchema } from '../channel-test.schema.js';

const BASE = { input: 'hello', time: '2026-12-24T08:30:00+01:00' };

const problems = (given: Record<string, unknown>): readonly string[] =>
  channelTestCaseSchema.safeParse({ ...BASE, ...given }).error?.issues.map((i) => i.path.join('.')) ?? [];

describe('A case of a channel test', () => {
  it('needs only a message and a time', () => {
    expect(channelTestCaseSchema.parse(BASE)).toEqual({
      ...BASE, sourceMap: {}, maps: { global: {}, globalChannel: {}, configuration: {} }, answers: [], calls: [],
    });
    expect(problems({ time: 'today' })).toEqual(['time']);
  });

  it('gives the answer to a call in the form of its kind', () => {
    const call = { at: 0, kind: 'httpFetch', target: 'GET https://a.test/' };

    expect(channelTestCaseSchema.parse({ ...BASE, calls: [{ ...call, result: { status: 204 } }] }).calls)
      .toEqual([{ ...call, result: { status: 204, statusText: '', headers: {}, body: '' } }]);
    expect(problems({ calls: [{ ...call, result: { status: 'ok' } }] })).toEqual(['calls.0.result.status']);
    const headers = { 'set-cookie': ['a=1', 'b=2'], etag: '"1"' };
    expect(channelTestCaseSchema.parse({ ...BASE, calls: [{ ...call, result: { status: 200, headers } }] }).calls).toMatchObject([{ result: { headers } }]);
    expect(problems({ calls: [{ ...call, result: { status: 200, headers: { etag: 1, link: [2] } } }] })).toEqual(['calls.0.result.headers.etag', 'calls.0.result.headers.link']);
    expect(channelTestCaseSchema.parse({ ...BASE, calls: [{ at: 'DEPLOY', kind: 'getResource', target: 'x', result: null }] }).calls)
      .toEqual([{ at: 'DEPLOY', kind: 'getResource', target: 'x', result: null }]);
  });

  it('gives a call a result or an error, and not both', () => {
    const call = { at: 1, kind: 'getResource', target: 'x' };

    expect(problems({ calls: [call] })).toEqual(['calls.0']);
    expect(problems({ calls: [{ ...call, result: 'a', error: 'b' }] })).toEqual(['calls.0']);
    expect(problems({ calls: [{ ...call, error: 'b' }] })).toEqual([]);
  });

  it('gives a destination one answer, with an error only when it failed', () => {
    const sent = { metaDataId: 1, status: 'SENT' };

    expect(problems({ answers: [sent, sent] })).toEqual(['answers']);
    expect(problems({ answers: [{ ...sent, error: 'no' }] })).toEqual(['answers.0']);
    expect(problems({ answers: [{ ...sent, statusCode: 201, headers: { location: '/7', 'set-cookie': ['a', 'b'] } }] })).toEqual([]);
    expect(problems({ answers: [{ metaDataId: 1, status: 'ERROR', error: 'no', statusCode: 500 }] })).toEqual(['answers.0']);
    expect(problems({ answers: [{ metaDataId: 1, status: 'ERROR', error: 'no', final: true }] })).toEqual([]);
    expect(problems({ answers: [{ metaDataId: 0, status: 'SENT' }] })).toEqual(['answers.0.metaDataId']);
  });
});
