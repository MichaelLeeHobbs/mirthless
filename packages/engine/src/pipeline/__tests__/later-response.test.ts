// A response transformer runs for every delivery, with the maps the message was routed with (D-494).

import { describe, it, expect, vi } from 'vitest';
import { CONTENT_TYPE } from '@galvanigraph/core-models';
import type { Result } from '@galvanigraph/core-util';
import { MessageProcessor, type DestinationConfig, type DestinationResponse, type MessageMapChanges, type MessageStore, type PipelineConfig, type ProcessedMessage, type StoreReadFailure } from '../message-processor.js';
import { GlobalChannelMap } from '../../runtime/global-channel-map.js';
import { QueueConsumer } from '../../runtime/queue-consumer.js';
import { DestinationRedispatcher } from '../../runtime/destination-redispatcher.js';
import { DEFAULT_EXECUTION_OPTIONS, VmSandboxExecutor } from '../../sandbox/sandbox-executor.js';
import { noDeadline } from './support/no-deadline.js';
import { UNIT_WAIT } from '../../../../test-limits.js';

const CHANNEL = '00000000-0000-0000-0000-000000000001';
const MESSAGE = 1;
const LAB = 1;
const ALL = ['channelMap', 'connectorMap', 'responseMap'];

function ok<T>(value: T): Result<T> {
  return { ok: true, value, error: null } as Result<T>;
}

function failed(message: string): Result<never> {
  return { ok: false, value: null, error: new Error(message) } as unknown as Result<never>;
}

interface Kept extends MessageStore {
  readonly status: Map<number, string>;
  of(metaDataId: number, contentType: number): string | undefined;
  drop(metaDataId: number, contentType: number): void;
}

function memoryStore(): Kept {
  const contents = new Map<string, string>();
  const status = new Map<number, string>();
  const at = (metaDataId: number, contentType: number): string => `${String(metaDataId)}/${String(contentType)}`;
  const done = async (): Promise<Result<void>> => ok(undefined);
  const setStatus = async (_c: string, _m: number, metaDataId: number, next: string): Promise<Result<void>> => {
    status.set(metaDataId, next);
    return ok(undefined);
  };
  return {
    status,
    of: (metaDataId, contentType) => contents.get(at(metaDataId, contentType)),
    drop: (metaDataId, contentType) => { contents.delete(at(metaDataId, contentType)); },
    createMessage: async () => ok({ messageId: MESSAGE, correlationId: 'c' }),
    createConnectorMessage: async (_c, _m, metaDataId, _name, next) => setStatus(_c, _m, metaDataId, next),
    updateConnectorMessageStatus: setStatus,
    release: setStatus,
    enqueue: async (c, m, metaDataId) => setStatus(c, m, metaDataId, 'QUEUED'),
    enqueueBehind: async () => ok(false),
    dequeue: async (channelId, metaDataId) =>
      ok(status.get(metaDataId) === 'QUEUED' ? [{ channelId, messageId: MESSAGE, metaDataId, sendAttempts: 0 }] : []),
    storeContent: async (_c, _m, metaDataId, contentType, content) => {
      contents.set(at(metaDataId, contentType), content);
      return ok(undefined);
    },
    loadContent: async (_c, _m, metaDataId, contentType) => ok(contents.get(at(metaDataId, contentType)) ?? null),
    removeContent: async (_c, _m, metaDataId, ...contentTypes) => {
      for (const contentType of contentTypes) contents.delete(at(metaDataId, contentType));
      return ok(undefined);
    },
    markProcessed: done,
    incrementStats: done,
  };
}

/** The source and the destination each give `mrn` a value of their own. */
function lab(script: string, overrides: Partial<DestinationConfig> = {}, reads: readonly string[] = ALL): DestinationConfig {
  return {
    metaDataId: LAB, name: 'Lab', enabled: true, queueMode: 'NEVER',
    scripts: {
      transformer: { code: "connectorMap.mrn = 'of the destination'; responseMap.earlier = 'kept';" },
      responseTransformer: { code: script },
      responseTransformerReads: reads,
    },
    ...overrides,
  };
}

