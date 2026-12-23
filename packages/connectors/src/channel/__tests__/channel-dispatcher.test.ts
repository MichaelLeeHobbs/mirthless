import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { stderr } from '@galvanigraph/core-util';
import type { ConnectorMessage } from '../../base.js';
import { ChannelDispatcher, resolveTarget, type ChannelDispatcherConfig } from '../channel-dispatcher.js';
import { hopRefusal, onNextHop, withCorrelationId, withHopsOf } from '../channel-hops.js';

// The target channel id is a template like the others, filled by the shared rule (D-275).
describe('resolveTarget', () => {
  const variables: Readonly<Record<string, unknown>> = { site: 'east', none: null, count: 5, blank: '', obj: { a: 1 } };
  it.each([
    ['a plain name', 'route-${site}', 'route-east'],
    ['a padded name', 'route-${ site }', 'route-east'],
    ['a missing name as written', 'route-${other}', 'route-${other}'],
    ['a null value as written', 'route-${none}', 'route-${none}'],
    ['an inherited key as written', 'route-${toString}', 'route-${toString}'],
    ['a number as its digits', 'route-${count}', 'route-5'],
    ['an empty string as empty', 'route-${blank}', 'route-'],
    ['an object as JSON', '${obj}', '{"a":1}'],
    ['no variables', 'route-${site}', 'route-${site}'],
  ])('fills %s', (label, target, expected) => {
    expect(resolveTarget(target, label === 'no variables' ? undefined : variables)).toBe(expected);
  });
});
import { registerChannel, clearChannelRegistry } from '../channel-registry.js';
import type { RawMessage } from '../../base.js';

function makeConfig(overrides?: Partial<ChannelDispatcherConfig>): ChannelDispatcherConfig {
  return {
    targetChannelId: 'target-ch-001',
    waitForResponse: false,
    ...overrides,
  };
}

function makeMessage(overrides?: Partial<ConnectorMessage>): ConnectorMessage {
  return {
    channelId: 'source-ch-001',
    messageId: 42,
    metaDataId: 1,
    content: 'test content',
    dataType: 'RAW',
    ...overrides,
  };
}

function makeSignal(aborted = false): AbortSignal {
  if (aborted) return AbortSignal.abort();
  return new AbortController().signal;
}

beforeEach(() => {
  vi.clearAllMocks();
  clearChannelRegistry();
});

afterEach(() => {
  clearChannelRegistry();
});

describe('ChannelDispatcher.onDeploy', () => {
  it('succeeds with valid config', async () => {
    const dispatcher = new ChannelDispatcher(makeConfig());
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(true);
  });

  it('fails when targetChannelId is empty', async () => {
    const dispatcher = new ChannelDispatcher(makeConfig({ targetChannelId: '' }));
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(false);
  });
});

describe('ChannelDispatcher lifecycle', () => {
  it('starts successfully', async () => {
    const dispatcher = new ChannelDispatcher(makeConfig());
    const result = await dispatcher.onStart();
    expect(result.ok).toBe(true);
  });

  it('stops successfully', async () => {
    const dispatcher = new ChannelDispatcher(makeConfig());
    await dispatcher.onStart();
    const result = await dispatcher.onStop();
    expect(result.ok).toBe(true);
  });

  it('halts successfully', async () => {
    const dispatcher = new ChannelDispatcher(makeConfig());
    await dispatcher.onStart();
    const result = await dispatcher.onHalt();
    expect(result.ok).toBe(true);
  });

  it('undeploys successfully', async () => {
    const dispatcher = new ChannelDispatcher(makeConfig());
    const result = await dispatcher.onUndeploy();
    expect(result.ok).toBe(true);
  });
});

