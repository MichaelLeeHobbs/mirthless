import { describe, expect, it } from 'vitest';
import { channelTestCaseSchema, MAX_TEST_CALLS, type ChannelTestCaseInput, type ChannelTestResult } from '@galvanigraph/core-models';
import { channelDetail, type DetailFields } from '../../../test/channel-detail.js';
import { bundleOf } from '../../../test/deployment-bundle.js';
import { caseJob, configurationNotGiven } from '../case-job.js';
import { runCase, type ReplayOf } from '../run-case.js';

const TIME = '2026-12-24T08:30:00.000Z';

type Case = Partial<ChannelTestCaseInput>;

async function run(fields: DetailFields, given: Case = {}, globalScripts: Readonly<Record<string, string>> = {}, replayOf?: ReplayOf): Promise<ChannelTestResult> {
  const parsed = channelTestCaseSchema.parse({ input: 'hello', time: TIME, ...given });
  const job = await caseJob(bundleOf(channelDetail(fields), { globalScripts }), parsed, []);
  return runCase(replayOf === undefined ? job : { ...job, replayOf });
}

describe('A message through a whole channel', () => {
  it('is transformed and handed to each destination, and each partner answers as the case says', async () => {
    const result = await run({
      source: { transformer: "msg = msg + ' there'; $c('name', 'Avery');" },
      destinations: [
        { name: 'Lab', transformer: "msg = msg + ', lab';" },
        { name: 'Web', connectorType: 'HTTP', properties: { url: 'https://example.test/${name}/${gone}', method: 'POST' } },
      ],
    }, { answers: [{ metaDataId: 1, status: 'SENT', content: 'lab has it' }, { metaDataId: 2, status: 'ERROR', content: 'no', error: 'HTTP 500' }] });

    expect(result).toMatchObject({
      outcome: 'ERROR',
      reply: { status: 'ERROR', response: 'lab has it', queued: false },
      destinations: [
        { metaDataId: 1, name: 'Lab', status: 'SENT', content: 'hello there, lab', response: 'lab has it', error: null },
        { metaDataId: 2, name: 'Web', status: 'ERROR', content: 'hello there', variables: { name: 'Avery', gone: null }, response: 'no', error: 'HTTP 500' },
      ],
      missing: { calls: [], answers: [], configuration: [] },
    });
  });

  it('that the source filter refuses reaches no destination', async () => {
    const result = await run({ source: { filter: "return msg !== 'hello';" }, destinations: [{}] });

    expect(result).toMatchObject({ outcome: 'FILTERED', reply: { status: 'FILTERED' }, destinations: [{ status: 'NOT_ROUTED', content: null }] });
  });

  it('fails with the text of the script that failed', async () => {
    const result = await run({ source: { transformer: "throw new Error('no such patient');" }, destinations: [{}] });

    expect(result).toMatchObject({ outcome: 'ERROR', error: expect.stringContaining('no such patient') as string, reply: { status: 'ERROR' }, destinations: [{ status: 'NOT_ROUTED' }] });
  });

  it('runs the script of a JavaScript destination', async () => {
    const result = await run({ destinations: [{ connectorType: 'JAVASCRIPT', properties: { script: "logger.info('ran'); return 'made ' + msg;" } }] });

    expect(result.destinations).toMatchObject([{ status: 'SENT', response: 'made hello' }]);
    expect(result.logs).toEqual([{ at: 1, script: 'JavaScript destination', level: 'INFO', text: 'ran' }]);
  });

  it('counts a queued destination as queued for the sender, and then sends it once', async () => {
    const result = await run({
      destinations: [{ queueMode: 'ALWAYS', transformer: "$co('mrn', '7');", responseTransformer: "return msg + ' for ' + $co('mrn');" }],
    }, { answers: [{ metaDataId: 1, status: 'SENT', content: 'taken' }] });

    expect(result).toMatchObject({ outcome: 'PROCESSED', reply: { status: 'PROCESSED', queued: true }, destinations: [{ status: 'SENT', response: 'taken for 7' }] });
  });

  it('gives the scripts the HTTP status and headers of an answer', async () => {
    const result = await run({ destinations: [{ name: 'Lab', responseTransformer: "const { statusCode, headers } = responseMap['Lab']; return statusCode + ' ' + headers.location;" }] }, {
      answers: [{ metaDataId: 1, status: 'SENT', statusCode: 201, headers: { location: '/orders/7' } }],
    });
    expect(result.destinations).toMatchObject([{ status: 'SENT', response: '201 /orders/7' }]);
  });

  it('says what the settings of the source name, which it makes its answer of', async () => {
    const source = { transformer: "$c('code', 201);" };
    const sourceConnectorProperties = { responseStatusCode: '${code}', responseHeaders: { 'X-Note': '${gone}' } };
    expect((await run({ channel: { sourceConnectorProperties }, source, destinations: [{}] })).reply).toEqual({ status: 'PROCESSED', response: null, queued: false, variables: { code: 201 } });
    expect((await run({ channel: { sourceConnectorProperties, responseMode: 'AUTO_BEFORE' }, source, destinations: [{}] })).reply).not.toHaveProperty('variables');
  });

  it('has the ids of the message that is replayed', async () => {
    const result = await run({ destinations: [{ connectorType: 'JAVASCRIPT', properties: { script: "return connectorMessage.messageId + ' ' + connectorMessage.correlationId;" } }] }, {}, {}, { messageId: 41, correlationId: 'corr' });
    expect(result.destinations[0]).toMatchObject({ response: '41 corr', error: null });
  });

  it('leaves a send that failed on the queue, as its partner may come back', async () => {
    const refusal = { metaDataId: 1, status: 'ERROR', error: 'down' } as const;

    expect((await run({ destinations: [{ queueMode: 'ON_FAILURE' }] }, { answers: [refusal] })).destinations).toMatchObject([{ status: 'QUEUED', error: 'down' }]);
    expect((await run({ destinations: [{ queueMode: 'ON_FAILURE' }] }, { answers: [{ ...refusal, final: true }] })).destinations).toMatchObject([{ status: 'ERROR', error: 'down' }]);
  });

  it('gives the sender of a channel that answers on receipt the receipt, whatever comes after', async () => {
    const result = await run({ channel: { responseMode: 'AUTO_BEFORE' }, source: { transformer: "throw new Error('bad');" }, destinations: [{}] });

    expect(result).toMatchObject({ outcome: 'ERROR', reply: { status: 'PROCESSED', response: null, queued: true } });
  });

  it('fails for text that the message store cannot hold', async () => {
    expect(await run({ destinations: [{}] }, { input: 'a\u0000b' })).toMatchObject({ outcome: 'ERROR', reply: null });
    expect(await run({ channel: { encryptData: true }, destinations: [{}] }, { input: 'a\u0000b' })).toMatchObject({ outcome: 'PROCESSED' });
    // Kept for people to read, and shown as the message browser shows it.
    expect((await run({ destinations: [{}] }, { answers: [{ metaDataId: 1, status: 'SENT', content: 'a\u0000b' }] })).destinations).toMatchObject([{ response: 'a\u2400b' }]);
  });
});

