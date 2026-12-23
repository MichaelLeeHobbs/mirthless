import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReplayedMessage, TestCasesRun } from '@galvanigraph/core-models';
import { ServiceError } from '../../lib/service-error.js';

const runSaved = vi.fn();
const replay = vi.fn();
const recordReadOrRefuse = vi.fn();
const recordReadBestEffort = vi.fn();
vi.mock('../../services/channel-replay.service.js', () => ({ ChannelReplayService: { replay } }));
vi.mock('../../lib/audited-read.js', () => ({ recordReadBestEffort, recordReadOrRefuse }));
vi.mock('../../services/channel-test.service.js', () => ({ ChannelTestService: { runSaved } }));
vi.mock('../../services/channel-test-case.service.js', () => ({ ChannelTestCaseService: {} }));
vi.mock('../../lib/logger.js', () => ({ default: { error: vi.fn() } }));
const { ChannelTestController } = await import('../channel-test.controller.js');

interface Answer { status: number; type: string; body: unknown }

async function answerOf(handler: (req: Request, res: Response) => Promise<void>, request: object): Promise<Answer> {
  const answer: Answer = { status: 200, type: 'application/json', body: undefined };
  const res = {
    on: vi.fn(), off: vi.fn(), once: vi.fn(),
    status: (status: number) => { answer.status = status; return res; },
    type: (type: string) => { answer.type = type; return res; },
    send: (body: unknown) => { answer.body = body; return res; },
    json: (body: unknown) => { answer.body = body; return res; },
  };
  await handler({ params: { id: 'c1' }, query: {}, body: {}, headers: {}, ...request } as unknown as Request, res as unknown as Response);
  return answer;
}
const run = (format: 'json' | 'junit'): Promise<Answer> => answerOf(ChannelTestController.runSaved, { query: { format } });
const ran = (passed: boolean): { ok: true; value: TestCasesRun; error: null } => ({ ok: true, value: { channelName: 'ADT', passed, cases: [] }, error: null });

describe('a run of the saved test cases', () => {
  beforeEach(() => { runSaved.mockReset(); });

  it.each([[true, 200], [false, 422]])('as JUnit, passed %s, is answered %i with the report', async (passed, status) => {
    runSaved.mockResolvedValue(ran(passed));
    expect(await run('junit')).toEqual({ status, type: 'application/xml', body: expect.stringContaining('<testsuite name="ADT"') });
  });

  it('as JSON is answered 200 also when a case failed, with what came out', async () => {
    runSaved.mockResolvedValue(ran(false));
    expect(await run('json')).toEqual({ status: 200, type: 'application/json', body: { success: true, data: ran(false).value } });
  });

  it('that could not be made has the reason as JSON, also when a report was asked for', async () => {
    runSaved.mockResolvedValue({ ok: false, value: null, error: new ServiceError('CONFLICT', 'It is not deployed') });
    expect(await run('junit')).toMatchObject({ status: 409, body: { success: false, error: { code: 'CONFLICT', message: 'It is not deployed' } } });
  });
});

describe('a replay of stored messages', () => {
  const message = (messageId: number, verdict: ReplayedMessage['verdict'], receivedAt: string | null = '2026-12-01T10:00:00Z'): ReplayedMessage => ({ messageId, receivedAt, verdict, reasons: [], differences: [], asStored: true, durationMs: 1 });
  const VALUE = { messages: [message(1, 'SAME'), message(2, 'DIFFERS'), message(3, 'NOT_RUN', null)] };
  const asked = (permissions: readonly string[]): Promise<Answer> => answerOf(ChannelTestController.replay, { body: { last: 3 }, user: { id: 'u1', permissions } });

  beforeEach(() => {
    replay.mockReset().mockResolvedValue({ ok: true, value: VALUE, error: null });
    recordReadOrRefuse.mockReset().mockResolvedValue(true);
    recordReadBestEffort.mockReset();
  });

  it('is recorded as a read of those that were reached, before it is answered', async () => {
    expect(await asked([])).toMatchObject({ status: 200, body: { data: VALUE } });
    expect(recordReadOrRefuse).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      action: 'MESSAGES_REPLAYED', channelId: 'c1', rows: 2, attributes: { messageIds: [1, 2], same: 1, differs: 1, notComparable: 0, notRun: 1 },
    });
  });

  it('is withheld when it cannot be recorded', async () => {
    recordReadOrRefuse.mockResolvedValue(false);
    expect((await asked([])).body).toBeUndefined();
  });

  it('is recorded as a read of the maps too, whose values a script can put in the answer', async () => {
    const recorded = (): readonly unknown[] => recordReadBestEffort.mock.calls.map(([, read]) => (read as { action: string }).action);
    await asked([]);
    expect(recorded()).toEqual([]);
    await asked(['global_map:read', 'config_map:read']);
    expect(recorded()).toEqual(['CONFIG_MAP_READ', 'GLOBAL_MAP_READ']);
  });

  it('reads the maps that the caller may read', async () => {
    await asked(['global_map:read']);
    expect(replay).toHaveBeenLastCalledWith('c1', { last: 3 }, { configuration: false, globalMap: true }, expect.anything());
    await asked(['config_map:read']);
    expect(replay).toHaveBeenLastCalledWith('c1', { last: 3 }, { configuration: true, globalMap: false }, expect.anything());
  });
});