describe('ChannelDispatcher.send', () => {
  it('dispatches message to target channel', async () => {
    const received: RawMessage[] = [];
    registerChannel('target-ch-001', async (raw) => {
      received.push(raw);
      return { ok: true as const, value: { messageId: 100 }, error: null };
    });

    const dispatcher = new ChannelDispatcher(makeConfig());
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('SENT');
      expect(result.value.content).toBe('messageId=100');
    }

    expect(received).toHaveLength(1);
    expect(received[0]?.content).toBe('test content');
  });

  it('sends to the channel a ${name} target names in the message variables', async () => {
    const received: string[] = [];
    registerChannel('site-a', async (raw) => { received.push(`a:${raw.content}`); return { ok: true as const, value: { messageId: 1 }, error: null }; });
    registerChannel('site-b', async (raw) => { received.push(`b:${raw.content}`); return { ok: true as const, value: { messageId: 2 }, error: null }; });
    const dispatcher = new ChannelDispatcher(makeConfig({ targetChannelId: '${destinationChannelId}' }));
    await dispatcher.onStart();

    await dispatcher.send(makeMessage({ variables: { destinationChannelId: 'site-b' } }), makeSignal());
    await dispatcher.send(makeMessage({ variables: { destinationChannelId: 'site-a' } }), makeSignal());

    expect(received).toEqual(['b:test content', 'a:test content']);
  });

  it('errors, naming the target, when the message has no value for it', async () => {
    const dispatcher = new ChannelDispatcher(makeConfig({ targetChannelId: '${destinationChannelId}' }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage({ variables: {} }), makeSignal());

    expect(result.ok && result.value).toMatchObject({ status: 'ERROR', errorMessage: expect.stringContaining('${destinationChannelId}'), final: true });
  });

  it('breaks a channel routing loop instead of recursing forever', async () => {
    let calls = 0;
    registerChannel('target-ch-001', async () => {
      calls++;
      const inner = new ChannelDispatcher(makeConfig());
      await inner.onStart();
      const r = await inner.send(makeMessage(), makeSignal());
      if (r.ok && r.value.status === 'ERROR') {
        return { ok: false as const, value: null, error: stderr(r.value.errorMessage ?? 'error') };
      }
      return { ok: true as const, value: { messageId: 1 }, error: null };
    });

    const dispatcher = new ChannelDispatcher(makeConfig());
    await dispatcher.onStart();
    const result = await dispatcher.send(makeMessage(), makeSignal());

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('ERROR');
      expect(result.value.errorMessage).toContain('routing loop');
    }
    expect(calls).toBe(25);
  });

  it('counts on from the hops of a message whose hand-off is over, as in a send from a queue (#512)', async () => {
    const received: Readonly<Record<string, unknown>>[] = [];
    registerChannel('target-ch-001', async (raw) => {
      received.push(raw.sourceMap);
      return { ok: true as const, value: { messageId: 1 }, error: null };
    });
    const dispatcher = new ChannelDispatcher(makeConfig());
    await dispatcher.onStart();
    const sendAgain = (sourceMap: Readonly<Record<string, unknown>>): ReturnType<ChannelDispatcher['send']> =>
      withHopsOf(sourceMap, () => dispatcher.send(makeMessage(), makeSignal()));

    let sourceMap: Readonly<Record<string, unknown>> = {};
    for (let hops = 1; hops <= 25; hops++) {
      expect((await sendAgain(sourceMap)).value?.status).toBe('SENT');
      sourceMap = received.at(-1)!;
      expect(sourceMap['channelHops']).toBe(hops);
    }
    const refused = await sendAgain(sourceMap);

    // Final: a queue that tried it again would be refused again, without end.
    expect(refused.value).toMatchObject({ status: 'ERROR', final: true, errorMessage: expect.stringContaining('routing loop') });
    expect(received).toHaveLength(25);
  });

  it('counts on from the hops of scripts, awaited or stored with the message (#588)', async () => {
    const received: Readonly<Record<string, unknown>>[] = [];
    registerChannel('target-ch-001', async (raw) => {
      received.push(raw.sourceMap);
      return { ok: true as const, value: { messageId: 1 }, error: null };
    });
    const dispatcher = new ChannelDispatcher(makeConfig());
    await dispatcher.onStart();
    const send = (): ReturnType<ChannelDispatcher['send']> => dispatcher.send(makeMessage(), makeSignal());

    await onNextHop(send);
    await withHopsOf({ connectorType: 'SCRIPT', channelHops: 24 }, send);
    const refused = await withHopsOf({ connectorType: 'SCRIPT', channelHops: 25 }, send);

    expect(received.map((sourceMap) => sourceMap['channelHops'])).toEqual([2, 25]);
    expect(refused.value).toMatchObject({ status: 'ERROR', final: true, errorMessage: withHopsOf({ connectorType: 'SCRIPT', channelHops: 25 }, () => hopRefusal('target-ch-001')) });
  });

  it('hands on the correlation id of the message being worked on, a script in between included, and keeps its hops (#753)', async () => {
    const received: Readonly<Record<string, unknown>>[] = [];
    registerChannel('target-ch-001', async (raw) => {
      received.push(raw.sourceMap);
      return { ok: true as const, value: { messageId: 1 }, error: null };
    });
    const dispatcher = new ChannelDispatcher(makeConfig());
    await dispatcher.onStart();
    const send = (): ReturnType<ChannelDispatcher['send']> => dispatcher.send(makeMessage(), makeSignal());

    await withHopsOf({ connectorType: 'CHANNEL', channelHops: 3 }, () => withCorrelationId('corr-1', () => onNextHop(async (from) => {
      expect(from).toEqual({ channelHops: 4, correlationId: 'corr-1' });
      await send();
    })));
    await withCorrelationId(undefined, send);

    expect(received.map(({ channelHops, correlationId }) => [channelHops, correlationId])).toEqual([[5, 'corr-1'], [1, undefined]]);
  });

  it.each([
    ['another source', { connectorType: 'JAVASCRIPT', channelHops: 25 }],
    ['a count that is no whole number', { connectorType: 'CHANNEL', channelHops: '25' }],
    ['no count, as from before it was kept', { connectorType: 'CHANNEL' }],
  ])('counts from the start for a source map with %s', async (_what, sourceMap) => {
    const received: Readonly<Record<string, unknown>>[] = [];
    registerChannel('target-ch-001', async (raw) => {
      received.push(raw.sourceMap);
      return { ok: true as const, value: { messageId: 1 }, error: null };
    });
    const dispatcher = new ChannelDispatcher(makeConfig());
    await dispatcher.onStart();

    await withHopsOf(sourceMap, () => dispatcher.send(makeMessage(), makeSignal()));

    expect(received).toEqual([expect.objectContaining({ channelHops: 1 })]);
  });

  it('includes source metadata in sourceMap', async () => {
    const received: RawMessage[] = [];
    registerChannel('target-ch-001', async (raw) => {
      received.push(raw);
      return { ok: true as const, value: { messageId: 1 }, error: null };
    });

    const dispatcher = new ChannelDispatcher(makeConfig());
    await dispatcher.onStart();

    await dispatcher.send(makeMessage({ channelId: 'src-ch', messageId: 55, metaDataId: 3 }), makeSignal());

    expect(received[0]?.sourceMap).toEqual({
      connectorType: 'CHANNEL',
      sourceChannelId: 'src-ch',
      sourceMessageId: 55,
      sourceMetaDataId: 3,
      channelHops: 1,
    });
  });

  it('returns ERROR when target channel is not registered', async () => {
    const dispatcher = new ChannelDispatcher(makeConfig({ targetChannelId: 'nonexistent' }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('ERROR');
      expect(result.value.errorMessage).toContain('not deployed');
    }
  });

  it('returns ERROR when target dispatch fails, and logs the error with the statement that its text leaves out (#688)', async () => {
    const error = stderr(new Error('pipeline error', { cause: Object.assign(new Error('Failed query'), { statement: 'insert into "messages"' }) }));
    registerChannel('target-ch-001', async () => ({ ok: false as const, value: null, error }));

    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const dispatcher = new ChannelDispatcher(makeConfig(), logger);
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('ERROR');
      expect(result.value.errorMessage).toBe('pipeline error');
    }
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      errMsg: 'pipeline error', statement: 'insert into "messages"', channelId: 'source-ch-001', messageId: 42, metaDataId: 1, targetChannelId: 'target-ch-001',
    }), 'The target channel did not take the message');
  });

  it('returns ERROR when the target channel recorded the message with an ERROR status', async () => {
    registerChannel('target-ch-001', async () => ({ ok: true as const, value: { messageId: 9, status: 'ERROR' as const }, error: null }));
    const dispatcher = new ChannelDispatcher(makeConfig());
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('ERROR');
    expect(result.value.errorMessage).toContain('recorded message 9 with an ERROR status');
    // It is in the target's store: a resend would be a second message there (#414).
    expect(result.value.final).toBe(true);
    expect(result.value.answered).toBe(true);
  });

  it.each([
    ['waiting for the response', true, 'ACK'],
    ['not waiting for it', false, 'messageId=9'],
  ])('is SENT when something failed in the target after it answered, %s (#582)', async (_how, waitForResponse, content) => {
    registerChannel('target-ch-001', async () => ({
      ok: true as const, value: { messageId: 9, status: 'PROCESSED' as const, response: 'ACK', destinationFailed: true }, error: null,
    }));
    const dispatcher = new ChannelDispatcher(makeConfig({ waitForResponse }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());

    expect(result.ok && result.value).toEqual({ status: 'SENT', content });
  });

  it('leaves an ERROR the target did not record open to a retry', async () => {
    registerChannel('target-ch-001', async () => ({ ok: false as const, value: null, error: stderr('store down') }));
    const dispatcher = new ChannelDispatcher(makeConfig());
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());

    expect(result.ok && result.value).toMatchObject({ status: 'ERROR' });
    expect(result.ok && result.value.final).toBeUndefined();
  });

  it('returns SENT when the target channel filtered the message', async () => {
    registerChannel('target-ch-001', async () => ({ ok: true as const, value: { messageId: 9, status: 'FILTERED' as const }, error: null }));
    const dispatcher = new ChannelDispatcher(makeConfig());
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());

    expect(result.ok && result.value.status).toBe('SENT');
  });

  it('returns response when waitForResponse is true', async () => {
    registerChannel('target-ch-001', async () => ({
      ok: true as const,
      value: { messageId: 1, response: 'ACK response' },
      error: null,
    }));

    const dispatcher = new ChannelDispatcher(makeConfig({ waitForResponse: true }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('SENT');
      expect(result.value.content).toBe('ACK response');
    }
  });

  it.each([
    [true, { status: 'SENT', content: 'P\ufffd', charsetError: 'not valid UTF-8' }],
    [false, { status: 'SENT', content: 'messageId=1' }],
  ])('CONN-DST-17: says that a partner\'s answer could not be read only when it is the response (waitForResponse %s)', async (waitForResponse, expected) => {
    registerChannel('target-ch-001', async () => ({ ok: true as const, value: { messageId: 1, response: 'P\ufffd', charsetError: 'not valid UTF-8' }, error: null }));
    const dispatcher = new ChannelDispatcher(makeConfig({ waitForResponse }));
    await dispatcher.onStart();

    expect((await dispatcher.send(makeMessage(), makeSignal())).value).toEqual(expected);
  });

  it('returns messageId when waitForResponse is false even if response exists', async () => {
    registerChannel('target-ch-001', async () => ({
      ok: true as const,
      value: { messageId: 77, response: 'ignored' },
      error: null,
    }));

    const dispatcher = new ChannelDispatcher(makeConfig({ waitForResponse: false }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.content).toBe('messageId=77');
    }
  });

  it('fails when not started', async () => {
    const dispatcher = new ChannelDispatcher(makeConfig());
    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(false);
  });

  it('fails when signal is aborted', async () => {
    const dispatcher = new ChannelDispatcher(makeConfig());
    await dispatcher.onStart();
    const result = await dispatcher.send(makeMessage(), makeSignal(true));
    expect(result.ok).toBe(false);
  });

  it('isTargetAvailable returns true when target is registered', () => {
    registerChannel('target-ch-001', async () => ({
      ok: true as const, value: { messageId: 1 }, error: null,
    }));
    const dispatcher = new ChannelDispatcher(makeConfig());
    expect(dispatcher.isTargetAvailable()).toBe(true);
  });

  it('isTargetAvailable returns false when target is not registered', () => {
    const dispatcher = new ChannelDispatcher(makeConfig());
    expect(dispatcher.isTargetAvailable()).toBe(false);
  });
});
