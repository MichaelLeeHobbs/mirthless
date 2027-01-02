// What a channel that answers on receipt does around the run of a message (#718). The runs themselves are
// in test/integration/on-receipt.itest.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONTENT_TYPE } from '@galvanigraph/core-models';
import { bundleOf } from '../../../test/deployment-bundle.js';
import { UNIT_WAIT } from '../../../../test-limits.js';

const calls = vi.hoisted((): string[] => []);
const send = vi.hoisted(() => vi.fn());
type Dispatcher = (raw: { readonly content: string; readonly sourceMap: Record<string, unknown> }) => Promise<unknown>;
const received = vi.hoisted(() => ({ dispatch: undefined as Dispatcher | undefined, lossHandler: {} as Record<string, unknown> }));

vi.mock('@galvanigraph/connectors', () => {
  const done = { ok: true, value: undefined, error: null };
  const lifecycle = (): Record<string, unknown> => Object.fromEntries(['onDeploy', 'onStart', 'onStop', 'onHalt', 'onUndeploy'].map((name) => [name, async () => done]));
  return {
    isHandedOn: () => false,
    withHopsOf: (_sourceMap: unknown, work: () => unknown) => work(),
    withCorrelationId: (_id: unknown, work: () => unknown) => work(),
    createSourceConnector: () => ({ ...lifecycle(), ...received.lossHandler, setDispatcher: (dispatch: Dispatcher) => { received.dispatch = dispatch; } }),
    createDestinationConnector: () => ({ ...lifecycle(), variablesUsed: () => [], send }),
    DISPATCH_STATUS: { PROCESSED: 'PROCESSED', FILTERED: 'FILTERED', ERROR: 'ERROR' },
  };
});

const ms = vi.hoisted(() => ({
  getLatestMessageId: vi.fn(), getConnectorMessages: vi.fn(), loadContent: vi.fn(), unfinishedIds: vi.fn(), receiveMessages: vi.fn(),
  countRun: vi.fn(), giveBackRuns: vi.fn(), resetToReceived: vi.fn(), storeContent: vi.fn(), updateConnectorMessageStatus: vi.fn(),
  incrementStats: vi.fn(), markProcessed: vi.fn(), resetPending: vi.fn(), waitingByDestination: vi.fn(), finalizeMessage: vi.fn(), hasSourceError: vi.fn(),
  createConnectorMessage: vi.fn(), enqueue: vi.fn(), isFullyDelivered: vi.fn(), storeScriptLog: vi.fn(), isForItsNumber: vi.fn(), removeContent: vi.fn(),
}));
vi.mock('../message.service.js', () => ({ MessageService: ms }));

