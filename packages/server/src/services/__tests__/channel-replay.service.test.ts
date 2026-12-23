import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelReplay, ChannelTestResult, ReplayInput, TestedDestination } from '@galvanigraph/core-models';
import { channelDetail, type DetailFields } from '../../../test/channel-detail.js';
import { bundleOf } from '../../../test/deployment-bundle.js';
import type { CaseJob } from '../../channel-test/run-case.js';
import { ServiceError } from '../../lib/service-error.js';

const records = { loadSaved: vi.fn(), listRecorded: vi.fn() };
const configuration = vi.fn();
const globalMap = vi.fn();
const getMessageDetail = vi.fn();
const runCaseInProcess = vi.fn<(job: CaseJob) => Promise<ChannelTestResult>>();
const turn = vi.fn();
const rows = vi.fn();
const chain = { from: () => chain, where: () => chain, orderBy: () => chain, limit: rows };

vi.mock('../../lib/db.js', () => ({ db: { select: () => chain } }));
vi.mock('../deployment-record.service.js', () => ({ DeploymentRecordService: records }));
vi.mock('../config-map.service.js', () => ({ ConfigMapService: { list: configuration } }));
vi.mock('../global-map.service.js', () => ({ GlobalMapService: { list: globalMap } }));
vi.mock('../message-query.service.js', () => ({ MessageQueryService: { getMessageDetail } }));
vi.mock('../../lib/test-turn.js', async (original) => ({ ...await original<typeof import('../../lib/test-turn.js')>(), inTestTurn: turn }));
vi.mock('../../channel-test/case-process.js', () => ({ runCaseInProcess }));

const { ChannelReplayService } = await import('../channel-replay.service.js');

const CHANNEL_ID = '00000000-0000-4000-8000-000000000001';
const ALL = { configuration: true, globalMap: true };
const NOTHING_MISSING = { calls: [], answers: [], configuration: [] };
const SENT: TestedDestination = { metaDataId: 1, name: 'Lab', status: 'SENT', content: 'a', variables: {}, response: 'ACK', error: null };
const RAN: ChannelTestResult = {
  outcome: 'PROCESSED', error: null, reply: null, destinations: [SENT], metadata: {}, calls: [], logs: [], missing: NOTHING_MISSING, timeZone: 'UTC', durationMs: 5,
};

const ok = <T>(value: T): { readonly ok: true; readonly value: T; readonly error: null } => ({ ok: true, value, error: null });
const failed = (code: 'NOT_FOUND' | 'CONFLICT'): object => ({ ok: false, value: null, error: new ServiceError(code, 'no') });

function versions(deployed: DetailFields, saved: DetailFields = deployed): void {
  records.listRecorded.mockResolvedValue(ok(new Map([[CHANNEL_ID, { kind: 'deployed', bundle: bundleOf(channelDetail({ ...deployed, channel: { name: 'Deployed', ...deployed.channel } })) }]])));
  records.loadSaved.mockResolvedValue(ok(bundleOf(channelDetail({ ...saved, channel: { name: 'Saved', revision: 2, ...saved.channel } }))));
}

/** What each version gives, whatever the message. */
function gives(deployed: Partial<ChannelTestResult>, saved: Partial<ChannelTestResult>): void {
  runCaseInProcess.mockImplementation((job) => Promise.resolve({ ...RAN, ...(job.channel.name === 'Deployed' ? deployed : saved) }));
}

const replay = async (input: ReplayInput = { messageIds: [7] }, reads = ALL): Promise<ChannelReplay> => {
  const result = await ChannelReplayService.replay(CHANNEL_ID, input, reads, new AbortController().signal);
  if (!result.ok) throw result.error;
  return result.value;
};

beforeEach(() => {
  vi.resetAllMocks();
  versions({ destinations: [{}] });
  configuration.mockResolvedValue(ok([{ category: 'lab', name: 'code', value: 'N7' }, { category: 'lab', name: 'unset', value: null }]));
  globalMap.mockResolvedValue(ok([{ key: 'table', value: '{"a":1}', isJson: true, updatedAt: new Date() }]));
  getMessageDetail.mockImplementation((_channel: string, messageId: number) => Promise.resolve(ok({
    messageId, correlationId: 'corr', receivedAt: '2026-12-01T10:00:00.000Z', processed: true, processedAt: null, serverId: null,
    connectors: [
      { metaDataId: 0, status: 'TRANSFORMED', content: { raw: 'NGUYEN', sourceMap: '{}' } },
      { metaDataId: 1, status: 'SENT', content: { sent: 'a', response: 'ACK' } },
    ],
  })));
  runCaseInProcess.mockResolvedValue(RAN);
  turn.mockImplementation((_signal: AbortSignal, run: () => Promise<unknown>) => run());
});

