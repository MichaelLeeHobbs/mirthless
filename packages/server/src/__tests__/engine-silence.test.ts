// Alert firing rules are tested in the engine's alert-manager.test.ts.

import { describe, it, expect, vi } from 'vitest';
import { EngineManager, type DeployedChannel } from '../engine.js';

function fakeDeployed(state: string, lastAt: number): {
  deployed: DeployedChannel; checkSilence: ReturnType<typeof vi.fn>;
} {
  const checkSilence = vi.fn();
  const deployed = {
    channelId: `id-${state}`,
    runtime: { getState: () => state },
    alertManager: { checkSilence },
    activity: { lastAt },
  } as unknown as DeployedChannel;
  return { deployed, checkSilence };
}

function runtimes(engine: EngineManager): Map<string, DeployedChannel> {
  return (engine as unknown as { runtimes: Map<string, DeployedChannel> }).runtimes;
}

describe('EngineManager.checkSilentChannels', () => {
  it('checks a started channel against its last activity time', () => {
    const engine = new EngineManager();
    const { deployed, checkSilence } = fakeDeployed('STARTED', 1_000);
    runtimes(engine).set(deployed.channelId, deployed);

    engine.checkSilentChannels(5_000);

    expect(checkSilence).toHaveBeenCalledWith('id-STARTED', 1_000, 5_000);
  });

  it('restarts the silence clock of a channel that is not started', () => {
    const engine = new EngineManager();
    const { deployed, checkSilence } = fakeDeployed('STOPPED', 1_000);
    runtimes(engine).set(deployed.channelId, deployed);

    engine.checkSilentChannels(5_000);

    expect(checkSilence).not.toHaveBeenCalled();
    expect(deployed.activity.lastAt).toBe(5_000);
  });

  it('keeps checking other channels when one check fails', () => {
    const engine = new EngineManager();
    const failing = fakeDeployed('STARTED', 0);
    failing.checkSilence.mockImplementationOnce(() => { throw new Error('no alerts'); });
    const next = fakeDeployed('STARTED', 0);
    runtimes(engine).set('a', failing.deployed);
    runtimes(engine).set('b', { ...next.deployed, channelId: 'b' } as DeployedChannel);

    engine.checkSilentChannels(10);

    expect(next.checkSilence).toHaveBeenCalledWith('b', 0, 10);
  });
});
