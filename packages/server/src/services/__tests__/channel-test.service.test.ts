import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runTestCasesSchema, tryTestCaseSchema, type ChannelTestResult, type TryTestCaseInput } from '@galvanigraph/core-models';
import { channelDetail } from '../../../test/channel-detail.js';
import { bundleOf } from '../../../test/deployment-bundle.js';

const records = { loadSaved: vi.fn(), listRecorded: vi.fn() };
const listConfiguration = vi.fn();
const recordOrRefuse = vi.fn();
const runCaseInProcess = vi.fn();
const listWhole = vi.fn();
const turn = vi.fn();

vi.mock('../deployment-record.service.js', () => ({ DeploymentRecordService: records }));
vi.mock('../config-map.service.js', () => ({ ConfigMapService: { list: listConfiguration } }));
vi.mock('../audit.service.js', () => ({ AuditService: { recordOrRefuse } }));
vi.mock('../channel-test-case.service.js', () => ({ ChannelTestCaseService: { listWhole } }));
vi.mock('../../lib/test-turn.js', async (original) => ({ ...await original<typeof import('../../lib/test-turn.js')>(), inTestTurn: turn }));
vi.mock('../../channel-test/case-process.js', () => ({ runCaseInProcess }));

const { ChannelTestService } = await import('../channel-test.service.js');
const { ServiceError } = await import('../../lib/service-error.js');

const CHANNEL_ID = '00000000-0000-4000-8000-000000000001';
const NGUYEN = 'PID|1||4821193^^^HOSP^MR||NGUYEN^AVERY';
const RAN: ChannelTestResult = {
  outcome: 'PROCESSED', error: null, reply: null, destinations: [], metadata: {}, calls: [], logs: [],
  missing: { calls: [], answers: [1], configuration: [] }, timeZone: 'UTC', durationMs: 1,
};

function ok<T>(value: T): { readonly ok: true; readonly value: T; readonly error: null } {
  return { ok: true, value, error: null };
}

const CASE = { input: NGUYEN, time: '2026-12-24T08:30:00Z' };
const CALLER = { userId: 'u1', ipAddress: null };
const run = (version: 'SAVED' | 'DEPLOYED' = 'SAVED', expected?: TryTestCaseInput['expected']): ReturnType<typeof ChannelTestService.try> =>
  ChannelTestService.try(CHANNEL_ID, tryTestCaseSchema.parse({ version, case: CASE, expected }), CALLER, new AbortController().signal);

beforeEach(() => {
  vi.resetAllMocks();
  records.loadSaved.mockResolvedValue(ok(bundleOf(channelDetail({ source: { transformer: "msg = $cfg('lab.code');" } }))));
  records.listRecorded.mockResolvedValue(ok(new Map()));
  listConfiguration.mockResolvedValue(ok([{ category: 'lab', name: 'code', value: 'secret-code' }]));
  recordOrRefuse.mockResolvedValue(ok(1));
  runCaseInProcess.mockResolvedValue(RAN);
  turn.mockImplementation((_signal: AbortSignal, ran: () => Promise<unknown>) => ran());
});

describe('A test of a channel', () => {
  it('is recorded without what it held, and names the settings that the case leaves out', async () => {
    const result = await run();

    expect(result).toMatchObject({ ok: true, value: { verdict: null, differences: [], result: { outcome: 'PROCESSED', missing: { answers: [1], configuration: ['lab.code'] } } } });
    expect(recordOrRefuse).toHaveBeenCalledWith(expect.objectContaining({
      action: 'CHANNEL_TEST_RUN', outcome: 'SUCCESS', userId: 'u1', channelId: CHANNEL_ID,
      attributes: { version: 'SAVED', cases: 1, outcome: 'PROCESSED', destinations: 0, missing: 2 },
    }));
    expect(JSON.stringify([recordOrRefuse.mock.calls, result, runCaseInProcess.mock.calls])).not.toContain('secret-code');
    expect(JSON.stringify(recordOrRefuse.mock.calls)).not.toContain('NGUYEN');
  });

  it('is judged by what the case expects', async () => {
    expect(await run('SAVED', { outcome: 'FILTERED' })).toMatchObject({ value: { verdict: 'FAILED', differences: [{ metaDataId: null, what: 'outcome', expected: 'FILTERED', actual: 'PROCESSED' }] } });
    expect(await run('SAVED', { outcome: 'PROCESSED' })).toMatchObject({ value: { verdict: 'INCOMPLETE', differences: [] } });
  });

  it('gives no result when it cannot be recorded', async () => {
    recordOrRefuse.mockResolvedValue({ ok: false, value: null, error: Object.assign(new Error('down'), { code: 'AUDIT_UNAVAILABLE' }) });

    expect(await run()).toMatchObject({ ok: false, error: { code: 'AUDIT_UNAVAILABLE' } });
  });

  it('runs the deployed version, and refuses one that there is not', async () => {
    expect(await run('DEPLOYED')).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringContaining('not deployed') as string } });

    records.listRecorded.mockResolvedValue(ok(new Map([[CHANNEL_ID, { kind: 'deployed', bundle: bundleOf(channelDetail({ channel: { name: 'As deployed' } })) }]])));
    expect(await run('DEPLOYED')).toMatchObject({ ok: true });
    expect(runCaseInProcess.mock.calls[0]?.[0]).toMatchObject({ channel: { name: 'As deployed' } });
    expect(records.loadSaved).not.toHaveBeenCalled();
  });

  it('is refused for a channel that cannot store what its queue sends', async () => {
    records.loadSaved.mockResolvedValue(ok(bundleOf(channelDetail({ channel: { messageStorageMode: 'RAW' }, destinations: [{ queueMode: 'ALWAYS' }] }))));

    expect(await run()).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(runCaseInProcess).not.toHaveBeenCalled();
  });
});

