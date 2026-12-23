// When each alert fires is tested in the engine's alert-manager.test.ts, and the read of the queues in queue-depth-alert.itest.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineManager, type DeployedChannel } from '../engine.js';
import type { LoadedAlert } from '@galvanigraph/engine';
import { UNIT_WAIT } from '../../../test-limits.js';
import { logger } from '../lib/logger.js';
import { AlertService } from '../services/alert.service.js';
import { AlertDeliveryService } from '../services/alert-delivery.service.js';
import { CertificateNoticeService } from '../services/certificate-notice.service.js';
import { EmailService } from '../services/email.service.js';
import { QUEUE_READ_MS, QueueManagerService } from '../services/queue-manager.service.js';
import { SettingsService } from '../services/settings.service.js';

const NOW = 5_000;

interface FakeChannel {
  readonly state?: string;
  readonly watches?: boolean;
  readonly onReceipt?: boolean;
}

function deploy(engine: EngineManager, channelId: string, { state = 'STARTED', watches = true, onReceipt = false }: FakeChannel = {}) {
  const alertManager = {
    checkErrorRate: vi.fn().mockResolvedValue(undefined),
    checkQueues: vi.fn().mockResolvedValue(undefined),
    watchesQueues: vi.fn().mockReturnValue(watches),
    forgetQueues: vi.fn(),
    forgetRates: vi.fn(),
  };
  const runtime = { getState: () => state, runSignal: new AbortController().signal };
  const deployed = {
    channelId, alertManager, runtime,
    receiptQueue: onReceipt ? {} : null,
    config: { destinations: [{ metaDataId: 1, name: 'Lab' }, { metaDataId: 3, name: 'Archive' }] },
  } as unknown as DeployedChannel;
  (engine as unknown as { runtimes: Map<string, DeployedChannel> }).runtimes.set(channelId, deployed);
  return { ...alertManager, runtime };
}

const never = (): Promise<never> => new Promise(() => undefined);

