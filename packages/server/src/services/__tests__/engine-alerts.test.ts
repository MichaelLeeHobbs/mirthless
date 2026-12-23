import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { bundleOf } from '../../../test/deployment-bundle.js';

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('@galvanigraph/connectors', () => ({
  isHandedOn: () => false,
  isRefused: (error: Error) => error.message.startsWith('refused'),
  createSourceConnector: vi.fn().mockReturnValue({
    setDispatcher: vi.fn(),
    onDeploy: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    onStart: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    onStop: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    onHalt: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    onUndeploy: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
  }),
  createDestinationConnector: vi.fn().mockReturnValue({
    send: (...args: unknown[]) => mockSend(...args),
    onDeploy: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    onStart: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    onStop: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    onHalt: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    onUndeploy: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
  }),
  withCorrelationId: (_id: unknown, run: () => unknown) => run(),
  JavaScriptReceiver: vi.fn(),
  JavaScriptDispatcher: vi.fn(),
  DISPATCH_STATUS: { PROCESSED: 'PROCESSED', FILTERED: 'FILTERED', ERROR: 'ERROR' },
  withHopsOf: (_sourceMap: unknown, run: () => unknown) => run(),
}));

const ms = vi.hoisted(() => ({
  getLatestMessageId: vi.fn(),
  getUnprocessedMessages: vi.fn(),
  getConnectorMessages: vi.fn(),
  loadContent: vi.fn(),
  storeContent: vi.fn(),
  updateConnectorMessageStatus: vi.fn(),
  incrementStats: vi.fn(),
  markProcessed: vi.fn(),
  resetPending: vi.fn(),
  waitingByDestination: vi.fn(),
  initializeMessage: vi.fn(),
  finalizeMessage: vi.fn(),
  createConnectorMessage: vi.fn(),
}));
vi.mock('../message.service.js', () => ({ MessageService: ms }));

const mockGlobalMapList = vi.fn();
const mockPersist = vi.fn();
const mockPersistRemoval = vi.fn();
vi.mock('../global-map.service.js', () => ({
  GlobalMapService: {
    list: mockGlobalMapList,
    persist: mockPersist,
    persistRemoval: mockPersistRemoval,
    onChange: vi.fn(),
  },
}));

const mockConfigMapList = vi.fn();
vi.mock('../config-map.service.js', () => ({
  ConfigMapService: { list: mockConfigMapList },
}));

const alerts = vi.hoisted(() => ({ listEnabled: vi.fn(), onChange: vi.fn(), sendMail: vi.fn(), sendWebhook: vi.fn() }));
vi.mock('../alert.service.js', () => ({ AlertService: { listEnabled: alerts.listEnabled, onChange: alerts.onChange } }));
const journal = vi.hoisted(() => ({ report: vi.fn(), opened: vi.fn(), tried: vi.fn(), delivered: vi.fn(), failed: vi.fn(), dropped: vi.fn(), currentAction: vi.fn() }));
vi.mock('../alert-delivery.service.js', () => ({ AlertDeliveryService: journal }));
vi.mock('../email.service.js', () => ({ EmailService: { sendMail: alerts.sendMail } }));
vi.mock('../../lib/alert-webhook.js', () => ({ sendWebhook: alerts.sendWebhook }));

vi.mock('../../lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../../config/index.js', () => ({
  config: { LOG_LEVEL: 'info', NODE_ENV: 'test' },
}));

// Must import after mocks
const { EngineManager } = await import('../../engine.js');

const CHANNEL_ID = '00000000-0000-0000-0000-000000000001';
const OK_EMPTY = { ok: true, value: [], error: null };

function makeChannel(overrides: Record<string, unknown> = {}): never {
  return {
    id: CHANNEL_ID,
    name: 'Labs',
    enabled: true,
    sourceConnectorType: 'TCP_MLLP',
    sourceConnectorProperties: { port: 6661 },
    inboundDataType: 'HL7V2',
    outboundDataType: 'HL7V2',
    messageStorageMode: 'DEVELOPMENT',
    metadataColumns: [],
    destinations: [],
    scripts: [],
    filters: [],
    transformers: [],
    ...overrides,
  } as never;
}

const OK = { ok: true, value: undefined, error: null };
const ok = <T>(value: T): { ok: true; value: T; error: null } => ({ ok: true, value, error: null });
const TARGET_ID = '00000000-0000-0000-0000-000000000002';

