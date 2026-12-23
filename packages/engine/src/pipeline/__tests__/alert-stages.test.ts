// Which alerts a failed message is for (MON-ALT-02, #417).

import { describe, expect, it, vi } from 'vitest';
import type { Result } from '@galvanigraph/core-util';
import { MessageProcessor, type DestinationConfig, type MessageStore, type PipelineConfig, type SendToDestination } from '../message-processor.js';
import { DEFAULT_EXECUTION_OPTIONS, VmSandboxExecutor } from '../../sandbox/sandbox-executor.js';
import { noDeadline } from './support/no-deadline.js';

const ok = <T>(value: T): Result<T> => ({ ok: true, value, error: null }) as Result<T>;
const fails = { code: 'throw new Error("boom");' };
/** The sandbox lets it through, and then its cell has no text. */
const unwritable = { code: 'return [{ id: { toString: 1 } }];' };
const ROWS = 'id\n7\n';

function makeStore(): MessageStore {
  const done = vi.fn(async () => ok(undefined));
  return {
    createMessage: vi.fn(async () => ok({ messageId: 1, correlationId: 'c' })), createConnectorMessage: done, updateConnectorMessageStatus: vi.fn(async () => ok(undefined)),
    storeContent: vi.fn(async () => ok(undefined)), markProcessed: done, enqueue: done, enqueueBehind: vi.fn(async () => ok(false)),
    loadContent: vi.fn(async () => ok(null)), incrementStats: done, dequeue: vi.fn(async () => ok([])), release: done,
  };
}

const destination = (metaDataId: number, scripts: DestinationConfig['scripts'] = {}): DestinationConfig =>
  ({ metaDataId, name: `D${String(metaDataId)}`, enabled: true, queueMode: 'NEVER', scripts });

interface Outcome {
  readonly alerted: readonly (readonly [stages: readonly string[], message: string])[];
  readonly status: unknown;
  readonly results: unknown;
  readonly store: MessageStore;
}

async function run(config: Partial<PipelineConfig>, send?: SendToDestination, rawContent = '{"a":1}'): Promise<Outcome> {
  const alerted: (readonly [readonly string[], string])[] = [];
  const store = makeStore();
  const processor = new MessageProcessor(new VmSandboxExecutor(), store, send ?? (async () => ok({ status: 'SENT', content: '{}' })), {
    channelId: 'c1', serverId: 's', dataType: 'JSON', scripts: {}, destinations: [destination(1)],
    onError: async (event) => { alerted.push([event.errorTypes, event.errorMessage]); }, ...config,
  }, DEFAULT_EXECUTION_OPTIONS);
  const result = await processor.processMessage({ rawContent, sourceMap: {} }, noDeadline());
  return { alerted, status: result.ok && result.value.status, results: result.ok && result.value.destinationResults.map((r) => [r.metaDataId, r.status]), store };
}

describe('the stages an alert is raised under', () => {
  it.each([
    ['globalPreprocessor', 'PREPROCESSOR_SCRIPT'],
    ['preprocessor', 'PREPROCESSOR_SCRIPT'],
    ['sourceFilter', 'SOURCE_FILTER'],
    ['sourceTransformer', 'SOURCE_TRANSFORMER'],
    ['postprocessor', 'POSTPROCESSOR_SCRIPT'],
    ['globalPostprocessor', 'POSTPROCESSOR_SCRIPT'],
  ])('a failed %s is a %s error', async (script, type) => {
    const { alerted, status } = await run({ scripts: { [script]: fails } });

    expect(status).toBe('ERROR');
    expect(alerted).toEqual([[[type], expect.stringContaining('boom')]]);
  });

  it.each([
    ['filter', 'DESTINATION_FILTER', 'ERROR'],
    ['transformer', 'DESTINATION_TRANSFORMER', 'ERROR'],
    ['responseTransformer', 'DESTINATION_TRANSFORMER', 'SENT'],
  ])('a failed destination %s is a %s error, and the message ends %s', async (script, type, ends) => {
    const { alerted, status } = await run({ destinations: [destination(1, { [script]: fails })] });

    expect(status).toBe(ends);
    expect(alerted).toEqual([[[type], expect.any(String)]]);
  });

  it('a send that failed is an error of the destination connector', async () => {
    const { alerted } = await run({}, async () => ok({ status: 'ERROR', content: 'refused' }));

    expect(alerted).toEqual([[['DESTINATION_CONNECTOR'], expect.any(String)]]);
  });

  it('one alert names each stage in which a destination of the message failed, once', async () => {
    const send: SendToDestination = async () => ok({ status: 'ERROR', content: 'refused' });
    const { alerted } = await run({ destinations: [destination(1, { filter: fails }), destination(2), destination(3, { filter: fails })] }, send);

    expect(alerted).toEqual([[['DESTINATION_FILTER', 'DESTINATION_CONNECTOR'], expect.any(String)]]);
  });
});

describe('a script whose result cannot be written in the data type of the channel', () => {
  it.each([
    ['preprocessor', 'PREPROCESSOR_SCRIPT'],
    ['sourceTransformer', 'SOURCE_TRANSFORMER'],
  ])('fails the message as any error of the %s does', async (script, type) => {
    const { alerted, status } = await run({ dataType: 'DELIMITED', scripts: { [script]: unwritable } }, undefined, ROWS);

    expect(status).toBe('ERROR');
    expect(alerted).toEqual([[[type], expect.stringContaining(`Script error in ${script}`)]]);
  });

  it('fails only its own destination when it is a destination transformer', async () => {
    const { alerted, results, store } = await run({ dataType: 'DELIMITED', destinations: [destination(1, { transformer: unwritable }), destination(2)] }, undefined, ROWS);

    expect(results).toEqual([[1, 'ERROR'], [2, 'SENT']]);
    expect(alerted).toEqual([[['DESTINATION_TRANSFORMER'], expect.any(String)]]);
    expect(store.updateConnectorMessageStatus).toHaveBeenCalledWith('c1', 1, 1, 'ERROR');
  });
});