const EMPTY = vi.hoisted(() => ({ ok: true, value: [], error: null }));
vi.mock('../global-map.service.js', () => ({
  GlobalMapService: { list: vi.fn().mockResolvedValue(EMPTY), persist: vi.fn(), persistRemoval: vi.fn(), onChange: vi.fn() },
}));
vi.mock('../config-map.service.js', () => ({ ConfigMapService: { list: vi.fn().mockResolvedValue(EMPTY) } }));
const alert = vi.hoisted(() => ({
  id: 'a1', name: 'Any error', enabled: true, channelIds: [], trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: null },
  actions: [{ actionType: 'EMAIL', recipients: ['oncall@example.com'], properties: null }],
  subjectTemplate: null, bodyTemplate: '${errorMessage}', reAlertIntervalMs: null, maxAlerts: null,
}));
vi.mock('../alert.service.js', () => ({ AlertService: { listEnabled: vi.fn().mockResolvedValue({ ok: true, value: [alert], error: null }), onChange: vi.fn() } }));
const sendMail = vi.hoisted(() => vi.fn());
vi.mock('../email.service.js', () => ({ EmailService: { sendMail } }));
/** Each alert is on record before it is sent. */
vi.mock('../alert-delivery.service.js', () => ({ AlertDeliveryService: { report: vi.fn(), opened: async () => undefined, delivered: async () => undefined } }));
vi.mock('../../lib/logger.js', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../config/index.js', () => ({ config: { LOG_LEVEL: 'info', NODE_ENV: 'test' } }));

const { EngineManager } = await import('../../engine.js');

const CHANNEL_ID = '00000000-0000-0000-0000-000000000001';
const ok = <T>(value: T): { ok: true; value: T; error: null } => ({ ok: true, value, error: null });
const failed = (message: string): { ok: false; value: null; error: Error } => ({ ok: false, value: null, error: new Error(message) });

let engine: InstanceType<typeof EngineManager>;
let waiting: number[];

async function started(settings: Record<string, unknown> = {}): Promise<void> {
  await engine.deploy(bundleOf({
    id: CHANNEL_ID, name: 'Images', enabled: true, sourceConnectorType: 'DICOM', sourceConnectorProperties: {}, responseMode: 'AUTO_BEFORE',
    inboundDataType: 'RAW', outboundDataType: 'RAW', messageStorageMode: 'DEVELOPMENT', encryptData: false, metadataColumns: [],
    destinations: [{ id: 'd1', metaDataId: 1, name: 'PACS', enabled: true, connectorType: 'HTTP', properties: {}, queueMode: 'NEVER' }],
    scripts: [], filters: [], transformers: [], ...settings,
  } as never));
  const { runtime, receiptQueue } = engine.getRuntime(CHANNEL_ID)!;
  await runtime.start();
  receiptQueue!.start();
}

const alerts = (): string[] => sendMail.mock.calls.map((call) => JSON.stringify(call));

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  waiting = [7];
  engine = new EngineManager('test-server');
  for (const fn of Object.values(ms)) fn.mockResolvedValue(ok(undefined));
  sendMail.mockResolvedValue(ok(undefined));
  send.mockImplementation(async () => { calls.push('sent'); return ok({ status: 'SENT', content: 'ACK' }); });
  ms.getLatestMessageId.mockResolvedValue(ok(0));
  ms.waitingByDestination.mockResolvedValue(EMPTY);
  ms.unfinishedIds.mockImplementation(async (_id: string, except: readonly number[]) => ok(waiting.filter((id) => !except.includes(id))));
  ms.getConnectorMessages.mockImplementation(async (_id: string, messageId: number) => ok([{ messageId, metaDataId: 0, status: 'RECEIVED', connectorName: 'Source' }]));
  ms.countRun.mockResolvedValue(ok(0));
  ms.resetToReceived.mockImplementation(async (_id: string, messageId: number) => ok({ messageId, correlationId: '00000000-0000-0000-0000-000000000099' }));
  ms.loadContent.mockImplementation(async (_id: string, _message: number, _connector: number, type: number) => ok(type === CONTENT_TYPE.SOURCE_MAP ? '{}' : type === CONTENT_TYPE.CHANNEL_MAP ? null : '/in/1.dcm'));
  ms.finalizeMessage.mockImplementation(async (_id: string, messageId: number) => { waiting = waiting.filter((id) => id !== messageId); return ok(undefined); });
  ms.isFullyDelivered.mockResolvedValue(ok(true));
  ms.hasSourceError.mockResolvedValue(ok(false));
});

afterEach(async () => {
  received.lossHandler = {};
  await engine.undeploy(CHANNEL_ID);
  await engine.dispose();
});

describe('a message that holds half a character (#978)', () => {
  it.each([
    ['one alert, by the engine, when its source does not report what it loses', {}, 1],
    ['none by the engine when its source reports the loss itself', { setLossHandler: () => undefined }, 0],
  ])('is not taken, with %s', async (_what, lossHandler, raised) => {
    received.lossHandler = lossHandler;
    await started();

    const answer = await received.dispatch!({ content: 'a\uD83D', sourceMap: {} });
    await new Promise((resolve) => { setImmediate(resolve); });

    expect(answer).toMatchObject({ ok: false });
    expect(ms.receiveMessages).not.toHaveBeenCalled();
    expect(alerts().filter((text) => text.includes('A message was not taken'))).toHaveLength(raised);
  });
});

