// The sandbox side is tested in packages/engine/src/sandbox/__tests__/bridge-io-functions.test.ts.

import { afterEach, describe, it, expect, vi } from 'vitest';
import { withHopsOf } from '@galvanigraph/connectors';
import { errorInfo } from '@galvanigraph/core-util';
import { createCollectionBridge, createResourceBridge, EngineManager, type DeployedChannel } from '../engine.js';
import logger from '../lib/logger.js';
import { QueryError } from '../lib/query-error.js';
import { ServiceError } from '../lib/service-error.js';
import { CollectionService } from '../services/collection.service.js';
import { ResourceService } from '../services/resource.service.js';

function fakeDeployed(name: string, state = 'STARTED'): { deployed: DeployedChannel; processMessage: ReturnType<typeof vi.fn> } {
  const processMessage = vi.fn().mockResolvedValue({ ok: true, value: { messageId: 42 } });
  const deployed = {
    channelId: `id-${name}`,
    config: { name },
    runtime: { getState: () => state, runSignal: new AbortController().signal },
    processMessage,
  } as unknown as DeployedChannel;
  return { deployed, processMessage };
}

/** The private runtimes map, for test setup. */
function internals(engine: EngineManager): { runtimes: Map<string, DeployedChannel> } {
  return engine as unknown as { runtimes: Map<string, DeployedChannel> };
}

describe('EngineManager.routeMessage', () => {
  it('routes a raw message into a started channel resolved by name', async () => {
    const engine = new EngineManager();
    const { deployed, processMessage } = fakeDeployed('Target');
    internals(engine).runtimes.set('id-Target', deployed);

    const result = await engine.routeMessage('Target', 'MSH|raw');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({ success: true, messageId: 42, filtered: false });
    expect(processMessage).toHaveBeenCalledExactlyOnceWith('MSH|raw', { connectorType: 'SCRIPT', channelHops: 1 });
  });

  it('gives a target that recorded the message with an ERROR status as a result, with its response (#582)', async () => {
    const engine = new EngineManager();
    const { deployed, processMessage } = fakeDeployed('Target');
    processMessage.mockResolvedValue({ ok: true, value: { messageId: 7, status: 'ERROR', response: 'MSA|AE' } });
    internals(engine).runtimes.set('id-Target', deployed);

    const result = await engine.routeMessage('Target', 'MSH|raw');

    expect(result.ok && result.value).toEqual({
      success: false, messageId: 7, filtered: false, error: 'Channel "Target" recorded message 7 with an ERROR status', response: 'MSA|AE',
    });
  });

  it('is a success when something failed in the target channel after it answered (#582)', async () => {
    const engine = new EngineManager();
    const { deployed, processMessage } = fakeDeployed('Target');
    processMessage.mockResolvedValue({ ok: true, value: { messageId: 9, status: 'PROCESSED', response: 'ACK', destinationFailed: true } });
    internals(engine).runtimes.set('id-Target', deployed);

    const result = await engine.routeMessage('Target', 'MSH|raw');

    expect(result.ok && result.value).toEqual({ success: true, messageId: 9, filtered: false, response: 'ACK' });
  });

  it('says that the response could not be read as a partner sent it (#722)', async () => {
    const engine = new EngineManager();
    const { deployed, processMessage } = fakeDeployed('Target');
    processMessage.mockResolvedValue({ ok: true, value: { messageId: 9, status: 'PROCESSED', response: 'P�', charsetError: 'not valid UTF-8' } });
    internals(engine).runtimes.set('id-Target', deployed);

    expect((await engine.routeMessage('Target', 'MSH|raw')).value).toEqual({ success: true, messageId: 9, filtered: false, response: 'P�', charsetError: 'not valid UTF-8' });
  });

  it('reports a message the target channel filtered', async () => {
    const engine = new EngineManager();
    const { deployed, processMessage } = fakeDeployed('Target');
    processMessage.mockResolvedValue({ ok: true, value: { messageId: 8, status: 'FILTERED' } });
    internals(engine).runtimes.set('id-Target', deployed);

    const result = await engine.routeMessage('Target', 'MSH|raw');

    expect(result.ok && result.value).toEqual({ success: true, messageId: 8, filtered: true });
  });

  it('keeps the statement that failed with the error, for the log, when the message could not be stored (#688)', async () => {
    const engine = new EngineManager();
    const { deployed, processMessage } = fakeDeployed('Target');
    processMessage.mockResolvedValue({ ok: false, value: null, error: new QueryError('insert into "messages"', new Error('timeout')) });
    internals(engine).runtimes.set('id-Target', deployed);

    const result = await engine.routeMessage('Target', 'MSH|raw');

    expect(errorInfo(result.error)).toMatchObject({ errMsg: 'Failed query (timeout)', statement: 'insert into "messages"' });
  });

  it('fails when no deployed channel has that name', async () => {
    const engine = new EngineManager();
    const result = await engine.routeMessage('Missing', 'x');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain('no deployed channel');
  });

  it('trips the loop guard when a message routes back to itself', async () => {
    const engine = new EngineManager();
    let hops = 0;
    const processMessage = vi.fn(async () => {
      hops++;
      const next = await engine.routeMessage('Loop', 'x');
      if (!next.ok) throw new Error(next.error.message);
      return { ok: true, value: { messageId: hops }, error: null };
    });
    internals(engine).runtimes.set('id-Loop', {
      channelId: 'id-Loop', config: { name: 'Loop' }, runtime: { getState: () => 'STARTED', runSignal: new AbortController().signal }, processMessage,
    } as unknown as DeployedChannel);

    const result = await engine.routeMessage('Loop', 'x');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain('routing loop');
    expect(hops).toBe(25);
  });

  it('PIPE-RTE-07: counts on from the hops the message made through Channel Writers (#588)', async () => {
    const engine = new EngineManager();
    const { deployed, processMessage } = fakeDeployed('Target');
    internals(engine).runtimes.set('id-Target', deployed);

    const last = await withHopsOf({ connectorType: 'CHANNEL', channelHops: 24 }, () => engine.routeMessage('Target', 'x'));
    const refused = await withHopsOf({ connectorType: 'CHANNEL', channelHops: 25 }, () => engine.routeMessage('Target', 'x'));

    expect(last.ok).toBe(true);
    expect(refused.error?.message).toContain('routing loop');
    expect(processMessage).toHaveBeenCalledExactlyOnceWith('x', { connectorType: 'SCRIPT', channelHops: 25 });
  });

  it('does not count concurrent, unrelated routeMessage calls against each other', async () => {
    const engine = new EngineManager();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const processMessage = vi.fn(async () => {
      await gate; // keep every call in flight at once
      return { ok: true, value: { messageId: 1 }, error: null };
    });
    internals(engine).runtimes.set('id-Target', {
      channelId: 'id-Target', config: { name: 'Target' }, runtime: { getState: () => 'STARTED', runSignal: new AbortController().signal }, processMessage,
    } as unknown as DeployedChannel);

    const calls = Array.from({ length: 40 }, () => engine.routeMessage('Target', 'x'));
    release();
    const results = await Promise.all(calls);

    expect(results.every((r) => r.ok)).toBe(true);
  });
});

