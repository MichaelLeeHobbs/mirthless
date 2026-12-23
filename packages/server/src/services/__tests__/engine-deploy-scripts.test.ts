import { describe, it, expect, vi, beforeEach } from 'vitest';
import { bundleOf } from '../../../test/deployment-bundle.js';
import { startedAsReal } from '../../../test/started-script.js';

const mockAlertManager = {
  loadAlerts: vi.fn(),
  handleEvent: vi.fn().mockResolvedValue(undefined),
  clearThrottleState: vi.fn(),
  getAlerts: vi.fn().mockReturnValue([]),
};

const MockAlertManagerCtor = vi.fn().mockImplementation(function () { return mockAlertManager; });

const mockRuntimeDeploy = vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null });
const mockRuntimeUndeploy = vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null });
const mockRuntimeStop = vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null });
const mockRuntimeHalt = vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null });
const MockChannelRuntime = vi.fn().mockImplementation(function () {
  return {
    deploy: mockRuntimeDeploy,
    undeploy: mockRuntimeUndeploy,
    stop: mockRuntimeStop,
    halt: mockRuntimeHalt,
    getState: vi.fn().mockReturnValue('STOPPED'),
    backgroundEnds: vi.fn().mockResolvedValue(true),
  };
});

const turns = { take: async () => () => undefined };
const mockGcm = { clear: vi.fn(), toRecord: vi.fn().mockReturnValue({}), applyChanges: vi.fn(), turns };
const MockGlobalChannelMap = vi.fn().mockImplementation(function () { return mockGcm; });

const mockGlobalMap = {
  load: vi.fn(), start: vi.fn(), toRecord: vi.fn().mockReturnValue({}), applyChanges: vi.fn(), set: vi.fn(), delete: vi.fn(), clear: vi.fn(), turns,
  flush: vi.fn().mockResolvedValue(undefined), dispose: vi.fn().mockResolvedValue(undefined),
};
const mockConfigMapList = vi.fn().mockResolvedValue({ ok: true, value: [], error: null });

const mockSandboxExecute = vi.fn().mockResolvedValue({
  ok: true,
  value: { returnValue: undefined, mapUpdates: { channelMap: {}, connectorMap: {}, globalChannelMap: {} }},
  error: null,
});
const mockSandboxDispose = vi.fn();
const MockProcessSandboxExecutor = vi.fn().mockImplementation(function () {
  return {
    execute: startedAsReal(mockSandboxExecute),
    dispose: mockSandboxDispose,
  };
});

/** A script's own text stands in for its compiled code, so what the sandbox ran can be told apart. */
const mockCompileScript = vi.fn().mockImplementation(async (source: string) => ({
  ok: true, value: { code: source }, error: null,
}));

vi.mock('@galvanigraph/engine', async (importOriginal) => ({
  runWithSharedMaps: (await importOriginal<typeof import('@galvanigraph/engine')>()).runWithSharedMaps,
  ChannelRuntime: MockChannelRuntime,
  WokenQueue: class {},
  ProcessSandboxExecutor: MockProcessSandboxExecutor,
  MessageProcessor: vi.fn().mockImplementation(function () {
    return {
      processMessage: vi.fn().mockResolvedValue({
        ok: true, value: { messageId: 1, status: 'SENT', destinationResults: [] }, error: null,
      }),
    };
  }),
  DEFAULT_EXECUTION_OPTIONS: { timeout: 30000, memoryLimit: 134217728, signal: AbortSignal.timeout(30000) },
  GlobalChannelMap: MockGlobalChannelMap,
  GlobalMapProxy: vi.fn().mockImplementation(function () { return mockGlobalMap; }),
  compileScript: mockCompileScript,
  compileFilterRulesToScript: vi.fn().mockReturnValue({ ok: true, value: null, error: null }),
  compileTransformerStepsToScript: vi.fn().mockReturnValue({ ok: true, value: null, error: null }),
  prependTemplates: vi.fn().mockImplementation((src: string) => src),
  AlertManager: MockAlertManagerCtor,
  AlertDeliveries: vi.fn(),
  OpenAlerts: vi.fn(),
  RecoveryManager: vi.fn().mockImplementation(function () {
    return {
      recover: vi.fn().mockResolvedValue({ ok: true, value: { recovered: 0, errors: 0, skipped: 0 }, error: null }),
    };
  }),
}));