describe('A run of saved cases', () => {
  const IDS = ['a', 'b', 'c'].map((letter) => `${letter.repeat(8)}-0000-4000-8000-000000000001`);
  const COMPLETE = { ...RAN, missing: { calls: [], answers: [], configuration: [] } };
  const runSaved = (ids?: readonly string[], signal = new AbortController().signal): ReturnType<typeof ChannelTestService.runSaved> =>
    ChannelTestService.runSaved(CHANNEL_ID, runTestCasesSchema.parse({ ids }), CALLER, signal);

  beforeEach(() => {
    records.loadSaved.mockResolvedValue(ok(bundleOf(channelDetail({}))));
    runCaseInProcess.mockResolvedValue(COMPLETE);
    listWhole.mockResolvedValue(ok(['Admit', 'Discharge', 'Transfer'].map((name, i) => ({
      id: IDS[i], name, description: '', case: tryTestCaseSchema.parse({ case: CASE }).case, expected: { outcome: name === 'Discharge' ? 'FILTERED' : 'PROCESSED' },
    }))));
  });

  it('says of each whether it passed, and where it differs without what it held', async () => {
    const result = await runSaved();

    expect(result).toMatchObject({ value: { passed: false, cases: [
      { id: IDS[0], name: 'Admit', verdict: 'PASSED', differences: [] },
      { name: 'Discharge', verdict: 'FAILED', differences: [{ metaDataId: null, what: 'outcome' }] },
      { name: 'Transfer', verdict: 'PASSED' },
    ] } });
    expect(result.value?.cases[1]?.differences[0]).not.toHaveProperty('actual');
    expect(recordOrRefuse).toHaveBeenCalledTimes(1);
    expect(recordOrRefuse).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'SUCCESS', attributes: { version: 'SAVED', cases: 3, passed: 2, failed: 1, incomplete: 0, notRun: 0 } }));
  });

  it('is of the cases that are asked for, and passes when they do', async () => {
    expect(await runSaved([IDS[2]!, IDS[0]!])).toMatchObject({ value: { passed: true, cases: [{ name: 'Admit' }, { name: 'Transfer' }] } });
    expect(await runSaved(['dddddddd-0000-4000-8000-000000000001'])).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  it('does not pass when there is no case', async () => {
    listWhole.mockResolvedValue(ok([]));

    expect(await runSaved()).toMatchObject({ value: { passed: false, cases: [] } });
  });

  it('keeps the results it has when the server is too busy for the next case', async () => {
    turn.mockImplementationOnce((_signal: AbortSignal, ran: () => Promise<unknown>) => ran()).mockRejectedValueOnce(new ServiceError('CONFLICT', 'Other test runs are in progress'));

    expect(await runSaved()).toMatchObject({ value: { passed: false, cases: [{ verdict: 'PASSED' }, { verdict: 'NOT_RUN', error: 'Other test runs are in progress', differences: [] }, { verdict: 'PASSED' }] } });
  });

  it('cuts an error short, and only counts what is missing', async () => {
    runCaseInProcess.mockResolvedValue({ ...RAN, outcome: 'ERROR', error: 'x'.repeat(5_000) });

    const [first] = (await runSaved()).value!.cases;
    expect([first?.error?.length, first?.missing]).toEqual([1_000, 1]);
  });

  it('ends within its limit, also when a case is slow to start', async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
    runCaseInProcess.mockImplementation((_job: unknown, signal: AbortSignal) => {
      limit.abort();
      return Promise.resolve({ ...COMPLETE, outcome: signal.aborted ? 'NOT_RUN' : 'PROCESSED', error: 'nobody waits' });
    });

    expect(await runSaved()).toMatchObject({ value: { cases: [0, 1, 2].map(() => ({ verdict: 'NOT_RUN', error: expect.stringContaining('no time left') as string })) } });
    expect(runCaseInProcess).toHaveBeenCalledTimes(1);
    timeout.mockRestore();
  });

  it('starts no case that would end after a proxy has given up, or that nobody waits for', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    runCaseInProcess.mockImplementation(() => { now.mockReturnValue(35_000); return Promise.resolve(COMPLETE); });
    expect(await runSaved()).toMatchObject({ value: { cases: [{ verdict: 'PASSED' }, { verdict: 'NOT_RUN' }, { verdict: 'NOT_RUN' }] } });
    now.mockRestore();

    runCaseInProcess.mockClear();
    await runSaved(undefined, AbortSignal.abort());
    expect(runCaseInProcess).not.toHaveBeenCalled();
  });
});
