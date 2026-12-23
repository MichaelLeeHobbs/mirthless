// One failed startup step must not skip the others, and each failure is
// logged, emitted as an event and recorded for the health endpoints (#259).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Logger } from 'pino';
import { StdError, type Result } from 'stderr-lib';
import { runStartupSteps, rerunStep, StartupStatus, STARTUP_STEP, STARTUP_STEP_TIMEOUT_MS, type StartupDeps } from '../startup-steps.js';
import { UNIT_WAIT } from '../../../../test-limits.js';

const OK: Result<void> = { ok: true, value: undefined, error: null };

function failed(message: string): Result<void> {
  return { ok: false, value: null, error: new StdError(message) };
}

interface Harness {
  readonly deps: StartupDeps;
  readonly status: StartupStatus;
  readonly logError: ReturnType<typeof vi.fn>;
  readonly logWarn: ReturnType<typeof vi.fn>;
  readonly emitEvent: ReturnType<typeof vi.fn>;
}

function harness(overrides: Partial<Pick<StartupDeps, 'startQueue' | 'startPrunerScheduler' | 'applySettings' | 'recordCutShortAlerts' | 'redeployChannels' | 'ensureAuditPartitions' | 'deleteExpiredRecords'>> = {}): Harness {
  const status = new StartupStatus();
  const logError = vi.fn();
  const logWarn = vi.fn();
  const emitEvent = vi.fn();
  const logger = { error: logError, info: vi.fn(), warn: logWarn } as unknown as Logger;
  const deps: StartupDeps = {
    logger, emitEvent, status,
    startQueue: vi.fn(async () => OK),
    startPrunerScheduler: vi.fn(async () => OK),
    applySettings: vi.fn(async () => undefined),
    recordCutShortAlerts: vi.fn(async () => OK),
    redeployChannels: vi.fn(async () => OK),
    ensureAuditPartitions: vi.fn(async () => OK),
    deleteExpiredRecords: vi.fn(async () => OK),
    ...overrides,
  };
  return { deps, status, logError, logWarn, emitEvent };
}