vi.mock('@galvanigraph/connectors', () => ({
  createSourceConnector: vi.fn().mockReturnValue({
    setDispatcher: vi.fn(),
    onDeploy: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    onStart: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    onStop: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    onHalt: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    onUndeploy: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
  }),
  createDestinationConnector: vi.fn().mockReturnValue({
    send: vi.fn().mockResolvedValue({ ok: true, value: { status: 'SENT', content: '' }, error: null }),
    onDeploy: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    onStart: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    onStop: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    onHalt: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    onUndeploy: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
  }),
  JavaScriptReceiver: vi.fn(),
  JavaScriptDispatcher: vi.fn(),
}));

vi.mock('../message.service.js', () => ({
  MessageService: {
    createMessage: vi.fn().mockResolvedValue({ ok: true, value: { messageId: 1, correlationId: '00000000-0000-0000-0000-000000000099' }, error: null }),
    createConnectorMessage: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    updateConnectorMessageStatus: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    storeContent: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    markProcessed: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    enqueue: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    enqueueBehind: vi.fn().mockResolvedValue({ ok: true, value: false, error: null }),
    loadContent: vi.fn().mockResolvedValue({ ok: true, value: null, error: null }),
    incrementStats: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    dequeue: vi.fn().mockResolvedValue({ ok: true, value: [], error: null }),
    release: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    deleteContent: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    deleteAttachments: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    resetPending: vi.fn().mockResolvedValue({ ok: true, value: undefined, error: null }),
    waitingByDestination: vi.fn().mockResolvedValue({ ok: true, value: [], error: null }),
    getUnprocessedMessages: vi.fn().mockResolvedValue({ ok: true, value: [], error: null }),
    getLatestMessageId: vi.fn().mockResolvedValue({ ok: true, value: 0, error: null }),
    getConnectorMessages: vi.fn().mockResolvedValue({ ok: true, value: [], error: null }),
  },
}));

vi.mock('../global-map.service.js', () => ({
  GlobalMapService: { list: vi.fn().mockResolvedValue({ ok: true, value: [], error: null }), upsert: vi.fn(), persist: vi.fn(), persistRemoval: vi.fn(), onChange: vi.fn() },
}));

vi.mock('../config-map.service.js', () => ({
  ConfigMapService: { list: mockConfigMapList },
}));

vi.mock('../alert.service.js', () => ({
  AlertService: { listEnabled: vi.fn().mockResolvedValue({ ok: true, value: [], error: null }), onChange: vi.fn() },
}));

vi.mock('../email.service.js', () => ({
  EmailService: { sendMail: vi.fn() },
}));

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

function makeChannel(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: CHANNEL_ID,
    name: 'Test Channel',
    enabled: true,
    sourceConnectorType: 'TCP_MLLP',
    sourceConnectorProperties: { port: 6661 },
    inboundDataType: 'HL7V2',
    outboundDataType: 'HL7V2',
    metadataColumns: [],
    destinations: [],
    scripts: [],
    filters: [],
    transformers: [],
    ...overrides,
  };
}

