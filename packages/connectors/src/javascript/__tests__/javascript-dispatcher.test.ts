import { describe, it, expect, vi, beforeEach } from 'vitest';
import { stderr, tryCatch } from '@galvanigraph/core-util';
import type { MessageMapChanges } from '@galvanigraph/engine';
import { UnsendableError, type ConnectorMessage } from '../../base.js';
import { JavaScriptDispatcher, type JavaScriptDispatcherConfig, type DestScriptRunner } from '../javascript-dispatcher.js';

function makeConfig(overrides?: Partial<JavaScriptDispatcherConfig>): JavaScriptDispatcherConfig {
  return {
    script: 'return msg;',
    ...overrides,
  };
}

function makeMessage(overrides?: Partial<ConnectorMessage>): ConnectorMessage {
  return {
    channelId: 'ch-1',
    messageId: 1,
    metaDataId: 1,
    content: 'test content',
    dataType: 'RAW',
    ...overrides,
  };
}

const UNCHANGED = { set: [], removed: [] };
const NO_CHANGES = { channelMap: UNCHANGED, connectorMap: UNCHANGED, responseMap: UNCHANGED };

function makeRunner(returned: unknown, mapChanges: MessageMapChanges = NO_CHANGES): DestScriptRunner {
  return async () => ({ ok: true as const, value: { returned, mapChanges }, error: null });
}

function makeFailingRunner(message: string): DestScriptRunner {
  return async () => ({
    ok: false as const,
    value: null,
    error: stderr({ name: 'Error', message, code: 'SCRIPT_ERROR' }),
  });
}

function makeSignal(aborted = false): AbortSignal {
  if (aborted) return AbortSignal.abort();
  return new AbortController().signal;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('JavaScriptDispatcher.onDeploy', () => {
  it('succeeds with valid config', async () => {
    const dispatcher = new JavaScriptDispatcher(makeConfig());
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(true);
  });

  it('fails when script is empty', async () => {
    const dispatcher = new JavaScriptDispatcher(makeConfig({ script: '' }));
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(false);
  });
});

describe('JavaScriptDispatcher lifecycle', () => {
  it('starts successfully', async () => {
    const dispatcher = new JavaScriptDispatcher(makeConfig());
    const result = await dispatcher.onStart();
    expect(result.ok).toBe(true);
  });

  it('stops successfully', async () => {
    const dispatcher = new JavaScriptDispatcher(makeConfig());
    await dispatcher.onStart();
    const result = await dispatcher.onStop();
    expect(result.ok).toBe(true);
  });

  it('halts successfully', async () => {
    const dispatcher = new JavaScriptDispatcher(makeConfig());
    await dispatcher.onStart();
    const result = await dispatcher.onHalt();
    expect(result.ok).toBe(true);
  });

  it('undeploys and clears references', async () => {
    const dispatcher = new JavaScriptDispatcher(makeConfig());
    const result = await dispatcher.onUndeploy();
    expect(result.ok).toBe(true);
  });
});

describe('JavaScriptDispatcher.send', () => {
  it('returns SENT with script return value as content', async () => {
    const dispatcher = new JavaScriptDispatcher(makeConfig());
    dispatcher.setScriptRunner(makeRunner('processed'));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('SENT');
      expect(result.value.content).toBe('processed');
    }
  });

  it('hands on what the script changed in the maps of the message', async () => {
    const dispatcher = new JavaScriptDispatcher(makeConfig());
    const changes = { ...NO_CHANGES, channelMap: { set: [['orderId', 7]] as const, removed: ['draft'] } };
    dispatcher.setScriptRunner(makeRunner('ordered', changes));
    await dispatcher.onStart();

    expect((await dispatcher.send(makeMessage(), makeSignal())).value).toEqual({ status: 'SENT', content: 'ordered', mapChanges: changes });
  });

  it('returns SENT with empty content when script returns null', async () => {
    const dispatcher = new JavaScriptDispatcher(makeConfig());
    dispatcher.setScriptRunner(makeRunner(null));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('SENT');
      expect(result.value.content).toBe('');
    }
  });

  it('returns SENT with empty content when script returns undefined', async () => {
    const dispatcher = new JavaScriptDispatcher(makeConfig());
    dispatcher.setScriptRunner(makeRunner(undefined));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('SENT');
      expect(result.value.content).toBe('');
    }
  });

  it.each([
    ['a number', 42, '42'],
    ['false', false, 'false'],
    ['an object', { id: 7, tags: ['a'] }, '{"id":7,"tags":["a"]}'],
    ['an array', ['a', 1], '["a",1]'],
    ['an empty object', {}, '{}'],
    ['a parsed message', { get: () => '', toString: () => 'MSH|^~\\&|' }, 'MSH|^~\\&|'],
  ])('answers with the text of %s', async (_what, value, content) => {
    const dispatcher = new JavaScriptDispatcher(makeConfig());
    dispatcher.setScriptRunner(makeRunner(value));
    await dispatcher.onStart();

    expect(await dispatcher.send(makeMessage(), makeSignal())).toMatchObject({ ok: true, value: { status: 'SENT', content } });
  });

  it('returns ERROR when script runner fails', async () => {
    const dispatcher = new JavaScriptDispatcher(makeConfig());
    dispatcher.setScriptRunner(makeFailingRunner('bad script'));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('ERROR');
      expect(result.value.errorMessage).toBe('bad script');
    }
  });

  it('says that no retry can help only when the engine says so (D-468)', async () => {
    const dispatcher = new JavaScriptDispatcher(makeConfig());
    await dispatcher.onStart();

    dispatcher.setScriptRunner(async () => tryCatch(() => { throw new UnsendableError('routing loop'); }));
    expect(await dispatcher.send(makeMessage(), makeSignal())).toMatchObject({ value: { status: 'ERROR', errorMessage: 'routing loop', final: true } });

    dispatcher.setScriptRunner(makeFailingRunner('routing loop'));
    expect((await dispatcher.send(makeMessage(), makeSignal())).value).not.toHaveProperty('final');
  });

  it('fails when not started', async () => {
    const dispatcher = new JavaScriptDispatcher(makeConfig());
    dispatcher.setScriptRunner(makeRunner('value'));

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(false);
  });

  it('fails when signal is already aborted', async () => {
    const dispatcher = new JavaScriptDispatcher(makeConfig());
    dispatcher.setScriptRunner(makeRunner('value'));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal(true));
    expect(result.ok).toBe(false);
  });

  it('fails when script runner not set', async () => {
    const dispatcher = new JavaScriptDispatcher(makeConfig());
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(false);
  });

  it('passes message content, connector message and the halt signal to runner', async () => {
    const runnerSpy = vi.fn(async () => ({
      ok: true as const,
      value: { returned: 'done', mapChanges: NO_CHANGES },
      error: null,
    }));

    const dispatcher = new JavaScriptDispatcher(makeConfig({ script: 'my-script' }));
    dispatcher.setScriptRunner(runnerSpy);
    await dispatcher.onStart();

    const msg = makeMessage({ content: 'my content', channelId: 'ch-99' });
    const signal = makeSignal();
    await dispatcher.send(msg, signal);

    expect(runnerSpy).toHaveBeenCalledExactlyOnceWith('my-script', 'my content', msg, signal);
  });

  it('cannot send after stop', async () => {
    const dispatcher = new JavaScriptDispatcher(makeConfig());
    dispatcher.setScriptRunner(makeRunner('value'));
    await dispatcher.onStart();
    await dispatcher.onStop();

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(false);
  });
});
