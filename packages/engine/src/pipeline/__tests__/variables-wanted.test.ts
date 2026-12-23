// What a source gets of its message's maps once the message has run (#725, D-516).

import { describe, it, expect, vi } from 'vitest';
import type { Result } from '@galvanigraph/core-util';
import { MessageProcessor } from '../message-processor.js';
import type { MessageStore, PipelineConfig, ProcessedMessage } from '../message-processor.js';
import { VmSandboxExecutor, DEFAULT_EXECUTION_OPTIONS } from '../../sandbox/sandbox-executor.js';
import { compileScript } from '../../sandbox/script-compiler.js';
import type { CompiledScript } from '../../sandbox/sandbox-executor.js';
import { GlobalChannelMap } from '../../runtime/global-channel-map.js';
import { GlobalMapProxy } from '../../runtime/global-map-proxy.js';
import { noDeadline } from './support/no-deadline.js';

function ok<T>(value: T): Result<T> {
  return { ok: true, value, error: null } as Result<T>;
}

async function compiled(source: string): Promise<CompiledScript> {
  const result = await compileScript(source, { sourcefile: 'variables-test.js' });
  if (!result.ok) throw result.error;
  return result.value;
}

type Scripts = Partial<Record<'sourceFilter' | 'sourceTransformer' | 'postprocessor', string>>;

async function run(scripts: Scripts, variablesWanted?: readonly string[], shared: Partial<PipelineConfig> = {}): Promise<ProcessedMessage> {
  const done = vi.fn().mockResolvedValue(ok(undefined));
  const store: MessageStore = {
    createMessage: vi.fn(),
    initializeMessage: vi.fn(async () => ok({ messageId: 3, correlationId: '00000000-0000-0000-0000-000000000099' })),
    createConnectorMessage: done, updateConnectorMessageStatus: done, storeContent: done, markProcessed: done, enqueue: done,
    enqueueBehind: async () => ok(false),
    loadContent: vi.fn().mockResolvedValue(ok(null)),
    incrementStats: done,
    dequeue: vi.fn().mockResolvedValue(ok([])),
    release: done,
  };
  const config: PipelineConfig = {
    channelId: '00000000-0000-0000-0000-000000000012', serverId: 'server-01', dataType: 'RAW',
    scripts: Object.fromEntries(await Promise.all(Object.entries(scripts).map(async ([name, source]) => [name, await compiled(source)] as const))),
    destinations: [{ metaDataId: 1, name: 'Partner', enabled: true, scripts: {}, queueMode: 'NEVER' }],
    ...shared,
  };
  const send = vi.fn(async () => ok({ status: 'SENT' as const, content: 'done' }));
  const result = await new MessageProcessor(new VmSandboxExecutor(), store, send, config, DEFAULT_EXECUTION_OPTIONS)
    .processMessage({ rawContent: 'x', sourceMap: {}, variablesWanted }, noDeadline());
  if (!result.ok) throw result.error;
  return result.value;
}

describe('the variables a source asks for', () => {
  it('are what the maps hold after the postprocessor, and no other name is given', async () => {
    const { variables } = await run({
      sourceTransformer: "$c('note', 'routed'); $c('empty', null); $c('secret', 's'); return msg;", postprocessor: "$c('note', 'finished');",
    }, ['note', 'empty', 'unset', 'toString']);
    expect(variables).toEqual({ note: 'finished', empty: null });
  });

  it('come from the maps in Mirth\'s order: response, channel, global channel, global and configuration, with the connector map after the channel map', async () => {
    const maps = {
      globalChannelMap: new GlobalChannelMap(),
      globalMapProxy: new GlobalMapProxy({ save: vi.fn().mockResolvedValue(undefined), remove: vi.fn().mockResolvedValue(undefined), onFlushError: vi.fn() }, 60_000),
      configMap: { e: 'no', f: 'configuration' },
    };
    const sourceTransformer = `
      $r('a', 'response'); $c('a', 'no');
      $c('b', 'channel'); $co('b', 'no');
      $co('c', 'connector'); $gc('c', 'no');
      $gc('d', 'global channel'); $g('d', 'no');
      $g('e', 'global');
      return msg;`;
    const { variables } = await run({ sourceTransformer }, ['a', 'b', 'c', 'd', 'e', 'f'], maps);
    expect(variables).toEqual({ a: 'response', b: 'channel', c: 'connector', d: 'global channel', e: 'global', f: 'configuration' });
  });

  it('are given for a message that is filtered', async () => {
    expect(await run({ sourceFilter: "$c('note', 'not ours'); return false;" }, ['note'])).toMatchObject({ status: 'FILTERED', variables: { note: 'not ours' } });
  });

  it('are given for a message whose transformer failed, as the scripts before it left them', async () => {
    expect(await run({ sourceFilter: "$c('note', 'taken'); return true;", sourceTransformer: "throw new Error('no');" }, ['note']))
      .toMatchObject({ status: 'ERROR', variables: { note: 'taken' } });
  });

  it('are absent when none are asked for', async () => {
    expect(await run({ sourceTransformer: "$c('note', 'n'); return msg;" })).not.toHaveProperty('variables');
  });
});
