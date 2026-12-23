import { describe, it, expect, vi } from 'vitest';
import { CONTENT_TYPE } from '@galvanigraph/core-models';
import type { Result } from '@galvanigraph/core-util';
import { VmSandboxExecutor, DEFAULT_EXECUTION_OPTIONS } from '../../sandbox/sandbox-executor.js';
import { MessageProcessor, type DestinationConfig, type MessageMapChanges, type MessageStore, type PipelineConfig } from '../message-processor.js';
import { GlobalChannelMap } from '../../runtime/global-channel-map.js';
import { GlobalMapProxy } from '../../runtime/global-map-proxy.js';
import { parseStoredVariables, type DestinationMaps } from '../stored-variables.js';
import { noDeadline } from './support/no-deadline.js';

const ok = <T>(value: T): Result<T> => ({ ok: true, value, error: null }) as Result<T>;

function makeStore(): MessageStore & { readonly storeContent: ReturnType<typeof vi.fn> } {
  return {
    createMessage: vi.fn().mockResolvedValue(ok({ messageId: 1, correlationId: 'c' })),
    createConnectorMessage: vi.fn().mockResolvedValue(ok(undefined)),
    updateConnectorMessageStatus: vi.fn().mockResolvedValue(ok(undefined)),
    storeContent: vi.fn().mockResolvedValue(ok(undefined)),
    markProcessed: vi.fn().mockResolvedValue(ok(undefined)),
    enqueue: vi.fn().mockResolvedValue(ok(undefined)),
    enqueueBehind: vi.fn().mockResolvedValue(ok(false)),
    loadContent: vi.fn().mockResolvedValue(ok(null)),
    dequeue: vi.fn().mockResolvedValue(ok([])),
    release: vi.fn().mockResolvedValue(ok(undefined)),
    incrementStats: vi.fn().mockResolvedValue(ok(undefined)),
  };
}

function destination(metaDataId: number, overrides: Partial<DestinationConfig> = {}): DestinationConfig {
  return { metaDataId, name: `Dest ${String(metaDataId)}`, enabled: true, scripts: {}, queueMode: 'NEVER', ...overrides };
}

interface Ran {
  /** What each destination was sent with. */
  readonly sent: ReadonlyMap<number, Readonly<Record<string, unknown>>>;
  /** The maps it was given apart, when it was. */
  readonly maps: ReadonlyMap<number, DestinationMaps | undefined>;
  readonly store: ReturnType<typeof makeStore>;
  readonly status: string;
}

async function run(config: Partial<PipelineConfig>, executor = new VmSandboxExecutor(), sourceMap: Record<string, unknown> = {}, onSend: (metaDataId: number) => MessageMapChanges | undefined = () => undefined): Promise<Ran> {
  const store = makeStore();
  const sent = new Map<number, Readonly<Record<string, unknown>>>();
  const maps = new Map<number, DestinationMaps | undefined>();
  const processor = new MessageProcessor(executor, store, async (metaDataId, _messageId, _content, _signal, _correlationId, variables, itsMaps) => {
    sent.set(metaDataId, variables ?? {});
    maps.set(metaDataId, structuredClone(itsMaps));
    const mapChanges = onSend(metaDataId);
    return ok({ status: 'SENT' as const, content: 'ACK', ...(mapChanges ? { mapChanges } : {}) });
  }, { channelId: 'ch-1', serverId: 'srv-1', dataType: 'RAW', scripts: {}, destinations: [destination(1)], ...config }, DEFAULT_EXECUTION_OPTIONS);
  const result = await processor.processMessage({ rawContent: 'x', sourceMap }, noDeadline());
  if (!result.ok) throw result.error;
  return { sent, maps, store, status: result.value.status };
}

function stored({ store }: Ran, metaDataId: number, contentType: number): string | undefined {
  const call = store.storeContent.mock.calls.find((c) => c[2] === metaDataId && c[3] === contentType);
  return call?.[4] as string | undefined;
}

const TAKE_AWAY = [
  ['sets it to undefined with the short name', "$c('x', undefined)"],
  ['sets it to undefined', 'channelMap.x = undefined'],
  ['deletes it', 'delete channelMap.x'],
  ['puts a new object in the map\'s place', 'channelMap = {}'],
] as const;