const READS_ALL = "return [msg, channelMap.mrn, connectorMap.mrn, responseMap.earlier, responseMap.Lab.content, rawData, sourceMap.from].join('|');";
const TRANSFORMED = 'ACK|of the source|of the destination|kept|ACK|the message|clinic';

type Delivery = 'direct' | 'from the queue' | 'after a server stop';

interface Run {
  readonly store: Kept;
  readonly alerts: string[];
  readonly unread: StoreReadFailure[];
  readonly send: ReturnType<typeof vi.fn>;
  readonly halt: () => Promise<void>;
  readonly queue: QueueConsumer;
  readonly recovery: DestinationRedispatcher;
  readonly deliver: () => Promise<void>;
}

/** The message routed, and not sent yet unless it is sent directly. */
async function routed(delivery: Delivery, destination: DestinationConfig, overrides: Partial<PipelineConfig> = {}, answer: Partial<DestinationResponse> = {}): Promise<Run> {
  const store = memoryStore();
  const alerts: string[] = [];
  const unread: StoreReadFailure[] = [];
  const onError: PipelineConfig['onError'] = async ({ errorMessage }) => { alerts.push(errorMessage); };
  const destinations = [{ ...destination, queueMode: delivery === 'from the queue' ? 'ALWAYS' as const : 'NEVER' as const }];
  const send = vi.fn().mockResolvedValue(ok({ status: 'SENT', content: 'ACK', ...answer }));
  if (delivery === 'after a server stop') send.mockImplementationOnce(() => { throw new Error('the server stopped'); });
  const processor = new MessageProcessor(new VmSandboxExecutor(), store, send, {
    channelId: CHANNEL, serverId: 's', dataType: 'RAW', scripts: { sourceTransformer: { code: "channelMap.mrn = 'of the source';" } }, destinations, onError, onReadFailure: (failure) => { unread.push(failure); }, ...overrides,
  }, DEFAULT_EXECUTION_OPTIONS);
  await processor.processMessage({ rawContent: 'the message', sourceMap: { from: 'clinic' } }, noDeadline());
  if (delivery !== 'direct') alerts.length = 0;
  const { transformLaterResponse: transformResponse } = processor;
  const queue = new QueueConsumer(
    { channelId: CHANNEL, metaDataId: LAB, serverId: 's', retryCount: 0, retryIntervalMs: 0, batchSize: 1, pollIntervalMs: 1, onError, transformResponse }, store, send,
  );
  const recovery = new DestinationRedispatcher({
    channelId: CHANNEL, serverId: 's', store, send, destinations, isForItsNumber: async () => ok(true), variablesUsed: () => [], transformResponse,
    runSignal: noDeadline(), haltSignal: noDeadline(), onError, onFailed: vi.fn(), onStoreFailure: vi.fn(),
  });
  const deliver = async (): Promise<void> => {
    if (delivery === 'from the queue') await queue.poll();
    if (delivery === 'after a server stop') expect(await recovery.redispatch({ messageId: MESSAGE, metaDataId: LAB, status: 'RECEIVED' })).toMatchObject({ ok: true, value: 'SENT' });
  };
  return { store, alerts, unread, send, halt: () => queue.halt(), queue, recovery, deliver };
}

const LATER = ['from the queue', 'after a server stop'] as const;