describe('What a script asks for', () => {
  const ASKS = "const r = await httpFetch('https://api.test/p/1'); msg = msg + ' ' + r.body;";
  const FETCHED = { kind: 'httpFetch', target: 'GET https://api.test/p/1' } as const;

  it('is answered from the case, by the connector that asks', async () => {
    const result = await run({ destinations: [{ transformer: ASKS }, { transformer: ASKS }] }, {
      calls: [{ at: 2, ...FETCHED, result: { status: 200, body: 'two' } }, { at: 1, ...FETCHED, result: { status: 200, body: 'one' } }],
    });

    expect(result.destinations).toMatchObject([{ content: 'hello one' }, { content: 'hello two' }]);
    expect(result.calls).toEqual([{ at: 1, ...FETCHED, passed: {} }, { at: 2, ...FETCHED, passed: {} }]);
    expect(result.missing.calls).toEqual([]);
  });

  it('fails in the script when the case has no answer, or gives an error', async () => {
    const result = await run({ destinations: [{ transformer: ASKS }, { transformer: ASKS }] }, { calls: [{ at: 1, ...FETCHED, error: 'connect ETIMEDOUT' }] });

    expect(result.destinations).toMatchObject([
      { status: 'ERROR', error: expect.stringContaining('connect ETIMEDOUT') as string },
      { status: 'ERROR', error: expect.stringContaining('no answer for httpFetch GET https://api.test/p/1') as string },
    ]);
    expect(result.missing.calls).toEqual([{ at: 2, ...FETCHED }]);
  });

  it('is refused for an address that a deployed script could not reach either', async () => {
    const result = await run({ source: { transformer: "await httpFetch('http://127.0.0.1/');" } });

    expect(result).toMatchObject({ outcome: 'ERROR', error: expect.stringContaining('SSRF blocked') as string, calls: [] });
  });

  it('is refused as the server refuses it', async () => {
    const result = await run({ source: { transformer: "await getCollection('orders').find({ mrn: '1' }, { limit: 100000 });" } }, { calls: [{ at: 0, kind: 'collectionFind', target: 'orders', result: [] }] });

    expect(result).toMatchObject({ outcome: 'ERROR', error: expect.stringContaining('limit') as string, calls: [] });
  });

  it('makes the test not run when it is more than a test allows, also when the script catches that', async () => {
    // Side by side: one after the other, so many calls take longer than a script may.
    const asks = `await Promise.allSettled(Array.from({ length: ${String(MAX_TEST_CALLS + 1)} }, () => getResource('codes')));`;
    const result = await run({ source: { transformer: asks } }, { calls: [{ at: 0, kind: 'getResource', target: 'codes', result: 'A' }] });

    expect(result).toMatchObject({ outcome: 'NOT_RUN', error: `The scripts made more than the ${String(MAX_TEST_CALLS)} calls a test allows.` });
  });

  it('is answered with a resource each time it is read, and with each other answer once', async () => {
    const result = await run({
      source: { transformer: "await getResource('codes'); await getResource('codes'); await dbQuery('lis', 'select 1'); await dbQuery('lis', 'select 1');" },
    }, { calls: [{ at: 0, kind: 'getResource', target: 'codes', result: 'A' }, { at: 0, kind: 'dbQuery', target: 'lis', result: [{ a: 1 }] }] });

    expect(result.missing.calls).toEqual([{ at: 0, kind: 'dbQuery', target: 'lis' }]);
    expect(result.calls.map((c) => c.kind)).toEqual(['getResource', 'getResource', 'dbQuery', 'dbQuery']);
  });
});