describe('SCR-API-09: a value that a script takes out of a map', () => {
  it.each(TAKE_AWAY)('is not sent when the destination\'s transformer %s', async (_how, code) => {
    const ran = await run({ scripts: { sourceTransformer: { code: "$c('x', 'OLD');" } }, destinations: [destination(1, { scripts: { transformer: { code } } })] });

    expect(ran.sent.get(1)).toEqual({});
  });

  it('is gone for the later scripts, the later destination and the postprocessor', async () => {
    const globalChannelMap = new GlobalChannelMap();
    const ran = await run({
      scripts: {
        sourceFilter: { code: "$c('x', 'OLD'); return true;" },
        sourceTransformer: { code: 'delete channelMap.x;' },
        postprocessor: { code: "$gc('after', 'x' in channelMap);" },
      },
      destinations: [destination(1, { scripts: { transformer: { code: "$co('seen', 'x' in channelMap);" } } }), destination(2, { waitForPrevious: true })],
      globalChannelMap,
    });

    expect(ran.sent.get(1)).toEqual({ seen: false });
    expect(ran.sent.get(2)).not.toHaveProperty('x');
    expect(globalChannelMap.get('after')).toBe(false);
  });

  it('is gone from the connector map and the response map too', async () => {
    const ran = await run({
      scripts: { sourceTransformer: { code: "$r('note', 'OLD');" } },
      destinations: [destination(1, { scripts: { filter: { code: "$co('x', 'OLD'); return true;" }, transformer: { code: "$co('x', undefined); $r('note', undefined);" } } })],
    });

    expect(ran.sent.get(1)).toEqual({});
  });

  it.each(['$gc', '$g'])('is gone from the shared map of %s', async (map) => {
    const globalChannelMap = new GlobalChannelMap();
    const remove = vi.fn().mockResolvedValue(undefined);
    const globalMapProxy = new GlobalMapProxy({ save: vi.fn().mockResolvedValue(undefined), remove, onFlushError: vi.fn() });
    await run({ scripts: { sourceFilter: { code: `${map}('x', 'OLD'); return true;` }, sourceTransformer: { code: `${map}('x', undefined);` } }, globalChannelMap, globalMapProxy });
    await globalMapProxy.flush();

    expect({ ...globalChannelMap.toRecord(), ...globalMapProxy.toRecord() }).toEqual({});
    expect(remove.mock.calls).toEqual(map === '$g' ? [['x']] : []);
  });

  it('is not in what a queued destination sends with', async () => {
    const ran = await run({
      scripts: { sourceTransformer: { code: "$c('x', 'OLD'); $c('kept', 1);" } },
      destinations: [destination(1, { queueMode: 'ALWAYS', scripts: { transformer: { code: "$c('x', undefined);" } } })],
    });

    expect(parseStoredVariables(stored(ran, 1, CONTENT_TYPE.CHANNEL_MAP) ?? null)).toEqual({ kept: 1 });
  });

  it('is not in the maps that a later response transformer gets', async () => {
    const ran = await run({
      scripts: { sourceTransformer: { code: "$c('x', 'OLD'); $c('dose', NaN); $r('note', 'OLD');" } },
      destinations: [destination(1, {
        queueMode: 'ALWAYS',
        scripts: { transformer: { code: "delete channelMap.x; $r('note', undefined);" }, responseTransformer: { code: 'return $("x");' }, responseTransformerReads: ['$'] },
      })],
    });

    expect(JSON.parse(stored(ran, 1, CONTENT_TYPE.DESTINATION_MAPS) ?? 'null')).toEqual({ channelMap: { dose: 'NaN' }, connectorMap: {}, responseMap: {} });
  });

  it('comes back when the script that took it away fails', async () => {
    const ran = await run({
      scripts: { sourceTransformer: { code: "$c('x', 'OLD');" } },
      destinations: [destination(1, { scripts: { filter: { code: "delete channelMap.x; throw new Error('no');" } } }), destination(2, { waitForPrevious: true })],
    });

    expect(ran.sent.get(1)).toBeUndefined();
    expect(ran.sent.get(2)).toEqual({ x: 'OLD' });
  });

  it.each([
    ['delete sourceMap.from', "Cannot delete property 'from'"],
    ["sourceMap.from = 'B'", "Cannot assign to read only property 'from'"],
    ["$s('from', 'B')", "Cannot assign to read only property 'from'"],
    ["$s('other', 'B')", 'Cannot add property other'],
    ['sourceMap = {}', "Cannot assign to read only property 'sourceMap'"],
    ["$cfg('host', 'B')", "Cannot assign to read only property 'host'"],
    ['configMap = {}', "Cannot assign to read only property 'configMap'"],
  ])('cannot be one of a read-only map: %s is an error', async (code, reason) => {
    const ran = await run({ scripts: { sourceTransformer: { code: `${code};` } }, configMap: { host: 'A' } }, undefined, { from: 'LAB' });

    expect(ran.status).toBe('ERROR');
    expect(stored(ran, 0, CONTENT_TYPE.PROCESSING_ERROR)).toContain(reason);
    expect(ran.sent.size).toBe(0);
  });

  it.each(['function () {}', '[1]', "'text'"])('is not taken away by a map replaced by %s, which is an error', async (value) => {
    const ran = await run({
      scripts: { sourceTransformer: { code: "$c('x', 'OLD');" } },
      destinations: [destination(1, { scripts: { transformer: { code: `channelMap = ${value};` } } })],
    });

    expect(stored(ran, 1, CONTENT_TYPE.PROCESSING_ERROR)).toBe('Script error in destinationTransformer: The script replaced channelMap with a value that is not an object');
    expect(ran.sent.size).toBe(0);
  });
});