describe('A response transformer', () => {
  it.each(['direct', ...LATER] as const)('reads each map as the message was routed with it: %s', async (delivery) => {
    const { store, alerts, deliver } = await routed(delivery, lab(READS_ALL));
    await deliver();

    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe(TRANSFORMED);
    expect(store.of(LAB, CONTENT_TYPE.RESPONSE)).toBe('ACK');
    expect(store.status.get(LAB)).toBe('SENT');
    expect(alerts).toEqual([]);
  });

  it.each(['direct', ...LATER] as const)('reads what the script of a JavaScript destination changed, with the answer of the destination in place: %s (#728)', async (delivery) => {
    const set = (key: string, value: unknown): MessageMapChanges['channelMap'] => ({ set: [[key, value]], removed: [] });
    const { store, deliver } = await routed(delivery, lab("return [$c('mrn') ?? 'gone', $c('orderId'), $co('mrn'), $co('step'), $r('earlier'), $r('Lab').content].join('|');"), {}, {
      mapChanges: { channelMap: { set: [['orderId', 7]], removed: ['mrn'] }, connectorMap: set('step', 'ordered'), responseMap: set('Lab', 'of the script') },
    });
    await deliver();

    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe('gone|7|of the destination|ordered|kept|ACK');
  });

  it.each(['direct', ...LATER] as const)('CONN-HTTP-06: reads the status and the headers of an HTTP answer: %s (#342)', async (delivery) => {
    const { store, deliver } = await routed(delivery, lab("const { statusCode, headers } = $r('Lab'); return statusCode + ' ' + headers.location + ' ' + headers['x-warning'].length;"), {}, {
      statusCode: 404, headers: { location: '/orders/7', 'x-warning': ['late', 'partial'] },
    });
    await deliver();

    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe('404 /orders/7 2');
  });

  it('CONN-HTTP-06: leaves them for the postprocessor and a destination that waits for this one (#342)', async () => {
    const read = "$r('Lab').statusCode + ' ' + $r('Lab').headers.location";
    const globalChannelMap = new GlobalChannelMap();
    const { store } = await routed('direct', lab('return msg;'), {
      globalChannelMap,
      scripts: { postprocessor: { code: `globalChannelMap.seen = ${read};` } },
      destinations: [
        { metaDataId: LAB, name: 'Lab', enabled: true, queueMode: 'NEVER', scripts: {} },
        { metaDataId: 2, name: 'Archive', enabled: true, queueMode: 'NEVER', waitForPrevious: true, scripts: { transformer: { code: `return ${read};` } } },
      ],
    }, { statusCode: 201, headers: { location: '/orders/7' } });

    expect(store.of(2, CONTENT_TYPE.SENT)).toBe('201 /orders/7');
    expect(globalChannelMap.toRecord()).toEqual({ seen: '201 /orders/7' });
  });

  it.each(['direct', ...LATER] as const)('that fails leaves the message delivered, with the reason and an alert: %s', async (delivery) => {
    const { store, alerts, deliver } = await routed(delivery, lab("throw new Error('no such code');"));
    await deliver();

    expect(store.status.get(LAB)).toBe('SENT');
    expect(store.of(LAB, CONTENT_TYPE.PROCESSING_ERROR)).toMatch(/^Script error in responseTransformer: .*no such code/);
    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBeUndefined();
    expect(alerts).toEqual([expect.stringMatching(/^Response transformer error in message 1: .*no such code/)]);
  });

  it.each(LATER)('says that the maps were not kept rather than run without them: %s', async (delivery) => {
    const { store, alerts, deliver } = await routed(delivery, lab(READS_ALL, {}, ['$c', '$co']));
    store.drop(LAB, CONTENT_TYPE.DESTINATION_MAPS);
    await deliver();

    expect(store.of(LAB, CONTENT_TYPE.PROCESSING_ERROR)).toContain('($c, $co), and they were not kept');
    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBeUndefined();
    expect(store.status.get(LAB)).toBe('SENT');
    expect(alerts).toHaveLength(1);
  });

  it.each(LATER)('that reads no map needs none kept: %s', async (delivery) => {
    const { store, deliver } = await routed(delivery, lab("return 'read ' + msg;", {}, []));
    expect(store.of(LAB, CONTENT_TYPE.DESTINATION_MAPS)).toBeUndefined();
    await deliver();

    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe('read ACK');
  });

  it('runs before the message reads SENT, from the queue', async () => {
    const { store, deliver } = await routed('from the queue', lab('return msg;'));
    const { storeContent } = store;
    let during: string | undefined;
    store.storeContent = async (c, m, metaDataId, contentType, content, dataType) => {
      if (contentType === CONTENT_TYPE.RESPONSE_TRANSFORMED) during = store.status.get(LAB);
      return storeContent(c, m, metaDataId, contentType, content, dataType);
    };
    await deliver();

    expect(during).toBe('QUEUED');
    expect(store.status.get(LAB)).toBe('SENT');
  });

  it('that a halt ends leaves the message delivered, and sent once', async () => {
    const { store, send, halt, deliver } = await routed('from the queue', lab('await new Promise(() => {});'));
    const delivering = deliver();
    await vi.waitFor(() => { expect(store.of(LAB, CONTENT_TYPE.RESPONSE)).toBe('ACK'); }, UNIT_WAIT);
    await halt();
    await delivering;

    expect(store.status.get(LAB)).toBe('SENT');
    expect(store.of(LAB, CONTENT_TYPE.PROCESSING_ERROR)).toContain('responseTransformer');
    expect(send).toHaveBeenCalledOnce();
  });

  it('that runs removes why an earlier delivery of the same message failed', async () => {
    const { store, deliver } = await routed('from the queue', lab('return msg;'));
    await store.storeContent(CHANNEL, MESSAGE, LAB, CONTENT_TYPE.PROCESSING_ERROR, 'of the first delivery', 'TEXT');
    await deliver();

    expect(store.of(LAB, CONTENT_TYPE.PROCESSING_ERROR)).toBeUndefined();
    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe('ACK');
  });

  it('replaces what it left at an earlier delivery of the same message', async () => {
    const { store, deliver } = await routed('from the queue', lab("if (msg === 'ACK') throw new Error('refused'); return msg;"));
    await store.storeContent(CHANNEL, MESSAGE, LAB, CONTENT_TYPE.RESPONSE_TRANSFORMED, 'of the first delivery', 'RAW');
    await deliver();

    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBeUndefined();
    expect(store.of(LAB, CONTENT_TYPE.PROCESSING_ERROR)).toContain('refused');
  });

  it.each([
    ['the maps are not JSON', LAB, CONTENT_TYPE.DESTINATION_MAPS, '{', "are not the message's maps"],
    ['a map is missing', LAB, CONTENT_TYPE.DESTINATION_MAPS, '{"channelMap":{}}', "are not the message's maps"],
    ['the source map is not an object', 0, CONTENT_TYPE.SOURCE_MAP, '[]', 'source map is not a JSON object'],
  ])('does not run on what is stored wrongly: %s', async (_what, metaDataId, contentType, text, why) => {
    const { store, deliver } = await routed('from the queue', lab(READS_ALL));
    await store.storeContent(CHANNEL, MESSAGE, metaDataId, contentType, text, 'JSON');
    await deliver();

    expect(store.of(LAB, CONTENT_TYPE.PROCESSING_ERROR)).toContain(why);
    expect(store.status.get(LAB)).toBe('SENT');
  });

  it('gets an empty source map where none was stored, and no raw message is an error', async () => {
    const { store, deliver } = await routed('from the queue', lab('return Object.keys(sourceMap).length + rawData;'));
    store.drop(0, CONTENT_TYPE.SOURCE_MAP);
    await deliver();
    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe('0the message');

    store.status.set(LAB, 'QUEUED');
    store.drop(0, CONTENT_TYPE.RAW);
    await deliver();
    expect(store.of(LAB, CONTENT_TYPE.PROCESSING_ERROR)).toContain('the raw message is not stored');
  });

  it('that cannot read what is stored says so, and the message is not sent again', async () => {
    const { store, unread, deliver } = await routed('from the queue', lab(READS_ALL));
    const { loadContent } = store;
    const down = failed('db down');
    store.loadContent = async (c, m, metaDataId, contentType) =>
      (contentType === CONTENT_TYPE.RAW ? down : loadContent(c, m, metaDataId, contentType));
    await deliver();

    expect(store.of(LAB, CONTENT_TYPE.PROCESSING_ERROR)).toBe('The responseTransformer did not run: the raw message could not be read: db down');
    expect(unread).toEqual([expect.objectContaining({ messageId: MESSAGE, metaDataId: LAB, error: down.error, errorMessage: expect.stringContaining('the raw message could not be read') })]);
    expect(store.status.get(LAB)).toBe('SENT');
  });

  it('sends nothing when its maps cannot be stored', async () => {
    const store = memoryStore();
    const { storeContent } = store;
    store.storeContent = async (c, m, metaDataId, contentType, content, dataType) =>
      (contentType === CONTENT_TYPE.DESTINATION_MAPS ? failed('db down') : storeContent(c, m, metaDataId, contentType, content, dataType));
    const send = vi.fn();
    await new MessageProcessor(new VmSandboxExecutor(), store, send, {
      channelId: CHANNEL, serverId: 's', dataType: 'RAW', scripts: {}, destinations: [lab(READS_ALL)],
    }, DEFAULT_EXECUTION_OPTIONS).processMessage({ rawContent: 'the message', sourceMap: {} }, noDeadline());

    expect(send).not.toHaveBeenCalled();
    expect(store.status.get(LAB)).toBe('ERROR');
  });
});

