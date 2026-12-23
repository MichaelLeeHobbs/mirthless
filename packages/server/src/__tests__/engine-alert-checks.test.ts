// When each alert fires is tested in the engine's alert-manager.test.ts, and the read of the queues in queue-depth-alert.itest.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineManager, type DeployedChannel } from '../engine.js';
import { logger } from '../lib/logger.js';
import { QueueManagerService } from '../services/queue-manager.service.js';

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
  };
  const deployed = {
    channelId, alertManager, runtime: { getState: () => state },
    receiptQueue: onReceipt ? {} : null,
    config: { destinations: [{ metaDataId: 1, name: 'Lab' }, { metaDataId: 3, name: 'Archive' }] },
  } as unknown as DeployedChannel;
  (engine as unknown as { runtimes: Map<string, DeployedChannel> }).runtimes.set(channelId, deployed);
  return alertManager;
}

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

  it('goes on to the next channel when the error rate check of one fails, and logs it', async () => {
    const failing = deploy(engine, 'a');
    failing.checkErrorRate.mockRejectedValueOnce(new Error('smtp down'));
    const next = deploy(engine, 'b');

    await engine.checkErrorRates(NOW);

    expect(next.checkErrorRate).toHaveBeenCalledWith('b', NOW);
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ channelId: 'a', errMsg: 'smtp down' }), expect.any(String));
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

    expect(channel.checkQueues).toHaveBeenCalledTimes(watched ? 1 : 0);
    expect(channel.forgetQueues).toHaveBeenCalledTimes(watched ? 0 : 1);
  });

  it('takes a failed read for no reading, never for empty queues, and logs it', async () => {
    const channel = deploy(engine, 'a');
    readQueues.mockResolvedValue({ ok: false, value: null, error: new Error('connection lost') } as never);

    await engine.checkQueueDepths(NOW);

    expect(channel.checkQueues).not.toHaveBeenCalled();
    expect(channel.forgetQueues).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ errMsg: 'connection lost' }), expect.any(String));
  });

  it('goes on to the next channel when the queue check of one fails, and logs it', async () => {
    const failing = deploy(engine, 'a');
    failing.checkQueues.mockRejectedValueOnce(new Error('smtp down'));
    const next = deploy(engine, 'b');

    await engine.checkQueueDepths(NOW);

    expect(next.checkQueues).toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ channelId: 'a', errMsg: 'smtp down' }), expect.any(String));
  });
});