function alertDetail(action: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'a1', name: 'Errors', enabled: true, channelIds: [CHANNEL_ID],
    trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: null },
    actions: [{ id: 'act1', recipients: [], properties: null, ...action }],
    subjectTemplate: null, bodyTemplate: 'ALERT ${errorMessage}', reAlertIntervalMs: null, maxAlerts: null,
  };
}

function alertWith(action: Record<string, unknown>): void {
  alerts.listEnabled.mockResolvedValue(ok([alertDetail(action)]));
}

const EMAIL = { actionType: 'EMAIL', recipients: ['oncall@example.org'] };

/** As AlertService does after a change is saved. */
function alertsChanged(): void {
  (alerts.onChange.mock.lastCall![0] as () => void)();
}

const FAILING = { inboundDataType: 'RAW', outboundDataType: 'RAW', scripts: [{ scriptType: 'PREPROCESSOR', script: 'throw new Error("boom");' }] };

beforeEach(() => {
  vi.clearAllMocks();
  mockConfigMapList.mockResolvedValue(OK_EMPTY);
  mockGlobalMapList.mockResolvedValue(OK_EMPTY);
  mockSend.mockResolvedValue(ok({ status: 'SENT', content: 'ACK' }));
  for (const fn of Object.values(ms)) fn.mockResolvedValue(OK);
  ms.getLatestMessageId.mockResolvedValue(ok(0));
  ms.waitingByDestination.mockResolvedValue(ok([]));
  ms.initializeMessage.mockResolvedValue(ok({ messageId: 99, correlationId: '00000000-0000-0000-0000-000000000099' }));
  alerts.sendMail.mockResolvedValue(OK);
  for (const fn of Object.values(journal)) fn.mockResolvedValue(undefined);
  journal.currentAction.mockImplementation(async ({ action }: { readonly action: unknown }) => action);
});

/** Generous: delivery runs a deploy and a second channel, which takes seconds on a loaded machine (#125). */
const WAIT = { timeout: 10_000 };

async function sentToTarget(): Promise<string> {
  await vi.waitFor(() => { expect(ms.initializeMessage).toHaveBeenCalledTimes(2); }, WAIT);
  const call = ms.initializeMessage.mock.calls.find((c: unknown[]) => c[0] === TARGET_ID)!;
  return (call[3] as Array<{ content: string }>)[0]!.content;
}