describe('a message that a crash left routed', () => {
  it('is sent once when its end cannot be saved at first, and then ends', async () => {
    const statuses = new Map([[0, 'TRANSFORMED'], [1, 'RECEIVED']]);
    ms.getConnectorMessages.mockImplementation(async (_id: string, messageId: number) => ok([...statuses].map(([metaDataId, status]) => ({ messageId, metaDataId, status, connectorName: 'C' }))));
    ms.isForItsNumber.mockResolvedValue(ok(true));
    ms.updateConnectorMessageStatus.mockImplementation(async (_id: string, _message: number, metaDataId: number, status: string) => { statuses.set(metaDataId, status); return ok(undefined); });
    ms.updateConnectorMessageStatus.mockResolvedValueOnce(failed('db down'));
    ms.finalizeMessage.mockImplementation(async (_id: string, _message: number, _server: string, status: string) => { statuses.set(0, status); waiting = []; return ok(undefined); });
    ms.finalizeMessage.mockResolvedValueOnce(failed('db down'));
    await started();

    await vi.waitFor(() => { expect(waiting).toEqual([]); }, { timeout: 5_000 });
    expect(send).toHaveBeenCalledOnce();
    expect(statuses).toEqual(new Map([[0, 'SENT'], [1, 'SENT']]));
    expect(alerts()).toEqual([expect.stringContaining('Message 7 could not be read, or how it went not be saved')]);
  });
});

describe('a reprocess', () => {
  it('is stored with the message that it runs again, which tells when its input is done with', async () => {
    waiting = [];
    ms.receiveMessages.mockResolvedValue(ok([{ messageId: 9, correlationId: 'a' }]));
    await started();

    await engine.getRuntime(CHANNEL_ID)!.processMessage('/in/1.dcm', { reprocessedFrom: 4, correlationId: 'a' }, { originalMessageId: 3 });

    expect(ms.receiveMessages.mock.calls[0]![2]).toEqual([expect.objectContaining({ correlationId: 'a', origin: { originalMessageId: 3 } })]);
  });
});

describe('messages that cannot be read', () => {
  it('hold the channel, with an alert, and nothing is sent', async () => {
    ms.getConnectorMessages.mockResolvedValue(failed('db down'));
    await started();

    await vi.waitFor(() => { expect(alerts()).toEqual([expect.stringContaining('The messages that the source has taken are not processed')]); }, UNIT_WAIT);
    expect(calls).toEqual([]);
  });
});

describe('a batch', () => {
  const MSH = 'MSH|^~\\&|A|B|C|D|20261223||ADT^A01|';
  const batch = `BHS|^~\\&|A\r${MSH}1|P|2.5\r${MSH}2|P|2.5\rBTS|2`;
  const settings = { sourceConnectorType: 'TCP_MLLP', sourceConnectorProperties: { port: 6661, processBatch: true }, inboundDataType: 'HL7V2' };

  it('is stored whole, in one step, and answered for its last message', async () => {
    waiting = [];
    ms.receiveMessages.mockResolvedValue(ok([{ messageId: 1, correlationId: 'a' }, { messageId: 2, correlationId: 'b' }]));
    await started(settings);

    const answer = await received.dispatch!({ content: batch, sourceMap: {} });

    expect(answer).toMatchObject({ ok: true, value: { messageId: 2, status: 'PROCESSED', queued: true } });
    expect(ms.receiveMessages).toHaveBeenCalledOnce();
    expect(ms.receiveMessages.mock.calls[0]![2]).toHaveLength(2);
  });

  it('is refused whole, with an alert, when it cannot be stored', async () => {
    waiting = [];
    ms.receiveMessages.mockResolvedValue(failed('db down'));
    await started(settings);

    const answer = await received.dispatch!({ content: batch, sourceMap: {} });

    expect(answer).toMatchObject({ ok: false, error: { message: 'Failed to initialize message: db down' } });
    await vi.waitFor(() => { expect(alerts()).toEqual([expect.stringContaining('HL7 batch not recorded whole')]); }, UNIT_WAIT);
  });
});