describe('CONN-DST-18: what an earlier answer left with the message (#759)', () => {
  const LEFT = [CONTENT_TYPE.RESPONSE_TRANSFORMED, CONTENT_TYPE.PROCESSING_ERROR, CONTENT_TYPE.RESPONSE_ERROR];
  const left = (store: Kept): unknown[] => LEFT.map((contentType) => store.of(LAB, contentType));
  const WITHOUT_TRANSFORMER = lab('', { scripts: {} });

  async function answeredBefore(delivery: Delivery): Promise<Run & { readonly refuseWith: (refused: DestinationResponse) => Promise<void> }> {
    const run = await routed(delivery, WITHOUT_TRANSFORMER);
    await run.store.storeContent(CHANNEL, MESSAGE, LAB, CONTENT_TYPE.RESPONSE, 'an earlier ACK', 'TEXT');
    for (const contentType of LEFT) await run.store.storeContent(CHANNEL, MESSAGE, LAB, contentType, 'of an earlier answer', 'TEXT');
    const refuseWith = async (refused: DestinationResponse): Promise<void> => {
      run.send.mockReset().mockResolvedValue(ok(refused));
      if (delivery === 'from the queue') await run.queue.poll();
      else await run.recovery.redispatch({ messageId: MESSAGE, metaDataId: LAB, status: 'RECEIVED' });
    };
    return { ...run, refuseWith };
  }

  it.each(LATER)('goes with a new answer, also when the destination has no response transformer any more: %s', async (delivery) => {
    const { store, deliver } = await answeredBefore(delivery);
    await deliver();

    expect(store.of(LAB, CONTENT_TYPE.RESPONSE)).toBe('ACK');
    expect(left(store)).toEqual([undefined, undefined, undefined]);
  });

  it.each(LATER.flatMap((delivery) => [
    [delivery, 'that no queue sends again', { final: true as const }],
    [delivery, 'that a queue sends again (#763)', {}],
  ] as const))('goes with a refusal, %s, %s', async (delivery, _which, final) => {
    const { store, refuseWith } = await answeredBefore(delivery);
    await refuseWith({ status: 'ERROR', content: 'NAK', errorMessage: 'refused', ...final });

    expect(store.of(LAB, CONTENT_TYPE.RESPONSE)).toBe('NAK');
    expect(left(store)).toEqual([undefined, undefined, undefined]);
  });

  it.each(LATER)('goes with a new answer that could not be read as it was sent, whose flag is kept: %s', async (delivery) => {
    const { store, send, deliver } = await answeredBefore(delivery);
    send.mockReset().mockResolvedValue(ok({ status: 'SENT', content: 'ACK', charsetError: 'not UTF-8' }));
    await deliver();

    expect(left(store)).toEqual([undefined, undefined, 'not UTF-8']);
  });

  it.each(LATER.flatMap((delivery) => [
    [delivery, 'that no queue sends again', { final: true as const }],
    [delivery, 'that a queue sends again', {}],
  ] as const))('goes, the response too, with a refusal without content that is the partner\'s, %s, %s (#763)', async (delivery, _which, final) => {
    const { store, refuseWith } = await answeredBefore(delivery);
    await refuseWith({ status: 'ERROR', content: '', errorMessage: 'HTTP 500', answered: true, ...final });

    expect([store.of(LAB, CONTENT_TYPE.RESPONSE), ...left(store)]).toEqual([undefined, undefined, undefined, undefined]);
    expect(store.of(LAB, CONTENT_TYPE.ERROR)).toBe('HTTP 500');
  });

  it.each(LATER)('stays, the response too, when nothing was sent because it never can be: %s (#763)', async (delivery) => {
    const { store, refuseWith } = await answeredBefore(delivery);
    await refuseWith({ status: 'ERROR', content: '', errorMessage: 'nothing was sent', final: true });

    expect([store.of(LAB, CONTENT_TYPE.RESPONSE), ...left(store)]).toEqual(['an earlier ACK', 'of an earlier answer', 'of an earlier answer', 'of an earlier answer']);
    expect(store.of(LAB, CONTENT_TYPE.ERROR)).toBe('nothing was sent');
  });

  it.each([
    ['its content', { content: 'NAK' }, 'NAK'],
    ['nothing without content', { content: '', answered: true as const }, undefined],
  ])('is not there for a direct send, whose refusal is shown as %s (#763)', async (_what, refused, response) => {
    const store = memoryStore();
    await new MessageProcessor(new VmSandboxExecutor(), store, vi.fn().mockResolvedValue(ok({ status: 'ERROR', errorMessage: 'refused', ...refused })), {
      channelId: CHANNEL, serverId: 's', dataType: 'RAW', scripts: {}, destinations: [WITHOUT_TRANSFORMER],
    }, DEFAULT_EXECUTION_OPTIONS).processMessage({ rawContent: 'the message', sourceMap: {} }, noDeadline());

    expect([store.of(LAB, CONTENT_TYPE.RESPONSE), ...left(store)]).toEqual([response, undefined, undefined, undefined]);
    expect(store.of(LAB, CONTENT_TYPE.ERROR)).toBe('refused');
  });

  it('stays while no new answer has come', async () => {
    const { store, send, queue } = await answeredBefore('from the queue');
    send.mockReset().mockResolvedValue({ ok: false, value: null, error: new Error('refused the connection') } as unknown as Result<DestinationResponse>);
    await queue.poll();

    expect(left(store)).toEqual(['of an earlier answer', 'of an earlier answer', 'of an earlier answer']);
  });
});