describe('runStartupSteps', () => {
  it('runs every step and records no failure when all succeed', async () => {
    const h = harness();

    await runStartupSteps(h.deps);

    expect(h.deps.startQueue).toHaveBeenCalledOnce();
    expect(h.deps.startPrunerScheduler).toHaveBeenCalledOnce();
    expect(h.deps.redeployChannels).toHaveBeenCalledOnce();
    expect(h.status.failed()).toEqual([]);
    expect(h.emitEvent).not.toHaveBeenCalled();
    expect(h.logError).not.toHaveBeenCalled();
  });

  it('puts the stored settings into force before it redeploys channels, whose scripts go by them (#164)', async () => {
    let applied: () => void = () => undefined;
    const h = harness({ applySettings: vi.fn(() => new Promise<void>((resolve) => { applied = resolve; })) });

    const running = runStartupSteps(h.deps);
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(h.deps.redeployChannels).not.toHaveBeenCalled();
    applied();
    await running;

    expect(h.deps.redeployChannels).toHaveBeenCalledOnce();
  });

  it('still redeploys channels when the settings could not be put into force, and logs that', async () => {
    const h = harness({ applySettings: vi.fn(async () => { throw new Error('connection terminated'); }) });

    await runStartupSteps(h.deps);

    expect(h.deps.redeployChannels).toHaveBeenCalledOnce();
    expect(h.logError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errMsg: 'connection terminated' }), 'Settings could not be put into force');
  });

  it('records the alerts that the last stop cut short, and redeploys channels also when that fails (#336)', async () => {
    const h = harness({ recordCutShortAlerts: vi.fn(async () => failed('connection terminated')) });

    await runStartupSteps(h.deps);

    expect(h.deps.recordCutShortAlerts).toHaveBeenCalledOnce();
    expect(h.deps.redeployChannels).toHaveBeenCalledOnce();
    expect(h.logError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errMsg: 'connection terminated' }), 'The alerts that the last stop cut short could not be recorded');
  });

  it('still redeploys channels when the queue fails, and reports the queue and the pruner as failed', async () => {
    const h = harness({ startQueue: vi.fn(async () => failed('permission denied for database')) });

    await runStartupSteps(h.deps);

    expect(h.deps.redeployChannels).toHaveBeenCalledOnce();
    expect(h.deps.startPrunerScheduler).not.toHaveBeenCalled();
    expect(h.status.failed().map((f) => f.step)).toEqual([STARTUP_STEP.QUEUE, STARTUP_STEP.PRUNER_SCHEDULER]);
    expect(h.status.failed()[0]).toMatchObject({ errMsg: 'permission denied for database' });
    expect(h.status.failed()[1]?.errMsg).toContain('job queue did not start');
  });

  it('treats a step that throws like one that returns a failure', async () => {
    const h = harness({ startQueue: vi.fn(async () => { throw new Error('connect ECONNREFUSED'); }) });

    await runStartupSteps(h.deps);

    expect(h.deps.redeployChannels).toHaveBeenCalledOnce();
    expect(h.status.failed()[0]).toMatchObject({ step: STARTUP_STEP.QUEUE, errMsg: 'connect ECONNREFUSED' });
  });

  it('keeps the queue and pruner running when channel redeploy fails', async () => {
    const h = harness({ redeployChannels: vi.fn(async () => failed('1 of 3 channels failed to redeploy: ADT')) });

    await runStartupSteps(h.deps);

    expect(h.deps.startQueue).toHaveBeenCalledOnce();
    expect(h.deps.startPrunerScheduler).toHaveBeenCalledOnce();
    expect(h.status.failed()).toEqual([
      expect.objectContaining({ step: STARTUP_STEP.CHANNEL_REDEPLOY, errMsg: '1 of 3 channels failed to redeploy: ADT' }),
    ]);
  });

  it('reports a failed pruner scheduler without touching the other steps', async () => {
    const h = harness({ startPrunerScheduler: vi.fn(async () => failed('bad cron')) });

    await runStartupSteps(h.deps);

    expect(h.deps.redeployChannels).toHaveBeenCalledOnce();
    expect(h.status.failed().map((f) => f.step)).toEqual([STARTUP_STEP.PRUNER_SCHEDULER]);
  });

  it('keeps the audit partitions ahead alongside the other steps, and reports it alone when it fails', async () => {
    const h = harness({ ensureAuditPartitions: vi.fn(async () => failed('permission denied for function ensure_audit_partitions')) });

    await runStartupSteps(h.deps);

    expect(h.deps.ensureAuditPartitions).toHaveBeenCalledOnce();
    expect(h.deps.redeployChannels).toHaveBeenCalledOnce();
    expect(h.deps.startPrunerScheduler).toHaveBeenCalledOnce();
    expect(h.status.failed().map((f) => f.step)).toEqual([STARTUP_STEP.AUDIT_PARTITIONS]);
  });

  it('deletes expired collection records also when the queue and the pruner do not start, and reports it alone when it fails (D-499)', async () => {
    const noQueue = harness({ startQueue: vi.fn(async () => failed('pg-boss')) });
    await runStartupSteps(noQueue.deps);
    expect(noQueue.deps.deleteExpiredRecords).toHaveBeenCalledOnce();

    const h = harness({ deleteExpiredRecords: vi.fn(async () => failed('db down')) });
    await runStartupSteps(h.deps);
    expect(h.deps.redeployChannels).toHaveBeenCalledOnce();
    expect(h.status.failed().map((f) => f.step)).toEqual([STARTUP_STEP.EXPIRED_RECORDS]);
  });

  it('reruns a step later: a failure is reported, and a success clears it', async () => {
    const h = harness();
    const ensure = vi.fn(async () => failed('db down'));

    expect(await rerunStep(h.deps, STARTUP_STEP.AUDIT_PARTITIONS, ensure)).toBe(false);
    expect(h.status.failed().map((f) => f.step)).toEqual([STARTUP_STEP.AUDIT_PARTITIONS]);
    expect(h.emitEvent).toHaveBeenCalledWith(expect.objectContaining({ attributes: { step: STARTUP_STEP.AUDIT_PARTITIONS, error: 'db down' } }));

    ensure.mockResolvedValueOnce(OK);
    expect(await rerunStep(h.deps, STARTUP_STEP.AUDIT_PARTITIONS, ensure)).toBe(true);
    expect(h.status.failed()).toEqual([]);
  });

  it('logs each failure at ERROR and emits an ERROR event naming the step', async () => {
    const h = harness({ redeployChannels: vi.fn(async () => failed('db down')) });

    await runStartupSteps(h.deps);

    expect(h.logError).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'startup', step: STARTUP_STEP.CHANNEL_REDEPLOY, errMsg: 'db down' }),
      'Startup step failed',
    );
    expect(h.emitEvent).toHaveBeenCalledWith(expect.objectContaining({
      level: 'ERROR',
      name: 'SERVER_STARTUP_STEP_FAILED',
      outcome: 'FAILURE',
      attributes: { step: STARTUP_STEP.CHANNEL_REDEPLOY, error: 'db down' },
    }));
  });

  describe('a step that does not finish in time', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('is reported failed after the timeout, with the pruner, while redeploy still runs', async () => {
      const h = harness({ startQueue: vi.fn(() => new Promise<Result<void>>(() => undefined)) });

      void runStartupSteps(h.deps);
      await vi.advanceTimersByTimeAsync(STARTUP_STEP_TIMEOUT_MS - 1);
      expect(h.status.failed()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);

      expect(h.deps.redeployChannels).toHaveBeenCalledOnce();
      expect(h.status.failed().map((f) => f.step)).toEqual([STARTUP_STEP.QUEUE, STARTUP_STEP.PRUNER_SCHEDULER]);
      expect(h.status.failed()[0]?.errMsg).toBe('Did not finish within 60 s; still running');
      expect(h.emitEvent).toHaveBeenCalledWith(expect.objectContaining({ name: 'SERVER_STARTUP_STEP_FAILED', attributes: expect.objectContaining({ step: STARTUP_STEP.QUEUE }) }));
    });

    it('clears the failure when it finishes later, and then starts the pruner', async () => {
      let finishQueue: (r: Result<void>) => void = () => undefined;
      const h = harness({ startQueue: vi.fn(() => new Promise<Result<void>>((resolve) => { finishQueue = resolve; })) });

      const run = runStartupSteps(h.deps);
      await vi.advanceTimersByTimeAsync(STARTUP_STEP_TIMEOUT_MS);
      expect(h.status.failed()).toHaveLength(2);
      finishQueue(OK);
      await run;

      expect(h.deps.startPrunerScheduler).toHaveBeenCalledOnce();
      expect(h.status.failed()).toEqual([]);
      expect(h.logWarn).toHaveBeenCalledWith({ phase: 'startup', step: STARTUP_STEP.QUEUE }, 'Startup step finished after its timeout');
    });

    it('replaces the timeout with the real error when it fails later', async () => {
      let finishQueue: (r: Result<void>) => void = () => undefined;
      const h = harness({ startQueue: vi.fn(() => new Promise<Result<void>>((resolve) => { finishQueue = resolve; })) });

      const run = runStartupSteps(h.deps);
      await vi.advanceTimersByTimeAsync(STARTUP_STEP_TIMEOUT_MS);
      finishQueue(failed('permission denied for schema pgboss'));
      await run;

      expect(h.status.failed()).toEqual([
        expect.objectContaining({ step: STARTUP_STEP.QUEUE, errMsg: 'permission denied for schema pgboss' }),
        expect.objectContaining({ step: STARTUP_STEP.PRUNER_SCHEDULER, errMsg: 'Not started: the job queue did not start' }),
      ]);
    });

    it('never times out channel redeploy, which reports its own failures', async () => {
      let finishRedeploy: (r: Result<void>) => void = () => undefined;
      const h = harness({ redeployChannels: vi.fn(() => new Promise<Result<void>>((resolve) => { finishRedeploy = resolve; })) });

      const run = runStartupSteps(h.deps);
      await vi.advanceTimersByTimeAsync(STARTUP_STEP_TIMEOUT_MS * 10);
      expect(h.status.failed()).toEqual([]);
      expect(h.logError).not.toHaveBeenCalled();
      finishRedeploy(OK);
      await run;

      expect(h.status.failed()).toEqual([]);
    });
  });

  it('does not wait for the queue before redeploying channels', async () => {
    let releaseQueue: () => void = () => undefined;
    const queueStarted = new Promise<Result<void>>((resolve) => { releaseQueue = (): void => resolve(OK); });
    const h = harness({ startQueue: vi.fn(() => queueStarted) });

    const run = runStartupSteps(h.deps);
    await vi.waitFor(() => expect(h.deps.redeployChannels).toHaveBeenCalledOnce(), UNIT_WAIT);
    releaseQueue();
    await run;

    expect(h.deps.startPrunerScheduler).toHaveBeenCalledOnce();
  });
});