describe('PIPE-RTE-08: destinations that do not wait for each other', () => {
  const READS = "$co('saw', $c('x'));";

  it.each([
    [READS, 'delete channelMap.x;', { x: 'A', saw: 'A' }, {}],
    ['delete channelMap.x;', READS, {}, { x: 'A', saw: 'A' }],
    ["await httpFetch('https://slow.example.org'); $c('x', 'A');", "$c('x', 'B');", { x: 'A' }, { x: 'B' }],
    ["$c('x', 'B'); $r('note', 1);", "await httpFetch('https://slow.example.org'); $co('saw', $r('Dest 1') === undefined);", { x: 'B', note: 1 }, { x: 'A', saw: true }],
  ])('each send with their own changes only: %s beside %s', async (first, second, sentFirst, sentSecond) => {
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    const executor = new VmSandboxExecutor({ httpFetch: async () => { await answered; return { status: 200, statusText: 'OK', headers: {}, body: '' }; } });
    const ran = await run({
      scripts: { sourceTransformer: { code: "$c('x', 'A');" } },
      destinations: [destination(1, { scripts: { transformer: { code: first } } }), destination(2, { scripts: { transformer: { code: second } } })],
    }, executor, {}, () => { answer(); return undefined; });

    expect(Object.fromEntries(ran.sent)).toEqual({ 1: sentFirst, 2: sentSecond });
  });

  it('leave the changes of each to the postprocessor, the last destination deciding', async () => {
    const globalChannelMap = new GlobalChannelMap();
    await run({
      scripts: {
        sourceTransformer: { code: "$c('x', 'A'); $c('both', 'A'); $c('kept', 'A');" },
        postprocessor: { code: "$gc('channel', channelMap); $gc('answers', Object.keys(responseMap));" },
      },
      destinations: [
        destination(1, { scripts: { transformer: { code: "delete channelMap.x; $c('both', 1);" }, responseTransformer: { code: "$c('answered', msg);" } } }),
        destination(2, { scripts: { transformer: { code: "$c('both', 2);" } } }),
      ],
      globalChannelMap,
    });

    expect(globalChannelMap.toRecord()).toEqual({ channel: { both: 2, kept: 'A', answered: 'ACK' }, answers: ['Dest 1', 'Dest 2'] });
  });
});

describe('PIPE-RTE-09: what the script of a JavaScript destination changes in the maps', () => {
  const OWN = { channelMap: { mrn: 'A' }, connectorMap: { mrn: 'B' }, responseMap: { note: 'N' } };
  const FILL: PipelineConfig['scripts'] = { sourceTransformer: { code: "$c('mrn', 'A'); $r('note', 'N');" } };

  it.each([
    ['NEVER', true, OWN, undefined],
    ['ON_FAILURE', true, OWN, OWN],
    ['ALWAYS', true, undefined, OWN],
    ['ON_FAILURE', false, undefined, undefined],
  ] as const)('is told apart by map, so the script gets each of its own, and a queued send too: %s, runs a script: %s', async (queueMode, runsScript, given, kept) => {
    const ran = await run({ scripts: FILL, destinations: [destination(1, { queueMode, runsScript, scripts: { transformer: { code: "$co('mrn', 'B');" } } })] });

    expect(ran.maps.get(1)).toEqual(given);
    expect(JSON.parse(stored(ran, 1, CONTENT_TYPE.DESTINATION_MAPS) ?? 'null')).toEqual(kept ?? null);
  });

  it('goes to the destination that waits for it and the postprocessor, and not to one beside it that is sent later', async () => {
    const globalChannelMap = new GlobalChannelMap();
    let answer: () => void = () => undefined;
    const waited = new Promise<void>((resolve) => { answer = resolve; });
    const executor = new VmSandboxExecutor({ httpFetch: async () => { await waited; return { status: 200, statusText: 'OK', headers: {}, body: '' }; } });
    const ran = await run({
      scripts: {
        sourceTransformer: { code: "$c('draft', 'D'); $c('kept', 'K');" },
        postprocessor: { code: "$gc('channel', channelMap); $gc('note', $r('note'));" },
      },
      destinations: [destination(1), destination(2, { waitForPrevious: true, scripts: { transformer: { code: "$co('note', $r('note')); $co('step', $co('step') ?? 'its own');" } } }),
        destination(3, { scripts: { transformer: { code: "await httpFetch('https://slow.example.org');" } } })],
      globalChannelMap,
    }, executor, {}, (metaDataId) => {
      if (metaDataId === 2) answer();
      return metaDataId !== 1 ? undefined : {
        channelMap: { set: [['orderId', 7]], removed: ['draft'] }, connectorMap: { set: [['step', 'of the first']], removed: [] }, responseMap: { set: [['note', 'N']], removed: [] },
      };
    });

    expect(ran.sent.get(2)).toEqual({ kept: 'K', orderId: 7, note: 'N', step: 'its own', 'Dest 1': { status: 'SENT', content: 'ACK' } });
    expect(ran.sent.get(3)).toEqual({ draft: 'D', kept: 'K' });
    expect(globalChannelMap.toRecord()).toEqual({ channel: { kept: 'K', orderId: 7 }, note: 'N' });
  });
});