describe('CONN-DST-17: an answer that could not be read as it was sent (#722)', () => {
  const FAULT = 'Payload is not valid UTF-8';
  const answered = (charsetError?: string, refused?: { readonly final?: true }): Result<DestinationResponse> => ok({
    status: refused ? 'ERROR' : 'SENT', content: 'P\ufffd', ...(refused ? { errorMessage: 'refused', ...refused } : {}), ...(charsetError === undefined ? {} : { charsetError }),
  });

  /** After a server stop, the first call is the one that the stop interrupts. */
  function answer(send: Run['send'], delivery: Delivery, result: Result<DestinationResponse>): void {
    if (delivery === 'after a server stop') send.mockResolvedValue(result);
    else send.mockReset().mockResolvedValue(result);
  }

  it.each(LATER)('is flagged with the message and for its response transformer: %s', async (delivery) => {
    const { store, send, deliver } = await routed(delivery, lab("return responseMap.Lab.charsetError ?? 'readable';"));
    answer(send, delivery, answered(FAULT));
    await deliver();

    expect(store.of(LAB, CONTENT_TYPE.RESPONSE)).toBe('P\ufffd');
    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_ERROR)).toBe(FAULT);
    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe(FAULT);
    expect(store.status.get(LAB)).toBe('SENT');
  });

  it.each(LATER)('leaves no flag of an earlier answer when this one could be read: %s', async (delivery) => {
    const { store, deliver } = await routed(delivery, lab("return responseMap.Lab.charsetError ?? 'readable';"));
    await store.storeContent(CHANNEL, MESSAGE, LAB, CONTENT_TYPE.RESPONSE_ERROR, FAULT, 'TEXT');
    await deliver();

    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_ERROR)).toBeUndefined();
    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBe('readable');
  });

  it.each(LATER)('is flagged when it is a refusal, which stays one: %s', async (delivery) => {
    const { store, send, queue, recovery } = await routed(delivery, lab('return msg;'));
    answer(send, delivery, answered(FAULT, { final: true }));
    if (delivery === 'from the queue') await queue.poll();
    else await recovery.redispatch({ messageId: MESSAGE, metaDataId: LAB, status: 'RECEIVED' });

    expect(store.status.get(LAB)).toBe('ERROR');
    expect(store.of(LAB, CONTENT_TYPE.RESPONSE)).toBe('P\ufffd');
    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_ERROR)).toBe(FAULT);
    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_TRANSFORMED)).toBeUndefined();
  });

  async function direct(result: Result<DestinationResponse>, overrides: Partial<PipelineConfig> = {}): Promise<{ readonly store: Kept; readonly processed: ProcessedMessage }> {
    const store = memoryStore();
    const processed = await new MessageProcessor(new VmSandboxExecutor(), store, async () => result, {
      channelId: CHANNEL, serverId: 's', dataType: 'RAW', scripts: {}, destinations: [lab("return responseMap.Lab.charsetError ?? 'readable';")], ...overrides,
    }, DEFAULT_EXECUTION_OPTIONS).processMessage({ rawContent: 'the message', sourceMap: {} }, noDeadline());
    return { store, processed: processed.value! };
  }

  it('is flagged at a direct send, also for whoever gets the answer as the response', async () => {
    const { store, processed } = await direct(answered(FAULT));

    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_ERROR)).toBe(FAULT);
    expect(processed).toMatchObject({ status: 'SENT', response: FAULT, charsetError: FAULT });
  });

  it('is flagged at a direct send that is refused', async () => {
    const { store, processed } = await direct(answered(FAULT, {}));

    expect(store.of(LAB, CONTENT_TYPE.RESPONSE)).toBe('P\ufffd');
    expect(store.of(LAB, CONTENT_TYPE.RESPONSE_ERROR)).toBe(FAULT);
    expect(processed.status).toBe('ERROR');
  });

  it.each([
    ['the answer could be read', undefined, {}, 'readable'],
    ['the response is that of the postprocessor', FAULT, { responseSource: { kind: 'POSTPROCESSOR' }, scripts: { postprocessor: { code: "return 'own';" } } }, 'own'],
  ] as const)('is no flag of the response when %s', async (_when, fault, overrides, response) => {
    const { processed } = await direct(answered(fault), overrides);

    expect(processed.response).toBe(response);
    expect(processed).not.toHaveProperty('charsetError');
  });
});