describe('EngineManager alerts', () => {
  it.each([
    ['DEPLOY', 'DEPLOY_SCRIPT', 'the deploy script failed'],
    ['UNDEPLOY', 'UNDEPLOY_SCRIPT', 'the undeploy script failed'],
  ])('a %s script that fails raises an alert for %s', async (scriptType, errorType, text) => {
    alerts.listEnabled.mockResolvedValue(ok([{ ...alertDetail(EMAIL), trigger: { type: 'CHANNEL_ERROR', errorTypes: [errorType], regex: null } }]));
    const engine = new EngineManager('test-server');
    const channel = makeChannel({ ...FAILING, scripts: [{ scriptType, script: 'throw new Error("boom");' }] });

    const deployed = await engine.deploy(bundleOf(channel)).then(() => true, () => false);
    if (deployed) await engine.undeploy(CHANNEL_ID);

    expect(deployed).toBe(scriptType === 'UNDEPLOY');
    await vi.waitFor(() => { expect(alerts.sendMail).toHaveBeenCalledExactlyOnceWith(EMAIL.recipients, expect.any(String), expect.stringContaining(text), expect.any(AbortSignal)); }, WAIT);
    await engine.dispose();
  });

  it('MON-ALT-11: does not hold a message up while the alert email is being sent', async () => {
    alertWith({ actionType: 'EMAIL', recipients: ['oncall@example.org'] });
    alerts.sendMail.mockImplementation(() => new Promise(() => undefined)); // SMTP server that never answers
    const engine = new EngineManager('test-server');
    await engine.deploy(bundleOf(makeChannel(FAILING)));

    // The email never finishes, so a message that waited on it would never return here.
    const result = await engine.getRuntime(CHANNEL_ID)!.processMessage('x');

    expect(result.ok && result.value.status).toBe('ERROR');
    await vi.waitFor(() => { expect(alerts.sendMail).toHaveBeenCalledTimes(1); }, WAIT);
    await engine.dispose();
  });

  it('MON-DLV-03: gives a webhook its encrypted settings and what each placeholder stands for', async () => {
    const webhook = { actionType: 'WEBHOOK', recipients: [], properties: { host: 'hooks.example.org' }, sealed: 'enc:v1:abc' };
    alertWith(webhook);
    const engine = new EngineManager('test-server');
    await engine.deploy(bundleOf(makeChannel(FAILING)));

    await engine.getRuntime(CHANNEL_ID)!.processMessage('x');

    await vi.waitFor(() => { expect(journal.delivered).toHaveBeenCalledOnce(); }, WAIT);
    expect(alerts.sendWebhook).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: { id: 'act1', ...webhook }, channelId: CHANNEL_ID,
      values: expect.objectContaining({ alertName: 'Errors', channelName: 'Labs', summary: 'Error in the preprocessor script' }) as unknown,
    }), expect.any(AbortSignal));
    expect(alerts.sendMail).not.toHaveBeenCalled();
    await engine.dispose();
  });

  it('MON-DLV-10: says that a silence is over once a message comes, also after a deploy in between', async () => {
    const webhook = { actionType: 'WEBHOOK', recipients: [], properties: { host: 'hooks.example.org', whenCleared: true }, sealed: 'enc:v1:abc' };
    alerts.listEnabled.mockResolvedValue(ok([{ ...alertDetail(webhook), trigger: { type: 'NO_MESSAGES', windowMinutes: 10, activeHours: null } }]));
    const sentAs = (): unknown[] => alerts.sendWebhook.mock.calls.map((call: unknown[]) => (call[0] as { cleared: boolean }).cleared);
    const quiet = makeChannel({ inboundDataType: 'RAW', outboundDataType: 'RAW' });
    const engine = new EngineManager('test-server');
    await engine.deploy(bundleOf(quiet));
    await engine.getRuntime(CHANNEL_ID)!.runtime.start();
    engine.checkSilentChannels(Date.now() + 11 * 60_000);
    await vi.waitFor(() => { expect(sentAs()).toEqual([false]); }, WAIT);

    await engine.getRuntime(CHANNEL_ID)!.runtime.stop();
    await engine.undeploy(CHANNEL_ID);
    await engine.deploy(bundleOf(quiet));
    await engine.getRuntime(CHANNEL_ID)!.runtime.start();
    engine.checkSilentChannels();
    await engine.getRuntime(CHANNEL_ID)!.processMessage('x');
    expect(sentAs()).toEqual([false]);
    engine.checkSilentChannels();

    await vi.waitFor(() => { expect(sentAs()).toEqual([false, true]); }, WAIT);
    await engine.dispose();
  });

  it('does not say that an alert is over that was switched off and on again while its channel was not deployed', async () => {
    const webhook = { actionType: 'WEBHOOK', recipients: [], properties: { host: 'hooks.example.org', whenCleared: true }, sealed: 'enc:v1:abc' };
    const saved = ok([{ ...alertDetail(webhook), trigger: { type: 'NO_MESSAGES', windowMinutes: 10, activeHours: null } }]);
    alerts.listEnabled.mockResolvedValue(saved);
    const quiet = makeChannel({ inboundDataType: 'RAW', outboundDataType: 'RAW' });
    const engine = new EngineManager('test-server');
    await engine.deploy(bundleOf(quiet));
    await engine.getRuntime(CHANNEL_ID)!.runtime.start();
    engine.checkSilentChannels(Date.now() + 11 * 60_000);
    await vi.waitFor(() => { expect(journal.delivered).toHaveBeenCalledOnce(); }, WAIT);
    await engine.getRuntime(CHANNEL_ID)!.runtime.stop();
    await engine.undeploy(CHANNEL_ID);
    const reads = alerts.listEnabled.mock.calls.length;
    for (const [read, now] of [ok([]), saved].entries()) {
      alerts.listEnabled.mockResolvedValue(now);
      alertsChanged();
      await vi.waitFor(() => { expect(alerts.listEnabled).toHaveBeenCalledTimes(reads + read + 1); }, WAIT);
      await new Promise((resolve) => { setImmediate(resolve); });
    }

    await engine.deploy(bundleOf(quiet));
    await engine.getRuntime(CHANNEL_ID)!.runtime.start();
    await engine.getRuntime(CHANNEL_ID)!.processMessage('x');
    engine.checkSilentChannels();
    await engine.dispose();

    expect(alerts.sendWebhook).toHaveBeenCalledOnce();
  });

  describe('an email that fails (#336)', () => {
    async function failing(...answers: readonly unknown[]): Promise<void> {
      alertWith(EMAIL);
      for (const answer of answers) alerts.sendMail.mockResolvedValueOnce(answer);
      const engine = new EngineManager('test-server');
      await engine.deploy(bundleOf(makeChannel(FAILING)));
      vi.useFakeTimers();
      try {
        await engine.getRuntime(CHANNEL_ID)!.processMessage('x');
        await vi.advanceTimersByTimeAsync(10_000);
      } finally {
        vi.useRealTimers();
      }
      await engine.dispose();
    }
    const failure = (message: string): unknown => ({ ok: false, value: null, error: new Error(message) });

    it('MON-DLV-06: is sent again, and nothing is recorded as failed once it arrives', async () => {
      await failing(failure('mail server away'));

      expect(alerts.sendMail).toHaveBeenCalledTimes(2);
      expect(journal.delivered).toHaveBeenCalledOnce();
      expect(journal.failed).not.toHaveBeenCalled();
    });

    it('is not sent again when the mail server refused it for good', async () => {
      await failing(failure('refused as spam'));

      expect(alerts.sendMail).toHaveBeenCalledTimes(1);
      expect(journal.failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attempts: 1, channelId: CHANNEL_ID, error: expect.objectContaining({ message: 'refused as spam' }) as Error }));
    });
  });

  it('delivers a CHANNEL alert action to the target channel', async () => {
    alertWith({ actionType: 'CHANNEL', properties: { channelId: TARGET_ID } });
    const engine = new EngineManager('test-server');
    await engine.deploy(bundleOf(makeChannel(FAILING)));
    alerts.listEnabled.mockResolvedValue(OK_EMPTY);
    await engine.deploy(bundleOf(makeChannel({ id: TARGET_ID, name: 'Alert sink', inboundDataType: 'RAW', outboundDataType: 'RAW' })));
    await engine.getRuntime(TARGET_ID)!.runtime.start();

    await engine.getRuntime(CHANNEL_ID)!.processMessage('x');

    expect(await sentToTarget()).toContain('ALERT Script error in preprocessor');
    await engine.dispose();
  });

  // PostgreSQL text cannot hold U+0000, and a reason can: that of an MLLP NAK, say (#417, D-367).
  it.each([
    ['as U+2400 to a channel that stores plain text', {}, 'MSA|AE|\u2400MRN-8675309', 1],
    ['as it is to a channel that encrypts its content', { encryptData: true }, 'MSA|AE|\u0000MRN-8675309', 0],
    ['as it is to a channel that does not store its content', { messageStorageMode: 'METADATA' }, 'MSA|AE|\u0000MRN-8675309', 0],
  ])('delivers U+0000 in an alert %s', async (_how, target, text, warnings) => {
    const logger = (await import('../../lib/logger.js')).default;
    const seen: string[] = [];
    alertWith({ actionType: 'CHANNEL', properties: { channelId: TARGET_ID } });
    const engine = new EngineManager('test-server');
    await engine.deploy(bundleOf(makeChannel({ ...FAILING, scripts: [{ scriptType: 'PREPROCESSOR', script: 'throw new Error("MSA|AE|\\u0000MRN-8675309");' }] })));
    alerts.listEnabled.mockResolvedValue(OK_EMPTY);
    await engine.deploy(bundleOf(makeChannel({ id: TARGET_ID, name: 'Alert sink', inboundDataType: 'RAW', outboundDataType: 'RAW' })));
    await engine.getRuntime(TARGET_ID)!.runtime.start();
    const sink = engine.getRuntime(TARGET_ID)!;
    Object.assign(sink, {
      config: { ...sink.config, ...target },
      processMessage: async (content: string) => { seen.push(content); return ok({ messageId: 1, status: 'PROCESSED' }); },
    });

    await engine.getRuntime(CHANNEL_ID)!.processMessage('x');

    await vi.waitFor(() => { expect(seen).toHaveLength(1); }, WAIT);
    expect(seen[0]).toContain(text);
    const warned = vi.mocked(logger.warn).mock.calls.filter(([, line]) => String(line).startsWith('An alert holds U+0000'));
    expect(warned.map(([fields]) => fields)).toEqual(warnings === 0 ? [] : [{ channelId: CHANNEL_ID, targetChannelId: TARGET_ID }]);
    await engine.dispose();
  });

  it('is tried again, and says why, when the target channel is not running', async () => {
    alertWith({ actionType: 'CHANNEL', properties: { channelId: TARGET_ID } });
    const engine = new EngineManager('test-server');
    await engine.deploy(bundleOf(makeChannel(FAILING)));

    await engine.getRuntime(CHANNEL_ID)!.processMessage('x');

    await vi.waitFor(() => {
      expect(journal.tried).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attempts: 1, error: new Error(`Alert target channel ${TARGET_ID} is not deployed and started`) }));
    }, WAIT);
    await engine.dispose();
  });

  it('never sends an alert about a channel into that same channel', async () => {
    alertWith({ actionType: 'CHANNEL', properties: { channelId: CHANNEL_ID } });
    const engine = new EngineManager('test-server');
    await engine.deploy(bundleOf(makeChannel(FAILING)));
    await engine.getRuntime(CHANNEL_ID)!.runtime.start();

    await engine.getRuntime(CHANNEL_ID)!.processMessage('x');
    await vi.waitFor(() => { expect(journal.failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attempts: 1, error: new Error('An alert cannot be sent into the channel it is about') })); }, WAIT);
    expect(ms.initializeMessage).toHaveBeenCalledTimes(1);
    await engine.dispose();
  });
});

