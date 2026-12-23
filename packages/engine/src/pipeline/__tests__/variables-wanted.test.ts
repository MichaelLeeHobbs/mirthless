// What a source gets of its message's maps once the message has run (#725, D-516).

import { describe, it, expect, vi } from 'vitest';
import type { Result } from '@galvanigraph/core-util';
import { MessageProcessor } from '../message-processor.js';
import type { MessageStore, PipelineConfig, ProcessedMessage } from '../message-processor.js';
import { VmSandboxExecutor, DEFAULT_EXECUTION_OPTIONS } from '../../sandbox/sandbox-executor.js';
import { compileScript } from '../../sandbox/script-compiler.js';
import type { CompiledScript } from '../../sandbox/sandbox-executor.js';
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

async function run(scripts: Scripts, variablesWanted?: readonly string[]): Promise<ProcessedMessage> {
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

  it('come from the connector map, the channel map and the response map, the first that has the name', async () => {
    const { variables } = await run({ sourceTransformer: "$co('a', 'connector'); $c('a', 'channel'); $c('b', 'channel'); $r('b', 'response'); $r('c', 'response'); return msg;" }, ['a', 'b', 'c']);
    expect(variables).toEqual({ a: 'connector', b: 'channel', c: 'response' });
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
