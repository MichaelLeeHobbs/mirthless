import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TestCasesRun } from '@galvanigraph/core-models';
import { ServiceError } from '../../lib/service-error.js';

const runSaved = vi.fn();
vi.mock('../../services/channel-test.service.js', () => ({ ChannelTestService: { runSaved } }));
vi.mock('../../services/channel-test-case.service.js', () => ({ ChannelTestCaseService: {} }));
vi.mock('../../lib/logger.js', () => ({ default: { error: vi.fn() } }));
const { ChannelTestController } = await import('../channel-test.controller.js');

interface Answer { status: number; type: string; body: unknown }

async function run(format: 'json' | 'junit'): Promise<Answer> {
  const answer: Answer = { status: 200, type: 'application/json', body: undefined };
  const res = {
    on: vi.fn(), off: vi.fn(), once: vi.fn(),
    status: (status: number) => { answer.status = status; return res; },
    type: (type: string) => { answer.type = type; return res; },
    send: (body: unknown) => { answer.body = body; return res; },
    json: (body: unknown) => { answer.body = body; return res; },
  };
  await ChannelTestController.runSaved({ params: { id: 'c1' }, query: { format }, body: {}, headers: {} } as unknown as Request, res as unknown as Response);
  return answer;
}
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