describe('a change to an alert, on a channel that is running (#417)', () => {
  let engine: InstanceType<typeof EngineManager>;

  beforeEach(async () => {
    alerts.listEnabled.mockResolvedValue(OK_EMPTY);
    engine = new EngineManager('test-server');
    await engine.deploy(bundleOf(makeChannel(FAILING)));
  });

  afterEach(async () => {
    await engine.dispose();
  });

  const loaded = (): readonly { readonly id: string }[] => engine.getRuntime(CHANNEL_ID)!.alertManager.getAlerts();

  it('is in force without a redeploy when the alert is created', async () => {
    alertWith(EMAIL);
    alertsChanged();
    await vi.waitFor(() => { expect(loaded()).toHaveLength(1); }, WAIT);

    await engine.getRuntime(CHANNEL_ID)!.processMessage('x');

    await vi.waitFor(() => { expect(alerts.sendMail).toHaveBeenCalledTimes(1); }, WAIT);
  });

  it('is in force without a redeploy when the alert is disabled or deleted', async () => {
    alertWith(EMAIL);
    alertsChanged();
    await vi.waitFor(() => { expect(loaded()).toHaveLength(1); }, WAIT);

    alerts.listEnabled.mockResolvedValue(OK_EMPTY);
    alertsChanged();
    await vi.waitFor(() => { expect(loaded()).toHaveLength(0); }, WAIT);

    await engine.getRuntime(CHANNEL_ID)!.processMessage('x');
    expect(alerts.sendMail).not.toHaveBeenCalled();
  });

  it('does not reach a channel the alert does not name', async () => {
    alerts.listEnabled.mockResolvedValue(ok([{ ...alertDetail(EMAIL), channelIds: [TARGET_ID] }, { ...alertDetail(EMAIL), id: 'a2', channelIds: [] }]));
    alertsChanged();

    await vi.waitFor(() => { expect(loaded().map((a) => a.id)).toEqual(['a2']); }, WAIT);
  });

  it('leaves the alerts as they were when they cannot be read, says so, and takes the change at the next check', async () => {
    const logger = (await import('../../lib/logger.js')).default;
    alertWith(EMAIL);
    alertsChanged();
    await vi.waitFor(() => { expect(loaded()).toHaveLength(1); }, WAIT);

    alerts.listEnabled.mockResolvedValueOnce({ ok: false, value: null, error: new Error('db down') });
    alertsChanged();
    await vi.waitFor(() => { expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ errMsg: 'db down' }), expect.stringContaining('alerts')); }, WAIT);
    expect(loaded()).toHaveLength(1);

    alerts.listEnabled.mockResolvedValue(OK_EMPTY);
    engine.checkSilentChannels();

    await vi.waitFor(() => { expect(loaded()).toHaveLength(0); }, WAIT);
  });

  it('does not wait for a read that hangs: it says so, and takes the change at the next check', async () => {
    const logger = (await import('../../lib/logger.js')).default;
    vi.useFakeTimers();
    try {
      alerts.listEnabled.mockImplementationOnce(() => new Promise(() => undefined));
      alertsChanged();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ errMsg: expect.stringContaining('30 s') as string }), expect.stringContaining('alerts'));

      alertWith(EMAIL);
      engine.checkSilentChannels();
      await vi.advanceTimersByTimeAsync(0);

      expect(loaded()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('goes on taking changes after alerts that could not be loaded', async () => {
    alerts.listEnabled.mockResolvedValueOnce(ok([{ ...alertDetail(EMAIL), actions: null }]));
    alertsChanged();
    await vi.waitFor(() => { expect(alerts.listEnabled).toHaveBeenCalledTimes(2); }, WAIT);

    alertWith(EMAIL);
    alertsChanged();

    await vi.waitFor(() => { expect(loaded()).toHaveLength(1); }, WAIT);
  });

  it('reads the alerts for the checks only when a change is outstanding', () => {
    alerts.listEnabled.mockClear();

    engine.checkSilentChannels();

    expect(alerts.listEnabled).not.toHaveBeenCalled();
  });

  it('is in force on a channel that was being deployed when it was made', async () => {
    let release: (value: unknown) => void = () => undefined;
    alerts.listEnabled.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const deploying = engine.deploy(bundleOf(makeChannel({ id: TARGET_ID, name: 'Second' })));
    await vi.waitFor(() => { expect(alerts.listEnabled).toHaveBeenCalledTimes(2); }, WAIT);

    alerts.listEnabled.mockResolvedValue(ok([{ ...alertDetail(EMAIL), channelIds: [] }]));
    alertsChanged();
    await vi.waitFor(() => { expect(loaded()).toHaveLength(1); }, WAIT);
    release(OK_EMPTY);
    await deploying;

    await vi.waitFor(() => { expect(engine.getRuntime(TARGET_ID)!.alertManager.getAlerts()).toHaveLength(1); }, WAIT);
  });

  it('reads the alerts once more, not once for each, when many changes come at once', async () => {
    alerts.listEnabled.mockClear();
    let release: (value: unknown) => void = () => undefined;
    alerts.listEnabled.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    alertsChanged();
    await vi.waitFor(() => { expect(alerts.listEnabled).toHaveBeenCalledTimes(1); }, WAIT);

    alertWith(EMAIL);
    for (let i = 0; i < 50; i++) alertsChanged();
    release(OK_EMPTY);

    await vi.waitFor(() => { expect(loaded()).toHaveLength(1); }, WAIT);
    expect(alerts.listEnabled).toHaveBeenCalledTimes(2);
  });
});

