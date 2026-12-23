import { describe, it, expect, vi } from 'vitest';
import type { Result } from '@galvanigraph/core-util';
import { CONTENT_TYPE } from '@galvanigraph/core-models';
import { MessageProcessor } from '../message-processor.js';
import type { MessageStore, PipelineConfig, SendToDestination } from '../message-processor.js';
import { VmSandboxExecutor, DEFAULT_EXECUTION_OPTIONS } from '../../sandbox/sandbox-executor.js';
import { noDeadline } from './support/no-deadline.js';

const CHANNEL = '00000000-0000-0000-0000-000000000012';

function ok<T>(value: T): Result<T> {
  return { ok: true, value, error: null } as Result<T>;
}

function makeStore(): MessageStore {
  return {
    createMessage: vi.fn().mockResolvedValue(ok({ messageId: 3, correlationId: '00000000-0000-0000-0000-000000000099' })),
    createConnectorMessage: vi.fn().mockResolvedValue(ok(undefined)),
    updateConnectorMessageStatus: vi.fn().mockResolvedValue(ok(undefined)),
    storeContent: vi.fn().mockResolvedValue(ok(undefined)),
    markProcessed: vi.fn().mockResolvedValue(ok(undefined)),
    enqueue: vi.fn().mockResolvedValue(ok(undefined)),
    enqueueBehind: vi.fn().mockResolvedValue(ok(false)),
    loadContent: vi.fn().mockResolvedValue(ok(null)),
    incrementStats: vi.fn().mockResolvedValue(ok(undefined)),
    dequeue: vi.fn().mockResolvedValue(ok([])),
    release: vi.fn().mockResolvedValue(ok(undefined)),
  };
}

async function run(
  queueMode: 'NEVER' | 'ON_FAILURE' | 'ALWAYS',
  send: SendToDestination,
  transformer = '$c("mrn", "MRN1");',
  variablesUsed?: PipelineConfig['variablesUsed'],
  template?: string,
): Promise<MessageStore> {
  const store = makeStore();
  const config: PipelineConfig = {
    channelId: CHANNEL, serverId: 'server-01', dataType: 'RAW',
    scripts: { sourceTransformer: { code: transformer } },
    destinations: [{ metaDataId: 1, name: 'Partner', enabled: true, scripts: {}, queueMode, template }],
    variablesUsed,
  };
  await new MessageProcessor(new VmSandboxExecutor(), store, send, config, DEFAULT_EXECUTION_OPTIONS)
    .processMessage({ rawContent: 'x', sourceMap: { remoteAddress: '10.0.0.1' } }, noDeadline());
  return store;
}

const failing: SendToDestination = vi.fn().mockResolvedValue({ ok: false, value: null, error: new Error('connect ECONNREFUSED') });
const refusing: SendToDestination = vi.fn().mockResolvedValue(ok({ status: 'ERROR', content: 'MSA|AE|1', errorMessage: 'partner answered AE' }));

describe('a failed send keeps its reason', () => {
  it('when the destination ends ERROR', async () => {
    const store = await run('NEVER', failing);
    expect(store.storeContent).toHaveBeenCalledWith(CHANNEL, 3, 1, CONTENT_TYPE.ERROR, 'connect ECONNREFUSED', 'TEXT');
    expect(store.updateConnectorMessageStatus).toHaveBeenCalledWith(CHANNEL, 3, 1, 'ERROR');
  });

  it('when the destination waits in the queue', async () => {
    const store = await run('ON_FAILURE', failing);
    expect(store.storeContent).toHaveBeenCalledWith(CHANNEL, 3, 1, CONTENT_TYPE.ERROR, 'connect ECONNREFUSED', 'TEXT');
    expect(store.enqueue).toHaveBeenCalled();
  });

  it('with what the destination answered when it refused', async () => {
    const store = await run('NEVER', refusing);
    expect(store.storeContent).toHaveBeenCalledWith(CHANNEL, 3, 1, CONTENT_TYPE.ERROR, 'partner answered AE', 'TEXT');
    expect(store.storeContent).toHaveBeenCalledWith(CHANNEL, 3, 1, CONTENT_TYPE.RESPONSE, 'MSA|AE|1', 'TEXT');
  });
});

