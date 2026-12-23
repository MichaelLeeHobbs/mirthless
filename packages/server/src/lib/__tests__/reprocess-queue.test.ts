import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNIT_WAIT } from '../../../../test-limits.js';

const error = vi.fn();
vi.mock('../logger.js', () => ({ default: { error } }));

const { ReprocessQueue } = await import('../reprocess-queue.js');
type Queue = InstanceType<typeof ReprocessQueue>;
type Step = ConstructorParameters<typeof ReprocessQueue>[0]['step'];

describe('ReprocessQueue', () => {
  let queue: Queue | undefined;
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); error.mockReset(); });
  afterEach(async () => { await queue?.stop(); vi.useRealTimers(); });

  function started(step: Step, recovered: Promise<void> = Promise.resolve()): Queue {
    queue = new ReprocessQueue({ channelId: 'ch-1', recovered: () => recovered, step });
    queue.start();
    return queue;
  }
  const calledTimes = (step: ReturnType<typeof vi.fn>, times: number): Promise<void> => vi.waitFor(() => { expect(step).toHaveBeenCalledTimes(times); }, UNIT_WAIT);

  it('begins once crash recovery is through, and goes on until there is no job', async () => {
    const step = vi.fn<Step>().mockResolvedValueOnce(0).mockResolvedValueOnce(0).mockResolvedValue('NO_JOB');
    let recovered = (): void => undefined;
    started(step, new Promise((resolve) => { recovered = resolve; }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(step).not.toHaveBeenCalled();

    recovered();

    await calledTimes(step, 3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(step).toHaveBeenCalledTimes(3);
  });

  it('waits as long as the step says, unless it is woken', async () => {
    const step = vi.fn<Step>().mockResolvedValue(5_000);
    const q = started(step);
    await calledTimes(step, 1);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(step).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    await calledTimes(step, 2);

    q.wake();
    await calledTimes(step, 3);
  });

  it('looks again when a job was started while it looked', async () => {
    const step = vi.fn<Step>(async () => { if (step.mock.calls.length === 1) queue!.wake(); return 'NO_JOB'; });
    started(step);
    await calledTimes(step, 2);
  });

  it('tries a failed step again after a while, and says so', async () => {
    const step = vi.fn<Step>().mockRejectedValueOnce(new Error('db down')).mockResolvedValue('NO_JOB');
    started(step);
    await calledTimes(step, 1);
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channelId: 'ch-1', errMsg: 'db down' }), expect.any(String));
    await vi.advanceTimersByTimeAsync(60_000);
    await calledTimes(step, 2);
  });

  it('lets the step under way end when it is stopped, does no other, and at the next start knows what ran before it', async () => {
    let end = (): void => undefined;
    const known: unknown[] = [];
    const step = vi.fn<Step>(async (run) => {
      known.push(run.job?.ranHere ?? null);
      run.job = { id: 'job', ranHere: 1, notBefore: 0, tries: 0 };
      await new Promise<void>((resolve) => { end = resolve; });
      return 0;
    });
    const q = started(step);
    await calledTimes(step, 1);
    const stopped = vi.fn();
    const stopping = q.stop().then(stopped);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopped).not.toHaveBeenCalled();

    end();
    await stopping;
    expect(step).toHaveBeenCalledTimes(1);

    q.start();
    q.start();
    await calledTimes(step, 2);
    const halted = q.halt();
    end();
    await halted;
    expect(known).toEqual([null, 1]);
  });
});
