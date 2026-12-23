import { describe, it, expect, vi } from 'vitest';
import { CONTENT_TYPE } from '@galvanigraph/core-models';
import type { Result } from '@galvanigraph/core-util';
import { renderDestinationTemplate } from '../destination-template.js';
import { MessageProcessor } from '../message-processor.js';
import type { MessageStore, PipelineConfig } from '../message-processor.js';
import { VmSandboxExecutor, DEFAULT_EXECUTION_OPTIONS } from '../../sandbox/sandbox-executor.js';
import { noDeadline } from './support/no-deadline.js';

const message = { encoded: 'ENCODED', raw: 'RAW', messageId: 42 };

describe('renderDestinationTemplate', () => {
  it('fills the message, its id and map variables from the first map that has them', () => {
    expect(renderDestinationTemplate('${message.encodedData}|${message.rawData}|${messageId}|${a}|${b}', message, [{ a: 'first' }, { a: 'second', b: { x: 1 } }]))
      .toBe('ENCODED|RAW|42|first|{"x":1}');
  });

  it('leaves a reference nothing defines as written', () => {
    expect(renderDestinationTemplate('to ${nowhere}', message, [{ nowhere: null }])).toBe('to ${nowhere}');
  });
});

describe('a destination with a template', () => {
  function ok<T>(value: T): Result<T> {
    return { ok: true, value, error: null } as Result<T>;
  }
  const store = (): MessageStore => ({
    createMessage: vi.fn().mockResolvedValue(ok({ messageId: 9, correlationId: '00000000-0000-0000-0000-000000000099' })),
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
  });

  it('sends and stores a null a script set, also over a value of a later map, and nothing for an undefined (#411)', async () => {
    const s = store();
    const send = vi.fn().mockResolvedValue(ok({ status: 'SENT', content: '' }));
    const config: PipelineConfig = {
      channelId: '00000000-0000-0000-0000-000000000011', serverId: 'server-01', dataType: 'RAW',
      scripts: { sourceTransformer: { code: '$c("middle", null); $c("suffix", undefined); $c("mrn", "M1");' } },
      destinations: [{ metaDataId: 1, name: 'Table', enabled: true, scripts: { transformer: { code: 'connectorMap["mrn"] = null;' } }, queueMode: 'ON_FAILURE' }],
    };

    await new MessageProcessor(new VmSandboxExecutor(), s, send, config, DEFAULT_EXECUTION_OPTIONS).processMessage({ rawContent: 'A', sourceMap: {} }, noDeadline());

    const variables = { middle: null, mrn: null };
    expect(send.mock.calls[0]?.[5]).toStrictEqual(variables);
    const stored = vi.mocked(s.storeContent).mock.calls.find(([, , metaDataId, type]) => metaDataId === 1 && type === CONTENT_TYPE.CHANNEL_MAP);
    expect(JSON.parse(String(stored?.[4]))).toStrictEqual(variables);
  });

  it('stores and sends the filled template, not the transformed message', async () => {
    const s = store();
    const send = vi.fn().mockResolvedValue(ok({ status: 'SENT', content: '' }));
    const config: PipelineConfig = {
      channelId: '00000000-0000-0000-0000-000000000011', serverId: 'server-01', dataType: 'RAW',
      scripts: { sourceTransformer: { code: '$c("oru", "MSH|ORU for " + msg);' } },
      configMap: { 'site.SITE': 'NORTH' },
      destinations: [{ metaDataId: 1, name: 'Sender', enabled: true, scripts: {}, queueMode: 'NEVER', template: '${oru} at ${site.SITE}' }],
    };
    const processor = new MessageProcessor(new VmSandboxExecutor(), s, send, config, DEFAULT_EXECUTION_OPTIONS);

    await processor.processMessage({ rawContent: 'ACC1', sourceMap: {} }, noDeadline());

    expect(send).toHaveBeenCalledWith(1, 9, 'MSH|ORU for ACC1 at NORTH', expect.any(AbortSignal), expect.any(String), { oru: 'MSH|ORU for ACC1' });
    expect(s.storeContent).toHaveBeenCalledWith(config.channelId, 9, 1, 5, 'MSH|ORU for ACC1 at NORTH', 'RAW');
  });
});