describe('content with half of a surrogate pair (#441)', () => {
  const HALF = 'msg = "OBX|\ud83d";';

  // The store keeps U+FFFD in its place, so a queued message would be sent garbled and read SENT.
  it.each(['NEVER', 'ON_FAILURE', 'ALWAYS'] as const)('is not sent, stored or queued, and the destination ends ERROR (queue %s)', async (queueMode) => {
    const send = vi.fn();
    const store = await run(queueMode, send, HALF);
    expect(send).not.toHaveBeenCalled();
    expect(store.enqueue).not.toHaveBeenCalled();
    expect(store.storeContent).not.toHaveBeenCalledWith(CHANNEL, 3, 1, CONTENT_TYPE.SENT, expect.anything(), expect.anything());
    expect(store.updateConnectorMessageStatus).toHaveBeenCalledWith(CHANNEL, 3, 1, 'ERROR');
    expect(store.storeContent).toHaveBeenCalledWith(CHANNEL, 3, 1, CONTENT_TYPE.PROCESSING_ERROR, expect.stringContaining('half of a character (U+D83D)'), 'TEXT');
  });

  it('is found after the template is filled in', async () => {
    const send = vi.fn();
    const store = await run('NEVER', send, '$c("name", "\ud83d");', undefined, 'name=${name}');
    expect(send).not.toHaveBeenCalled();
    expect(store.storeContent).toHaveBeenCalledWith(CHANNEL, 3, 1, CONTENT_TYPE.PROCESSING_ERROR, expect.stringContaining('half of a character (U+D83D)'), 'TEXT');
  });

  it('is sent when both halves are there', async () => {
    const send = vi.fn().mockResolvedValue(ok({ status: 'SENT', content: '' }));
    await run('NEVER', send, 'msg = "\ud83d\ude00";');
    expect(send.mock.calls[0]![2]).toBe('\ud83d\ude00');
  });
});

describe('the variables a destination sends with', () => {
  it('are passed to the send, without the source map', async () => {
    const send = vi.fn().mockResolvedValue(ok({ status: 'SENT', content: '' }));
    await run('NEVER', send);
    expect(send).toHaveBeenCalledWith(1, 3, 'x', expect.any(AbortSignal), expect.any(String), { mrn: 'MRN1' });
  });

  it('are stored for a queued destination', async () => {
    const store = await run('ALWAYS', vi.fn());
    expect(store.storeContent).toHaveBeenCalledWith(CHANNEL, 3, 1, CONTENT_TYPE.CHANNEL_MAP, '{"mrn":"MRN1"}', 'JSON');
  });

  it('are not stored for a destination that never queues, or when there are none', async () => {
    const sent = vi.fn().mockResolvedValue(ok({ status: 'SENT', content: '' }));
    const never = await run('NEVER', sent);
    const empty = await run('ALWAYS', vi.fn(), 'msg = msg;');
    const unused = await run('ALWAYS', vi.fn(), 'msg = msg;', () => []);
    const variablesUsed = vi.fn(() => ['mrn']);
    const neverUsed = await run('NEVER', sent, 'msg = msg;', variablesUsed);
    for (const store of [never, empty, unused, neverUsed]) {
      expect(store.storeContent).not.toHaveBeenCalledWith(CHANNEL, 3, 1, CONTENT_TYPE.CHANNEL_MAP, expect.anything(), 'JSON');
    }
    expect(variablesUsed).not.toHaveBeenCalled();
  });

  it('are stored when there are none for a queued destination that uses some, so a later send can tell that from none kept', async () => {
    const variablesUsed = vi.fn(() => ['mrn']);
    const store = await run('ALWAYS', vi.fn(), 'msg = msg;', variablesUsed, 'what is sent');
    expect(variablesUsed).toHaveBeenCalledExactlyOnceWith(1, 3, 'what is sent');
    expect(store.storeContent).toHaveBeenCalledWith(CHANNEL, 3, 1, CONTENT_TYPE.CHANNEL_MAP, '{}', 'JSON');
  });
});
