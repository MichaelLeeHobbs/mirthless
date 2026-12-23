import { describe, expect, it } from 'vitest';
import { channelTestCaseSchema } from '@galvanigraph/core-models';
import { channelDetail } from '../../../test/channel-detail.js';
import { bundleOf } from '../../../test/deployment-bundle.js';
import { caseJob } from '../case-job.js';
import { runCaseInProcess } from '../case-process.js';
import type { CaseJob } from '../run-case.js';

const STAYS = new AbortController().signal;

const job = (transformer: string): Promise<CaseJob> => caseJob(
  bundleOf(channelDetail({ source: { transformer }, destinations: [{ name: 'Lab' }] })),
  channelTestCaseSchema.parse({ input: 'hello', time: '2026-12-24T08:30:00.000Z' }), [],
);

describe('A test in a process of its own', () => {
  it('gives the result of the channel', async () => {
    expect(await runCaseInProcess(await job("msg = msg + '!';"), STAYS)).toMatchObject({ outcome: 'PROCESSED', destinations: [{ status: 'SENT', content: 'hello!' }] });
  });

  it('is stopped when it fills the memory outside the heap', async () => {
    const fills = 'const kept = []; while (true) kept.push(new Uint8Array(16 * 1024 * 1024).fill(1));';

    expect(await runCaseInProcess(await job(fills), STAYS)).toMatchObject({ outcome: 'NOT_RUN', error: expect.stringContaining('more memory than a test allows') as string });
  });

  it('is stopped when it fills the heap', async () => {
    const fills = 'const kept = []; while (true) kept.push({ a: Math.random(), b: [1, 2, 3] });';

    expect(await runCaseInProcess(await job(fills), STAYS)).toMatchObject({ outcome: 'NOT_RUN', error: expect.stringContaining('more memory than a test allows') as string });
  });

  it('is stopped at the limit of a case', async () => {
    const result = await runCaseInProcess(await job('while (true) {}'), STAYS, { startMs: 30_000, caseMs: 1_000 });

    expect(result).toMatchObject({ outcome: 'NOT_RUN', error: 'The test was stopped after 1 s.' });
  });

  it('is stopped when nobody waits for it', async () => {
    const caller = new AbortController();
    const running = runCaseInProcess(await job('while (true) {}'), caller.signal);
    caller.abort();

    expect(await running).toMatchObject({ outcome: 'NOT_RUN', error: expect.stringContaining('nobody waits') as string });
  });
});