describe('A replay of stored messages', () => {
  it('runs each through both versions, with the live maps and as the message it was', async () => {
    expect(await replay({ messageIds: [7, 9, 7] })).toEqual({
      deployedRevision: 1, savedRevision: 2, settingsChanged: [],
      messages: [7, 9].map((messageId) => ({ messageId, receivedAt: '2026-12-01T10:00:00.000Z', verdict: 'SAME', reasons: [], differences: [], asStored: true, durationMs: 10 })),
    });
    const jobs = runCaseInProcess.mock.calls.map(([job]) => job);
    expect(jobs.map((job) => [job.channel.name, job.replayOf])).toEqual([7, 7, 9, 9].map((messageId, i) => [i % 2 === 0 ? 'Deployed' : 'Saved', { messageId, correlationId: 'corr' }]));
    expect(jobs[0]!.case.maps).toEqual({ configuration: { 'lab.code': 'N7' }, global: { table: { a: 1 } }, globalChannel: {} });
  });

  it('says where the saved version gives something else, without what it is', async () => {
    gives({}, { destinations: [{ ...SENT, content: 'NGUYEN' }] });

    const { messages } = await replay();

    expect(messages).toMatchObject([{ verdict: 'DIFFERS', reasons: [], differences: [{ metaDataId: 1, what: 'content' }], asStored: true }]);
    expect(JSON.stringify(messages)).not.toContain('NGUYEN');
  });

  it('says when the deployed version does not give what is stored', async () => {
    gives({ destinations: [{ ...SENT, content: 'b' }] }, { destinations: [{ ...SENT, content: 'b' }] });
    expect((await replay()).messages).toMatchObject([{ verdict: 'SAME', asStored: false }]);
  });

  it.each<[string, Partial<ChannelTestResult>, readonly string[]]>([
    ['a call without an answer', { missing: { ...NOTHING_MISSING, calls: [{ at: 0, kind: 'dbQuery', target: 'x' }] } }, ['CALL']],
    ['a destination without an answer', { missing: { ...NOTHING_MISSING, answers: [1] } }, ['ANSWER']],
    ['settings that cannot be read', { destinations: [{ ...SENT, variables: null }] }, ['SETTINGS']],
    ['a run that was stopped', { outcome: 'NOT_RUN', error: 'It took too long' }, ['STOPPED']],
  ])('says neither that it is the same nor that it is as stored after %s', async (_what, both, reasons) => {
    gives(both, both);
    expect((await replay()).messages).toMatchObject([{ verdict: 'NOT_COMPARABLE', reasons, differences: [], asStored: null }]);
  });

  it.each<[string, DetailFields, boolean]>([
    ['counts in it', { source: { transformer: "$gc('n', ($gc('n') || 0) + 1);" } }, false],
    ['reads an entry that no deploy script fills', { source: { transformer: "if ($gc('last')) throw new Error('twice');" } }, false],
    ['reads an entry by a name that it puts together', { scripts: { DEPLOY: "$gc('lab', 1);" }, source: { transformer: "msg = $gc('la' + 'b');" } }, false],
    ['reads what a deploy script fills', { scripts: { DEPLOY: "$gc('lab', 1);" }, source: { transformer: `msg = $gc('lab') + globalChannelMap.get("lab");` } }, true],
    ['only empties it at the end', { scripts: { UNDEPLOY: 'globalChannelMap.clear();' } }, true],
  ])('knows the global channel map only from the deploy scripts: a channel that %s', async (_what, fields, isKnown) => {
    versions({ destinations: [{}] }, { destinations: [{}], ...fields });
    expect((await replay()).messages).toMatchObject([isKnown ? { verdict: 'SAME', reasons: [] } : { verdict: 'NOT_COMPARABLE', reasons: ['GLOBAL_CHANNEL_MAP'] }]);
  });

  it('takes a refusal for the last word only where a queue gave up on it', async () => {
    getMessageDetail.mockResolvedValue(ok({
      messageId: 7, correlationId: 'corr', receivedAt: '2026-12-01T10:00:00.000Z', processed: true, processedAt: null, serverId: null,
      connectors: [
        { metaDataId: 0, status: 'TRANSFORMED', content: { raw: 'x', sourceMap: '{}' } },
        ...[1, 2].map((metaDataId) => ({ metaDataId, status: 'ERROR', content: { sent: 'a', error: 'refused' } })),
      ],
    }));
    versions({ destinations: [{}, { queueMode: 'ON_FAILURE' }] }, { destinations: [{ queueMode: 'ON_FAILURE' }, { queueMode: 'ON_FAILURE' }] });
    expect((await replay()).settingsChanged).toEqual([1]);
    expect(runCaseInProcess.mock.calls[0]![0].case.answers).toMatchObject([{ metaDataId: 1, final: false }, { metaDataId: 2, final: true }]);
  });

  it('does not call a difference what a stopped run did not get to', async () => {
    gives({}, { outcome: 'NOT_RUN', destinations: [] });
    expect((await replay()).messages).toMatchObject([{ verdict: 'NOT_COMPARABLE', reasons: ['STOPPED'], differences: [] }]);
  });

  it('does not say that it is the same for a caller who may not read a map', async () => {
    versions({ destinations: [{ transformer: "msg = $cfg('lab.code');" }] });

    expect((await replay(undefined, { configuration: false, globalMap: false })).messages).toMatchObject([{ verdict: 'NOT_COMPARABLE', reasons: ['CONFIGURATION', 'GLOBAL_MAP'] }]);
    expect(runCaseInProcess.mock.calls[0]![0].case.maps).toEqual({ configuration: {}, global: {}, globalChannel: {} });

    // A name that a script puts together.
    versions({ destinations: [{ transformer: "msg = $cfg('lab.' + msg);" }] });
    expect((await replay(undefined, { configuration: false, globalMap: true })).messages).toMatchObject([{ verdict: 'NOT_COMPARABLE', reasons: ['CONFIGURATION'] }]);

    globalMap.mockResolvedValue(ok([]));
    expect((await replay(undefined, { configuration: true, globalMap: false })).messages).toMatchObject([{ verdict: 'SAME' }]);
  });

  it('cannot give an entry of the configuration map that has no value', async () => {
    versions({ destinations: [{ transformer: "msg = $cfg('lab.unset');" }] });
    expect((await replay()).messages).toMatchObject([{ verdict: 'NOT_COMPARABLE', reasons: ['CONFIGURATION'] }]);
  });

  it('does not say that it is the same when a script may read the status of an HTTP answer, which is not stored', async () => {
    const reads = { responseTransformer: "return $r('Lab').statusCode;" };
    versions({ destinations: [{ connectorType: 'HTTP', properties: { url: 'https://x.test' } }] }, { destinations: [{ connectorType: 'HTTP', properties: { url: 'https://x.test' }, ...reads }] });
    expect((await replay()).messages).toMatchObject([{ verdict: 'NOT_COMPARABLE', reasons: ['ANSWER_STATUS'] }]);
    versions({ destinations: [reads] });
    expect((await replay()).messages).toMatchObject([{ verdict: 'SAME' }]);
  });

  it('names the connectors whose settings changed, which no run shows', async () => {
    versions(
      { channel: { sourceConnectorProperties: { port: 1 } }, destinations: [{ properties: { host: 'a', port: 2 } }, { properties: { host: 'a' } }] },
      { channel: { sourceConnectorProperties: { port: 3 } }, destinations: [{ properties: { port: 2, host: 'a' } }, { properties: { host: 'b' } }, {}] },
    );
    expect((await replay()).settingsChanged).toEqual([0, 2]);
  });

  it('says why a message was not run, and goes on with the next', async () => {
    getMessageDetail.mockResolvedValueOnce(failed('NOT_FOUND'));
    expect((await replay({ messageIds: [6, 7] })).messages).toMatchObject([{ messageId: 6, receivedAt: null, verdict: 'NOT_COMPARABLE', reasons: ['GONE'] }, { messageId: 7, verdict: 'SAME' }]);
  });

  it('leaves the messages that it does not get to for another request', async () => {
    turn.mockImplementationOnce((_signal: AbortSignal, run: () => Promise<unknown>) => run()).mockRejectedValueOnce(new ServiceError('CONFLICT', 'busy'));
    expect((await replay({ messageIds: [6, 7] })).messages).toMatchObject([{ messageId: 6, verdict: 'NOT_RUN' }, { messageId: 7, verdict: 'SAME' }]);

    const gone = await ChannelReplayService.replay(CHANNEL_ID, { messageIds: [6] }, ALL, AbortSignal.abort());
    expect(gone).toMatchObject({ value: { messages: [{ messageId: 6, receivedAt: null, verdict: 'NOT_RUN' }] } });
  });

  it('takes the newest messages when it is asked for the last', async () => {
    rows.mockResolvedValue([{ id: 9 }, { id: 7 }]);
    expect((await replay({ last: 2 })).messages.map((m) => m.messageId)).toEqual([9, 7]);
    expect(rows).toHaveBeenCalledWith(2);
  });

  it('is refused for a channel that is not deployed, and fails when a message cannot be read', async () => {
    getMessageDetail.mockResolvedValue(failed('CONFLICT'));
    await expect(replay()).rejects.toMatchObject({ code: 'CONFLICT' });
    records.listRecorded.mockResolvedValue(ok(new Map()));
    await expect(replay()).rejects.toThrow('it is not deployed');
  });
});

describe('A replay of one message', () => {
  const one = (): ReturnType<typeof ChannelReplayService.replayOne> => ChannelReplayService.replayOne(CHANNEL_ID, 7, ALL, new AbortController().signal);

  it('gives what each version made of it', async () => {
    gives({}, { destinations: [{ ...SENT, content: 'b' }] });
    expect(await one()).toMatchObject({ value: {
      savedRevision: 2, message: { messageId: 7, verdict: 'DIFFERS' }, differences: [{ metaDataId: 1, what: 'content', expected: 'a', actual: 'b' }],
      deployed: { destinations: [{ content: 'a' }] }, saved: { destinations: [{ content: 'b' }] },
    } });
  });

  it('is not found when the message is gone', async () => {
    getMessageDetail.mockResolvedValue(failed('NOT_FOUND'));
    expect(await one()).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});