describe('SCR-API-10: a value that JSON would write as null in a map', () => {
  const NAMED = [
    ['NaN', 'NaN'],
    ['Infinity', 'Infinity'],
    ['-Infinity', '-Infinity'],
    ["new Date('?')", 'Invalid Date'],
    ['new Number(NaN)', 'NaN'],
    ['Object(Infinity)', 'Infinity'],
  ] as const;

  it.each(NAMED)('%s is sent by its name, from the queue too', async (code, name) => {
    const ran = await run({
      scripts: { sourceTransformer: { code: `$c('dose', ${code}); $r('list', [1, ${code}, null]); $c('none', null);` } },
      destinations: [destination(1, { queueMode: 'ON_FAILURE', scripts: { transformer: { code: `$co('in', { deep: { dose: ${code} } });` } } })],
    });

    const variables = ran.sent.get(1);
    expect(variables).toMatchObject({ dose: name, list: [1, name, null], in: { deep: { dose: name } } });
    expect(parseStoredVariables(stored(ran, 1, CONTENT_TYPE.CHANNEL_MAP) ?? null)).toEqual(variables);
  });

  it.each(NAMED)('%s is kept by its name in both shared maps', async (code, name) => {
    const globalChannelMap = new GlobalChannelMap();
    const save = vi.fn().mockResolvedValue(undefined);
    const globalMapProxy = new GlobalMapProxy({ save, remove: vi.fn().mockResolvedValue(undefined), onFlushError: vi.fn() });
    globalMapProxy.set({ key: 'x', value: 'null', isJson: true });
    await run({ scripts: { sourceTransformer: { code: `$gc('x', ${code}); $g('x', ${code});` } }, globalChannelMap, globalMapProxy });
    await globalMapProxy.flush();

    expect(globalChannelMap.get('x')).toBe(name);
    expect(save.mock.calls).toEqual([['x', name, false]]);
  });

  it('is in the map of the next script as text that reads as the same value', async () => {
    const ran = await run({
      scripts: {
        sourceFilter: { code: "$c('dose', NaN); $c('most', Infinity); $c('when', new Date('?')); return true;" },
        sourceTransformer: { code: "$c('same', isNaN($c('dose')) && Number($c('most')) === Infinity && isNaN(new Date($c('when'))));" },
      },
    });

    expect(ran.sent.get(1)).toMatchObject({ same: true });
  });

  it('leaves null, a date that is valid and an object of the script\'s own as they are', async () => {
    const ran = await run({
      scripts: { sourceTransformer: { code: "$c('a', { none: null, when: new Date(0), boxed: new Number(5), own: { toJSON() { return null; } } });" } },
    });

    expect(ran.sent.get(1)).toEqual({ a: { none: null, when: '1970-01-01T00:00:00.000Z', boxed: 5, own: null } });
  });
});

describe('SHR-MAP-06: messages of one channel that run at the same time', () => {
  it('each count in the global channel map and the global map', async () => {
    const globalChannelMap = new GlobalChannelMap();
    const globalMapProxy = new GlobalMapProxy({ save: async () => undefined, remove: async () => undefined, onFlushError: () => undefined });
    const sourceFilter = { code: "$gc('n', ($gc('n') || 0) + 1); $g('all', ($g('all') || 0) + 1); return true;" };
    await Promise.all(Array.from({ length: 8 }, () => run({ globalChannelMap, globalMapProxy, scripts: { sourceFilter } })));
    expect([globalChannelMap.get('n'), globalMapProxy.toRecord()]).toEqual([8, { all: 8 }]);
  });
});