describe('the check of the certificates (SEC-CRT-02)', () => {
  const takeDue = vi.spyOn(CertificateNoticeService, 'takeDue');
  const sendMail = vi.spyOn(EmailService, 'sendMail');
  const logged = vi.spyOn(logger, 'error');
  const alert: LoadedAlert = {
    id: 'alert-1', name: 'Certificates', enabled: true, trigger: { type: 'CERTIFICATE_EXPIRY' }, channelIds: [], subjectTemplate: null, bodyTemplate: null, reAlertIntervalMs: null, maxAlerts: null,
    actions: [{ id: 'act-1', actionType: 'EMAIL', recipients: ['oncall@example.test'], properties: null }],
  };
  const notice = { certificateId: 'cert-1', occasion: 'cert-1:7', summary: 'It expires', text: 'It expires, so replace it', usedBy: { ids: 'a', names: 'Lab' }, timestamp: NOW };

  beforeEach(() => {
    logged.mockReturnValue(undefined);
    for (const step of ['opened', 'delivered'] as const) vi.spyOn(AlertDeliveryService, step).mockResolvedValue(undefined);
    sendMail.mockResolvedValue({ ok: true, value: undefined, error: null });
  });
  afterEach(() => { vi.clearAllMocks(); });

  it('sends what is due', async () => {
    takeDue.mockResolvedValue({ ok: true, value: [{ alert, notice }], error: null });
    const engine = new EngineManager();

    await engine.checkCertificates(NOW);
    await engine.dispose();

    expect(takeDue).toHaveBeenCalledWith(NOW, expect.any(Function));
    expect(sendMail.mock.calls.map(([to, subject, body]) => [to, subject, body])).toEqual([
      [['oncall@example.test'], 'Alert: Certificates', 'Alert: Certificates\nIt expires, so replace it\nTime: 1970-01-01T00:00:05.000Z'],
    ]);
  });

  it('sends it into a channel, as an alert about none', async () => {
    takeDue.mockResolvedValue({ ok: true, value: [{ alert: { ...alert, actions: [{ id: 'act-2', actionType: 'CHANNEL', recipients: [], properties: { channelId: 'sink' } }] }, notice }], error: null });
    const engine = new EngineManager();
    deploy(engine, 'sink');
    const processMessage = vi.fn().mockResolvedValue({ ok: true, value: { messageId: 1, status: 'PROCESSED' }, error: null });
    Object.assign(engine.getRuntime('sink')!, { processMessage });

    await engine.checkCertificates(NOW);

    await vi.waitFor(() => { expect(processMessage).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(notice.text), {}); }, UNIT_WAIT);
  });

  it('tells which channels run', async () => {
    takeDue.mockResolvedValue({ ok: true, value: [], error: null });
    const engine = new EngineManager();
    deploy(engine, 'lab');
    await engine.checkCertificates(NOW);
    const runs = takeDue.mock.calls[0]![1];
    expect([runs('lab'), runs('other')]).toEqual([true, false]);
  });

  it('checks when an alert was changed, once the channels are deployed', async () => {
    const onChange = vi.spyOn(AlertService, 'onChange');
    takeDue.mockResolvedValue({ ok: true, value: [], error: null });
    const engine = new EngineManager();
    const changed = onChange.mock.lastCall![0];
    changed();
    expect(takeDue).not.toHaveBeenCalled();
    engine.watchCertificates();
    changed();
    expect(takeDue).toHaveBeenCalledTimes(2);
    await engine.dispose();
  });

  it('says that it could not check', async () => {
    takeDue.mockResolvedValue({ ok: false, value: null, error: new Error('database away') } as never);

    await new EngineManager().checkCertificates(NOW);

    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ errMsg: 'database away' }), expect.stringContaining('could not be checked'));
  });

  it('checks at once and then every hour, until the server stops', async () => {
    vi.useFakeTimers();
    try {
      takeDue.mockResolvedValue({ ok: true, value: [], error: null });
      const engine = new EngineManager();
      engine.watchCertificates();
      expect(takeDue).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2 * 3_600_000);
      expect(takeDue).toHaveBeenCalledTimes(3);
      await engine.dispose();
      await vi.advanceTimersByTimeAsync(2 * 3_600_000);
      expect(takeDue).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the alert checks of the running channels', () => {
  const readQueues = vi.spyOn(QueueManagerService, 'readQueues');
  const logged = vi.spyOn(logger, 'error');
  let engine: EngineManager;

  beforeEach(() => {
    engine = new EngineManager();
    logged.mockReturnValue(undefined);
    readQueues.mockResolvedValue({ ok: true, value: [], error: null });
  });

  afterEach(() => { vi.clearAllMocks(); });

  it('goes on to the next channel when the error rate check of one fails, and logs it', () => {
    const failing = deploy(engine, 'a');
    failing.checkErrorRate.mockImplementationOnce(() => { throw new Error('no alerts'); });
    const next = deploy(engine, 'b');

    engine.checkErrorRates(NOW);

    expect(next.checkErrorRate).toHaveBeenCalledWith('b', NOW);
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ channelId: 'a', errMsg: 'no alerts' }), expect.any(String));
  });

  it.each([['STOPPED', 1], ['STARTED', 0], ['PAUSED', 0]])('a failure rate is not taken for low while a channel is %s: %i', (state, times) => {
    const channel = deploy(engine, 'a', { state });

    engine.checkErrorRates(NOW);

    expect(channel.forgetRates).toHaveBeenCalledTimes(times);
    expect(channel.checkErrorRate).toHaveBeenCalledOnce();
  });

  it('reads the queues of the channels with an alert on them, once for all, and gives each channel its own by name', async () => {
    const lab = deploy(engine, 'a');
    const receipt = deploy(engine, 'b', { onReceipt: true });
    const unwatched = deploy(engine, 'c', { watches: false });
    readQueues.mockResolvedValue({ ok: true, error: null, value: [
      { channelId: 'a', metaDataId: 1, waiting: 7, oldestAgeMs: 60_000 },
      { channelId: 'b', metaDataId: 0, waiting: 2, oldestAgeMs: 10 },
    ] });

    await engine.checkQueueDepths(NOW);

    expect(readQueues.mock.calls).toEqual([[[
      { channelId: 'a', metaDataId: 1 }, { channelId: 'a', metaDataId: 3 },
      { channelId: 'b', metaDataId: 0 }, { channelId: 'b', metaDataId: 1 }, { channelId: 'b', metaDataId: 3 },
    ]]]);
    expect(lab.checkQueues).toHaveBeenCalledWith('a', [{ metaDataId: 1, name: 'Lab', waiting: 7, oldestAgeMs: 60_000 }], NOW);
    expect(receipt.checkQueues).toHaveBeenCalledWith('b', [{ metaDataId: 0, name: 'Source', waiting: 2, oldestAgeMs: 10 }], NOW);
    expect(unwatched.checkQueues).not.toHaveBeenCalled();
  });

  it('asks the database nothing when no alert is on a queue', async () => {
    deploy(engine, 'a', { watches: false });

    await engine.checkQueueDepths(NOW);

    expect(readQueues).not.toHaveBeenCalled();
  });

  it.each([['STOPPED', false], ['STARTING', false], ['PAUSED', true]])('a channel that is %s has its queues watched: %s', async (state, watched) => {
    const channel = deploy(engine, 'a', { state });
    await engine.checkQueueDepths(NOW);
    channel.forgetQueues.mockClear();

    await engine.checkQueueDepths(NOW);

    expect(channel.checkQueues).toHaveBeenCalledTimes(watched ? 2 : 0);
    expect(channel.forgetQueues).toHaveBeenCalledTimes(watched ? 0 : 1);
  });

  it('begins again for a channel that was stopped and started between two checks', async () => {
    const channel = deploy(engine, 'a');
    await engine.checkQueueDepths(NOW);
    channel.forgetQueues.mockClear();
    channel.runtime.runSignal = new AbortController().signal;

    await engine.checkQueueDepths(NOW);

    expect(channel.forgetQueues).toHaveBeenCalledTimes(1);
    expect(channel.forgetQueues.mock.invocationCallOrder[0]).toBeLessThan(channel.checkQueues.mock.invocationCallOrder[1]!);
  });

  it('checks every channel while the alert of one is still being sent', async () => {
    deploy(engine, 'a').checkQueues.mockImplementation(never);
    const next = deploy(engine, 'b');

    await engine.checkQueueDepths(NOW);

    expect(next.checkQueues).toHaveBeenCalled();
  });

  it('takes a failed read for no reading, never for empty queues, and logs it', async () => {
    const channel = deploy(engine, 'a');
    await engine.checkQueueDepths(NOW);
    channel.forgetQueues.mockClear();
    channel.checkQueues.mockClear();
    readQueues.mockResolvedValue({ ok: false, value: null, error: new Error('connection lost') } as never);

    await engine.checkQueueDepths(NOW);

    expect(channel.checkQueues).not.toHaveBeenCalled();
    expect(channel.forgetQueues).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ errMsg: 'connection lost' }), expect.any(String));
  });

  it('goes on to the next channel when the queue check of one fails, and logs it', async () => {
    const failing = deploy(engine, 'a');
    failing.checkQueues.mockImplementationOnce(() => { throw new Error('no alerts'); });
    const next = deploy(engine, 'b');

    await engine.checkQueueDepths(NOW);

    expect(next.checkQueues).toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ channelId: 'a', errMsg: 'no alerts' }), expect.any(String));
  });

  describe('the time between two checks of the queues', () => {
    const SECOND = 1_000;
    const readSetting = vi.spyOn(SettingsService, 'getStoredValues');
    const setTo = (value: string): void => { readSetting.mockResolvedValue({ ok: true, error: null, value: new Map([['alerts.queue_check_seconds', value]]) }); };

    beforeEach(() => {
      vi.useFakeTimers();
      deploy(engine, 'a');
      const timers = engine as unknown as { queueTimer: unknown; queueCheckIn: (ms: number) => unknown };
      timers.queueTimer = timers.queueCheckIn(30 * SECOND);
    });

    afterEach(async () => {
      await engine.dispose();
      vi.useRealTimers();
    });

    it('is the setting, as it is at each check', async () => {
      setTo('60');
      await vi.advanceTimersByTimeAsync(30 * SECOND);
      expect(readQueues).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(59 * SECOND);
      expect(readQueues).toHaveBeenCalledTimes(1);
      setTo('10');
      await vi.advanceTimersByTimeAsync(SECOND);
      expect(readQueues).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(10 * SECOND);
      expect(readQueues).toHaveBeenCalledTimes(3);
    });

    it.each(['5', '3601', 'soon'])('is 30 seconds when the setting says %s', async (value) => {
      setTo(value);
      await vi.advanceTimersByTimeAsync(30 * SECOND);
      await vi.advanceTimersByTimeAsync(29 * SECOND);
      expect(readQueues).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(SECOND);
      expect(readQueues).toHaveBeenCalledTimes(2);
    });

    it('is 30 seconds after a read of the setting that never ends, which it logs', async () => {
      readSetting.mockImplementation(never);
      await vi.advanceTimersByTimeAsync(30 * SECOND + QUEUE_READ_MS + 30 * SECOND);
      expect(readQueues).toHaveBeenCalledTimes(2);
      expect(logged).toHaveBeenCalledWith(expect.objectContaining({ key: 'alerts.queue_check_seconds' }), expect.any(String));
    });

    it('ends with the engine', async () => {
      setTo('10');
      await engine.dispose();
      await vi.advanceTimersByTimeAsync(120 * SECOND);
      expect(readQueues).not.toHaveBeenCalled();
    });
  });
});
