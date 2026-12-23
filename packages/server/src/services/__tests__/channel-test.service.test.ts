import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runChannelTestSchema, type ChannelTestResult } from '@galvanigraph/core-models';
import { channelDetail } from '../../../test/channel-detail.js';
import { bundleOf } from '../../../test/deployment-bundle.js';

const records = { loadSaved: vi.fn(), listRecorded: vi.fn() };
const listConfiguration = vi.fn();
const recordOrRefuse = vi.fn();
const runCaseInProcess = vi.fn();

vi.mock('../deployment-record.service.js', () => ({ DeploymentRecordService: records }));
vi.mock('../config-map.service.js', () => ({ ConfigMapService: { list: listConfiguration } }));
vi.mock('../audit.service.js', () => ({ AuditService: { recordOrRefuse } }));
vi.mock('../../channel-test/case-process.js', () => ({ runCaseInProcess }));

const { ChannelTestService } = await import('../channel-test.service.js');

const CHANNEL_ID = '00000000-0000-4000-8000-000000000001';
const NGUYEN = 'PID|1||4821193^^^HOSP^MR||NGUYEN^AVERY';
const RAN: ChannelTestResult = {
  outcome: 'PROCESSED', error: null, reply: null, destinations: [], metadata: {}, calls: [], logs: [],
  missing: { calls: [], answers: [1], configuration: [] }, timeZone: 'UTC', durationMs: 1,
};

function ok<T>(value: T): { readonly ok: true; readonly value: T; readonly error: null } {
  return { ok: true, value, error: null };
}

const run = (version: 'SAVED' | 'DEPLOYED' = 'SAVED'): ReturnType<typeof ChannelTestService.run> => ChannelTestService.run(
  CHANNEL_ID, runChannelTestSchema.parse({ version, case: { input: NGUYEN, time: '2026-12-24T08:30:00Z' } }), { userId: 'u1', ipAddress: null }, new AbortController().signal,
);

beforeEach(() => {
  vi.resetAllMocks();
  records.loadSaved.mockResolvedValue(ok(bundleOf(channelDetail({ source: { transformer: "msg = $cfg('lab.code');" } }))));
  records.listRecorded.mockResolvedValue(ok(new Map()));
  listConfiguration.mockResolvedValue(ok([{ category: 'lab', name: 'code', value: 'secret-code' }]));
  recordOrRefuse.mockResolvedValue(ok(1));
  runCaseInProcess.mockResolvedValue(RAN);
});

describe('A test of a channel', () => {
  it('is recorded without what it held, and names the settings that the case leaves out', async () => {
    const result = await run();

    expect(result).toMatchObject({ ok: true, value: { outcome: 'PROCESSED', missing: { answers: [1], configuration: ['lab.code'] } } });
    expect(recordOrRefuse).toHaveBeenCalledWith(expect.objectContaining({
      action: 'CHANNEL_TEST_RUN', outcome: 'SUCCESS', userId: 'u1', channelId: CHANNEL_ID,
      attributes: { version: 'SAVED', cases: 1, outcome: 'PROCESSED', destinations: 0, missing: 2 },
    }));
    expect(JSON.stringify([recordOrRefuse.mock.calls, result, runCaseInProcess.mock.calls])).not.toContain('secret-code');
    expect(JSON.stringify(recordOrRefuse.mock.calls)).not.toContain('NGUYEN');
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