describe('The maps of a test', () => {
  it('are what the deploy scripts put there, and over that what the case gives', async () => {
    const result = await run({
      scripts: { DEPLOY: "$gc('a', 'deploy'); $gc('b', 'deploy'); $g('found', $g('site')); $g('site', 'deploy');" },
      source: { transformer: "msg = [$gc('a'), $gc('b'), $g('found'), $g('site'), $g('all'), $cfg('lab.host')].join();" },
      destinations: [{}],
    }, { maps: { globalChannel: { b: 'case' }, global: { site: 'east' }, configuration: { 'lab.host': 'h1' } } }, { deploy: "$g('all', 'every');" });

    expect(result.destinations).toMatchObject([{ content: 'deploy,case,east,east,every,h1' }]);
  });

  it('of the server are as the deploy scripts leave them, for a message that is replayed', async () => {
    const result = await run({
      scripts: { DEPLOY: "$g('table', 'new'); $g('seen', $g('live'));" }, destinations: [{ transformer: "msg = [$g('table'), $g('seen')].join();" }],
    }, { maps: { global: { table: 'old', live: 'yes' } } }, {}, { messageId: 41, correlationId: 'corr' });
    expect(result.destinations[0]!.content).toBe('new,yes');
  });

  it('are not reached when a deploy script fails', async () => {
    const result = await run({ scripts: { DEPLOY: "throw new Error('no table');" }, destinations: [{}] });

    expect(result).toMatchObject({ outcome: 'NOT_RUN', error: 'The deploy script failed: Error: no table', reply: null });
  });
});

describe('The same case', () => {
  const MAKES = "msg = [new Date().toISOString(), newUUID(), Math.random()].join();";

  it('gives the same result each time, at its own time', async () => {
    const channel = { destinations: [{ transformer: MAKES }, { transformer: MAKES }] };
    const [first, second] = [await run(channel), await run(channel)];

    expect({ ...first, durationMs: 0 }).toEqual({ ...second, durationMs: 0 });
    const [one, two] = first.destinations.map((d) => d.content!.split(','));
    expect([one![0], two![0]]).toEqual([TIME, TIME]);
    expect(one![1]).not.toBe(two![1]);
  });
});

describe('What the case does not give', () => {
  it('is the answer of each partner that was sent to', async () => {
    const result = await run({
      channel: { responseMode: 'NONE' },
      destinations: [{}, { filter: 'return false;' }, { enabled: false }, { queueMode: 'ALWAYS' }, {}, { connectorType: 'JAVASCRIPT', properties: { script: 'return msg;' } }],
    }, { answers: [{ metaDataId: 5, status: 'SENT' }] });

    expect(result.missing.answers).toEqual([1, 4]);
  });

  it('is said of a destination whose settings cannot be read', async () => {
    const result = await run({ destinations: [{ connectorType: 'HTTP', properties: { url: 'https://example.test/${gone}', method: 'POST', responseTimeout: '${net.timeout}' } }] });

    expect(result.destinations).toMatchObject([{ status: 'SENT', variables: null }]);
  });

  it('is an entry of the configuration map that the channel names', () => {
    const bundle = bundleOf(channelDetail({
      channel: { sourceConnectorProperties: { host: '${mllp.port}' } },
      source: { transformer: "msg = $cfg('lab.code');" },
      destinations: [{ properties: { host: '${host}' } }],
    }));
    const entries = [{ category: 'lab', name: 'code' }, { category: 'net', name: 'host' }, { category: 'mllp', name: 'port' }, { category: 'other', name: 'x' }];
    const given = channelTestCaseSchema.parse({ input: '', time: TIME, maps: { configuration: { 'lab.code': 'A' } } });

    expect(configurationNotGiven(bundle, given, entries)).toEqual(['net.host']);
  });
});

describe('A script that a test stops', () => {
  it('makes the test not run when the channel gives it longer', async () => {
    const result = await run({ channel: { scriptTimeoutSeconds: 30 }, source: { transformer: 'while (true) {}' } });

    expect(result).toMatchObject({ outcome: 'NOT_RUN', error: expect.stringContaining('took longer than the 5 s') as string });
  });
});