describe('a call that a script makes (#688)', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const failed = <T>(error: Error): T => ({ ok: false, value: null, error }) as T;

  it('throws the reason alone into the script when the database failed, and logs the statement', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    vi.spyOn(ResourceService, 'getByName').mockResolvedValue(failed(new QueryError('select from "resources"', new Error('timeout'))));
    vi.spyOn(CollectionService, 'removeByName').mockResolvedValue(failed(new QueryError('delete from "collection_records"', new Error('timeout'))));

    await expect(createResourceBridge()('codes')).rejects.toThrow(/^Failed query \(timeout\)$/);
    await expect(createCollectionBridge().delete('orders', '00000000-0000-4000-8000-000000000001')).rejects.toThrow(/^Failed query \(timeout\)$/);

    expect(error.mock.calls.map(([record]) => record)).toEqual([
      expect.objectContaining({ call: 'getResource', errMsg: 'Failed query (timeout)', statement: 'select from "resources"' }),
      expect.objectContaining({ call: 'getCollection', errMsg: 'Failed query (timeout)', statement: 'delete from "collection_records"' }),
    ]);
  });

  it('logs nothing for a failure that is the script\'s to handle', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    vi.spyOn(ResourceService, 'getByName').mockResolvedValue(failed(new ServiceError('NOT_FOUND', 'Resource "codes" not found')));

    await expect(createResourceBridge()('codes')).rejects.toThrow('Resource "codes" not found');

    expect(error).not.toHaveBeenCalled();
  });
});