const ranScripts = (): readonly string[] => mockSandboxExecute.mock.calls.map((call) => (call[0] as { code: string }).code);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('EngineManager deploy/undeploy scripts', () => {
  describe('channel deploy script', () => {
    it('compiles channel deploy script from channel_scripts', async () => {
      const channel = makeChannel({
        scripts: [{ scriptType: 'DEPLOY', script: 'logger.info("deploying");' }],
      });

      const engine = new EngineManager('test-server');
      await engine.deploy(bundleOf(channel as never));

      expect(mockCompileScript).toHaveBeenCalledWith('logger.info("deploying");', expect.objectContaining({ sourcefile: 'Test Channel/deploy.ts' }));
    });

    it('executes channel deploy script in sandbox during deploy', async () => {
      const channel = makeChannel({
        scripts: [{ scriptType: 'DEPLOY', script: 'logger.info("deploying");' }],
      });

      const engine = new EngineManager('test-server');
      await engine.deploy(bundleOf(channel as never));

      expect(mockSandboxExecute).toHaveBeenCalled();
      const callCtx = mockSandboxExecute.mock.calls[0]![1] as Record<string, unknown>;
      const extras = callCtx['extras'] as Record<string, unknown>;
      expect(extras['channelId']).toBe(CHANNEL_ID);
      expect(extras['channelName']).toBe('Test Channel');
    });

    it('executes it as the channel, so that the pool of processes knows whose script it is', async () => {
      const channel = makeChannel({ scriptTimeoutSeconds: 7, scripts: [{ scriptType: 'DEPLOY', script: 'logger.info("deploying");' }] });

      await new EngineManager('test-server').deploy(bundleOf(channel as never));

      expect(mockSandboxExecute.mock.calls[0]![2]).toMatchObject({ timeout: 7_000, channelId: CHANNEL_ID });
    });

    it('applies globalChannelMap updates from deploy script', async () => {
      mockSandboxExecute.mockResolvedValueOnce({
        ok: true,
        value: {
          returnValue: undefined,
          mapUpdates: { channelMap: {}, connectorMap: {}, globalChannelMap: { deployKey: 'deployValue' } },
        },
        error: null,
      });

      const channel = makeChannel({
        scripts: [{ scriptType: 'DEPLOY', script: 'globalChannelMap.deployKey = "deployValue";' }],
      });

      const engine = new EngineManager('test-server');
      await engine.deploy(bundleOf(channel as never));

      expect(mockGcm.applyChanges).toHaveBeenCalledWith({}, { deployKey: 'deployValue' });
    });

    it('does not execute deploy script when no deploy script exists', async () => {
      const channel = makeChannel({ scripts: [] });

      const engine = new EngineManager('test-server');
      await engine.deploy(bundleOf(channel as never));

      expect(mockSandboxExecute).not.toHaveBeenCalled();
    });
  });

  describe('channel undeploy script', () => {
    it('executes channel undeploy script during undeploy', async () => {
      const channel = makeChannel({
        scripts: [{ scriptType: 'UNDEPLOY', script: 'logger.info("undeploying");' }],
      });

      const engine = new EngineManager('test-server');
      await engine.deploy(bundleOf(channel as never));
      mockSandboxExecute.mockClear();

      await engine.undeploy(CHANNEL_ID);

      expect(mockSandboxExecute).toHaveBeenCalled();
    });

    it('executes undeploy script before globalChannelMap is cleared', async () => {
      const callOrder: string[] = [];
      mockSandboxExecute.mockImplementation(async () => {
        callOrder.push('sandbox');
        return {
          ok: true,
          value: { returnValue: undefined, mapUpdates: { channelMap: {}, connectorMap: {}, globalChannelMap: {} }},
          error: null,
        };
      });
      mockGcm.clear.mockImplementation(() => { callOrder.push('clear'); });

      const channel = makeChannel({
        scripts: [{ scriptType: 'UNDEPLOY', script: 'logger.info("undeploying");' }],
      });

      const engine = new EngineManager('test-server');
      await engine.deploy(bundleOf(channel as never));
      callOrder.length = 0;

      await engine.undeploy(CHANNEL_ID);

      expect(callOrder).toEqual(['sandbox', 'clear']);
    });
  });

  describe('global deploy script', () => {
    it('executes global deploy script during channel deploy', async () => {
      const engine = new EngineManager('test-server');
      await engine.deploy(bundleOf(makeChannel() as never, { globalScripts: { deploy: 'logger.info("global deploy");' } }));

      expect(mockSandboxExecute).toHaveBeenCalled();
    });

    it('executes global deploy before channel deploy', async () => {
      const channel = makeChannel({
        scripts: [{ scriptType: 'DEPLOY', script: 'channel deploy' }],
      });

      const engine = new EngineManager('test-server');
      await engine.deploy(bundleOf(channel as never, { globalScripts: { deploy: 'global deploy' } }));

      expect(ranScripts()).toEqual(['global deploy', 'channel deploy']);
    });
  });

  describe('global undeploy script', () => {
    it('executes global undeploy script during channel undeploy', async () => {
      const engine = new EngineManager('test-server');
      await engine.deploy(bundleOf(makeChannel() as never, { globalScripts: { undeploy: 'logger.info("global undeploy");' } }));
      mockSandboxExecute.mockClear();

      await engine.undeploy(CHANNEL_ID);

      expect(mockSandboxExecute).toHaveBeenCalled();
    });

    it('executes channel undeploy before global undeploy', async () => {
      const channel = makeChannel({
        scripts: [{ scriptType: 'UNDEPLOY', script: 'channel undeploy' }],
      });

      const engine = new EngineManager('test-server');
      await engine.deploy(bundleOf(channel as never, { globalScripts: { undeploy: 'global undeploy' } }));
      mockSandboxExecute.mockClear();

      await engine.undeploy(CHANNEL_ID);

      expect(ranScripts()).toEqual(['channel undeploy', 'global undeploy']);
    });
  });

  describe('error handling', () => {
    it('fails the deploy when the deploy script fails', async () => {
      mockSandboxExecute.mockResolvedValueOnce({
        ok: false, value: null, error: { code: 'EXECUTION_ERROR', message: 'lookup table unavailable' },
      });

      const channel = makeChannel({
        scripts: [{ scriptType: 'DEPLOY', script: 'throw new Error("boom");' }],
      });

      const engine = new EngineManager('test-server');

      await expect(engine.deploy(bundleOf(channel as never))).rejects.toThrow('the deploy script failed: lookup table unavailable');
      expect(engine.getRuntime(CHANNEL_ID)).toBeUndefined();
    });

    it('gives the deploy script the global and configuration maps', async () => {
      mockGcm.toRecord.mockReturnValueOnce({ counter: 1 });
      mockGlobalMap.toRecord.mockReturnValueOnce({ lastPatient: '00123' });
      mockConfigMapList.mockResolvedValueOnce({ ok: true, value: [{ category: 'site', name: 'code', value: 'NORTH' }], error: null });
      const channel = makeChannel({ scripts: [{ scriptType: 'DEPLOY', script: '$g("k", 1);' }] });

      const engine = new EngineManager('test-server');
      await engine.deploy(bundleOf(channel as never));

      expect(mockSandboxExecute.mock.calls[0]![1]).toMatchObject({
        globalChannelMap: { counter: 1 }, globalMap: { lastPatient: '00123' }, configMap: { 'site.code': 'NORTH' },
      });
    });

    it('continues undeploy when undeploy script execution fails', async () => {
      const channel = makeChannel({
        scripts: [{ scriptType: 'UNDEPLOY', script: 'throw new Error("boom");' }],
      });

      const engine = new EngineManager('test-server');
      await engine.deploy(bundleOf(channel as never));

      mockSandboxExecute.mockResolvedValueOnce({
        ok: false, value: null, error: { code: 'EXECUTION_ERROR', message: 'Script error' },
      });

      await engine.undeploy(CHANNEL_ID);

      expect(engine.getRuntime(CHANNEL_ID)).toBeUndefined();
    });

    it('stores scripts in DeployedChannel for undeploy access', async () => {
      const channel = makeChannel({
        scripts: [
          { scriptType: 'DEPLOY', script: 'logger.info("deploy");' },
          { scriptType: 'UNDEPLOY', script: 'logger.info("undeploy");' },
        ],
      });

      const engine = new EngineManager('test-server');
      await engine.deploy(bundleOf(channel as never));

      const deployed = engine.getRuntime(CHANNEL_ID);
      expect(deployed).toBeDefined();
      expect(deployed!.scripts).toBeDefined();
      expect(deployed!.scripts.deploy).toBeDefined();
      expect(deployed!.scripts.undeploy).toBeDefined();
    });
  });
});