describe('an alert of an undeploy script while the server stops', () => {
  async function stopping(): Promise<{ readonly ended: () => boolean; readonly answer: () => void }> {
    alerts.listEnabled.mockResolvedValue(ok([{ ...alertDetail(EMAIL), trigger: { type: 'CHANNEL_ERROR', errorTypes: ['UNDEPLOY_SCRIPT'], regex: null } }]));
    let answer = (): void => undefined;
    alerts.sendMail.mockImplementation(() => new Promise((resolve) => { answer = () => { resolve(OK); }; }));
    const engine = new EngineManager('test-server');
    await engine.deploy(bundleOf(makeChannel({ ...FAILING, scripts: [{ scriptType: 'UNDEPLOY', script: 'throw new Error("boom");' }] })));
    await engine.undeploy(CHANNEL_ID);
    await vi.waitFor(() => { expect(alerts.sendMail).toHaveBeenCalledOnce(); }, WAIT);
    let ended = false;
    vi.useFakeTimers();
    void engine.dispose().then(() => { ended = true; });
    return { ended: () => ended, answer: () => { answer(); } };
  }

  afterEach(() => { vi.useRealTimers(); });

  it('is waited for', async () => {
    const { ended, answer } = await stopping();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ended()).toBe(false);

    answer();
    await vi.advanceTimersByTimeAsync(0);

    expect(ended()).toBe(true);
  });

  it('does not hold up the stop when the mail server never answers, and is recorded as failed (#336)', async () => {
    const { ended } = await stopping();

    await vi.advanceTimersByTimeAsync(5_000);

    expect(ended()).toBe(true);
    expect(journal.failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attempts: 1 }));
  });
});
