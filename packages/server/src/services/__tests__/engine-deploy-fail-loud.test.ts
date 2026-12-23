// A channel must never start with fewer scripts than it was configured with.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mirthDraftText } from '@galvanigraph/core-models';
import { errorResponse, mapErrorToStatus } from '../../lib/controller-helpers.js';
import { ServiceError, isServiceError } from '../../lib/service-error.js';
import type { DeploymentBundle } from '../deployment-record.service.js';
import { bundleOf, deployedTemplate } from '../../../test/deployment-bundle.js';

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
  replyVariables: () => ['status'],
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

const mockGlobalMapList = vi.fn();
vi.mock('../global-map.service.js', () => ({
  GlobalMapService: { list: mockGlobalMapList, upsert: vi.fn(), persist: vi.fn(), persistRemoval: vi.fn(), onChange: vi.fn() },
}));

const mockConfigMapList = vi.fn();
vi.mock('../config-map.service.js', () => ({
  ConfigMapService: { list: mockConfigMapList },
}));

vi.mock('../alert.service.js', () => ({
  AlertService: { listEnabled: vi.fn().mockResolvedValue({ ok: true, value: [], error: null }), onChange: vi.fn() },
}));

const mockResolveTls = vi.fn();
vi.mock('../connector-tls-resolver.js', () => ({
  SOURCE_TLS_RESOLVERS: { HTTP: mockResolveTls },
  DESTINATION_TLS_RESOLVERS: { HTTP: mockResolveTls },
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
  config: { LOG_LEVEL: 'info', NODE_ENV: 'test', FILE_CONNECTOR_ROOTS: ['/srv/files'] },
}));

// Must import after mocks
const { EngineManager } = await import('../../engine.js');

const CHANNEL_ID = '00000000-0000-0000-0000-000000000001';
const OK_EMPTY = { ok: true, value: [], error: null };
const DRAFT = mirthDraftText({ script: "$c('a', 1);", notes: [], original: "channelMap.put('a', 1);" });
const DB_DOWN = { ok: false, value: null, error: new Error('connection refused') };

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

/** A source filter rule as the channel carries it. */
function rule(fields: Record<string, unknown>, index = 0): Record<string, unknown> {
  return {
    id: `r${String(index)}`, sequenceNumber: index, enabled: true, name: null, operator: 'AND', type: 'JAVASCRIPT',
    script: null, language: 'JAVASCRIPT', field: null, condition: null, values: null,
    ...fields,
  };
}

/** A source transformer step as the channel carries it. */
function step(fields: Record<string, unknown>, index = 0): Record<string, unknown> {
  return {
    id: `s${String(index)}`, sequenceNumber: index, enabled: true, name: null, type: 'JAVASCRIPT', script: null,
    language: 'JAVASCRIPT', sourceField: null, targetField: null, defaultValue: null, targetMap: null, replacements: null,
    ...fields,
  };
}

/** Channel overrides giving the source these filter rules. */
function sourceFilter(...rules: Record<string, unknown>[]): Record<string, unknown> {
  return { filters: [{ id: 'f1', connectorId: null, rules }] };
}

/** Channel overrides giving the source these transformer steps. */
function sourceTransformer(...steps: Record<string, unknown>[]): Record<string, unknown> {
  return {
    transformers: [{
      id: 't1', connectorId: null, inboundDataType: 'HL7V2', outboundDataType: 'HL7V2', inboundProperties: {},
      outboundProperties: {}, inboundTemplate: null, outboundTemplate: null, steps,
    }],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGlobalMapList.mockResolvedValue(OK_EMPTY);
  mockConfigMapList.mockResolvedValue(OK_EMPTY);
  mockResolveTls.mockImplementation(async (props: Record<string, unknown>) => ({ ok: true, value: props, error: null }));
});

/** What the API answers a deploy of this bundle. */
async function deployAnswer(bundle: DeploymentBundle): Promise<{ readonly status: number; readonly message: string }> {
  const err: unknown = await new EngineManager('test-server').deploy(bundle).then(() => undefined, (e: unknown) => e);
  return { status: mapErrorToStatus(err), message: errorResponse(err).message };
}

async function deployError(bundle: DeploymentBundle = bundleOf(makeChannel())): Promise<string> {
  const engine = new EngineManager('test-server');
  const outcome = await engine.deploy(bundle).then(() => 'deployed', (e: unknown) => (e as Error).message);
  if (outcome !== 'deployed') expect(engine.getRuntime(CHANNEL_ID)).toBeUndefined();
  return outcome;
}

describe('EngineManager.deploy refuses to start a channel it cannot run as configured', () => {
  it('refuses a channel that answers on receipt with what only a script could set (#342)', async () => {
    const channel = makeChannel({ sourceConnectorType: 'HTTP', sourceConnectorProperties: { port: 8080, responseStatusCode: '${status}' }, responseMode: 'AUTO_BEFORE' });
    expect(await deployError(bundleOf(channel))).toContain('Channel Labs: it answers on receipt, before any script has run, but its answer needs status');
  });

  it('refuses a channel that responds from a destination it does not have (renamed or removed)', async () => {
    const engine = new EngineManager('test-server');
    await expect(engine.deploy(bundleOf(makeChannel({ responseMode: 'DESTINATION', responseConnectorName: 'Old Name' }))))
      .rejects.toThrow('responds from destination "Old Name", which it does not have');
  });

  it('refuses batch processing on a data type it cannot split', async () => {
    const engine = new EngineManager('test-server');
    await expect(engine.deploy(bundleOf(makeChannel({ inboundDataType: 'JSON', sourceConnectorProperties: { port: 6661, processBatch: true } }))))
      .rejects.toThrow('batch processing is only supported for HL7V2, not JSON');
  });

  it('refuses batch processing on a Database source, whose rows can never be split, so none is marked and lost (#441)', async () => {
    const engine = new EngineManager('test-server');
    const database = { sourceConnectorType: 'DATABASE', sourceConnectorProperties: { host: 'db', database: 'lab', selectQuery: 'SELECT 1', updateMode: 'ALWAYS', processBatch: true } };
    await expect(engine.deploy(bundleOf(makeChannel(database))))
      .rejects.toThrow('Channel Labs: batch processing splits HL7 v2 text, and a Database source hands over each row as a JSON object');
  });

  it.each(['RAW', 'METADATA', 'DISABLED'])('refuses a queued destination on %s storage, and names only storage modes that it takes', async (messageStorageMode) => {
    const queued = (mode: string): DeploymentBundle => bundleOf(makeChannel({
      messageStorageMode: mode,
      destinations: [{ metaDataId: 1, name: 'Out', enabled: true, connectorType: 'HTTP', properties: {}, queueMode: 'ALWAYS', retryCount: 0, retryIntervalMs: 0, rotateQueue: false }],
    }));
    const refusal = await deployError(queued(messageStorageMode));

    const named = /Use (.+?) storage/.exec(refusal)?.[1]?.match(/[A-Z]+/g) ?? [];
    expect(named).toEqual(['DEVELOPMENT', 'PRODUCTION']);
    for (const mode of named) expect(await deployError(queued(mode))).toBe('deployed');
  });

  it('deploys a channel whose scripts all compile', async () => {
    const channel = makeChannel({
      ...sourceFilter(rule({ script: 'return msg.get("MSH.9.1") === "ADT";' })),
      ...sourceTransformer(step({ script: 'msg.delete("PID.19");' })),
    });

    const engine = new EngineManager('test-server');
    await engine.deploy(bundleOf(channel));

    const scripts = engine.getRuntime(CHANNEL_ID)?.scripts;
    expect(scripts?.sourceFilter?.code).toContain('MSH.9.1');
    expect(scripts?.sourceTransformer?.code).toContain('PID.19');
  });

  it('fails when a source filter rule has a syntax error', async () => {
    const channel = makeChannel(sourceFilter(rule({ script: 'return msg.get("MSH.9.1" === ;' })));

    expect(await deployError(bundleOf(channel))).toMatch(/^Script Labs\/sourceFilter\.ts failed to compile/);
  });

  it('fails when a source transformer step has a syntax error', async () => {
    const channel = makeChannel(sourceTransformer(step({ script: 'msg.delete("PID.19"' })));

    expect(await deployError(bundleOf(channel))).toMatch(/^Script Labs\/sourceTransformer\.ts failed to compile/);
  });

  it('fails when a channel preprocessor has a syntax error', async () => {
    const channel = makeChannel({ scripts: [{ scriptType: 'PREPROCESSOR', script: 'return ((;' }] });

    expect(await deployError(bundleOf(channel))).toMatch(/^Script Labs\/preprocessor\.ts failed to compile/);
  });

  it('fails when a global script has a syntax error', async () => {
    const bundle = bundleOf(makeChannel(), { globalScripts: { preprocessor: 'function {' } });

    expect(await deployError(bundle)).toMatch(/^Script global\/preprocessor\.ts failed to compile/);
  });

  it('fails when a code template breaks an otherwise valid filter', async () => {
    const bundle = bundleOf(makeChannel(sourceFilter(rule({ script: 'return true;' }))), {
      templates: [deployedTemplate({ code: 'function broken( {', type: 'FUNCTION', contexts: ['SOURCE_FILTER_TRANSFORMER'] })],
    });

    expect(await deployError(bundle)).toContain('failed to compile (it includes the code templates for sourceFilter)');
  });

  it('fails when an enabled Mapper step is incomplete', async () => {
    const channel = makeChannel(sourceTransformer(step({ script: 'msg.delete("PID.19");' }), step({ type: 'MAPPER' }, 1)));

    expect(await deployError(bundleOf(channel))).toBe('Labs source transformer: Transformer step 2 (Mapper) has no variable to set');
  });

  it('fails when a Rule Builder rule is incomplete', async () => {
    const channel = makeChannel(sourceFilter(rule({ type: 'RULE_BUILDER', field: 'MSH.9.1', condition: 'EQUALS', values: [] })));

    expect(await deployError(bundleOf(channel))).toBe('Labs source filter: Filter rule 1 (Rule Builder) needs at least one value for EQUALS');
  });

  it('reports a script that will not compile as invalid input, so the API can say why', async () => {
    const bundle = bundleOf(makeChannel(), { globalScripts: { deploy: "logger.info('x');/ E2E test" } });

    const error: unknown = await new EngineManager('test-server').deploy(bundle).catch((e: unknown) => e);

    expect(isServiceError(error, 'INVALID_INPUT')).toBe(true);
    expect((error as Error).message).toMatch(/^Script global\/deploy\.ts failed to compile/);
  });

  it('reports a rule the engine cannot run as invalid input', async () => {
    const channel = makeChannel(sourceFilter(rule({ type: 'RULE_BUILDER', field: 'MSH.9.1', condition: 'EQUALS', values: [] })));

    const error: unknown = await new EngineManager('test-server').deploy(bundleOf(channel)).catch((e: unknown) => e);

    expect(isServiceError(error, 'INVALID_INPUT')).toBe(true);
  });

  it('deploys a Rule Builder rule as a running filter', async () => {
    const channel = makeChannel(sourceFilter(rule({ type: 'RULE_BUILDER', field: 'MSH.9.1', condition: 'EQUALS', values: ['ADT'] })));

    const engine = new EngineManager('test-server');
    await engine.deploy(bundleOf(channel));

    expect(engine.getRuntime(CHANNEL_ID)?.scripts.sourceFilter?.code).toContain('"MSH.9.1"');
  });

  it('ignores a disabled rule that would not compile to anything', async () => {
    const channel = makeChannel(sourceFilter(rule({ type: 'RULE_BUILDER', enabled: false })));

    expect(await deployError(bundleOf(channel))).toBe('deployed');
  });

  it.each([
    ['the configuration map', (): void => { mockConfigMapList.mockResolvedValue(DB_DOWN); }],
    ['the global map', (): void => { mockGlobalMapList.mockResolvedValue(DB_DOWN); }],
  ])('fails when %s cannot be loaded', async (what, breakIt) => {
    breakIt();

    const engine = new EngineManager('test-server');
    await expect(engine.deploy(bundleOf(makeChannel()))).rejects.toMatchObject({
      message: `Channel ${CHANNEL_ID} cannot deploy: failed to load ${what}: connection refused`, cause: DB_DOWN.error,
    });
  });
});

describe('EngineManager.deploy of one channel twice at once', () => {
  it('rejects the second request while the first is still deploying', async () => {
    const engine = new EngineManager('test-server');

    const outcomes = await Promise.allSettled([engine.deploy(bundleOf(makeChannel())), engine.deploy(bundleOf(makeChannel()))]);

    expect(outcomes.map((o) => o.status)).toEqual(['fulfilled', 'rejected']);
    expect((outcomes[1] as PromiseRejectedResult).reason).toHaveProperty('message', `Channel ${CHANNEL_ID} is already being deployed`);
  });

  it('allows a new deploy after a failed one', async () => {
    const engine = new EngineManager('test-server');
    await expect(engine.deploy(bundleOf(makeChannel(sourceTransformer(step({ script: 'msg.delete("PID.19"' })))))).rejects.toThrow();

    await expect(engine.deploy(bundleOf(makeChannel()))).resolves.toBeUndefined();
  });
});

// GHSA-r434-hwqg-cvcw: without the roots a File connector refuses every path,
// so this is what makes FILE_CONNECTOR_ROOTS reach the File source and destination.
describe('EngineManager.deploy passes the File roots to the connectors it builds', () => {
  it('gives the source and each destination FILE_CONNECTOR_ROOTS and the server directories', async () => {
    const { createSourceConnector, createDestinationConnector } = await import('@galvanigraph/connectors');
    const { INSTALL_ROOT } = await import('../../lib/file-roots.js');
    const env = { fileRoots: { allowed: ['/srv/files'], denied: [INSTALL_ROOT, process.cwd()] }, channelId: CHANNEL_ID };

    await new EngineManager('test-server').deploy(bundleOf(makeChannel({
      sourceConnectorType: 'FILE',
      sourceConnectorProperties: { directory: '/srv/files/in' },
      destinations: [{
        metaDataId: 1, name: 'Out', enabled: true, connectorType: 'FILE', properties: { directory: '/srv/files/out' },
        queueMode: 'NEVER', retryCount: 0, retryIntervalMs: 0, rotateQueue: false,
      }],
    })));

    expect(vi.mocked(createSourceConnector)).toHaveBeenLastCalledWith(expect.any(String), expect.anything(), { ...env, noResponse: false });
    expect(vi.mocked(createDestinationConnector)).toHaveBeenLastCalledWith(expect.any(String), expect.anything(), env);
  });
});

describe('EngineManager.deploy with a connector that cannot be built', () => {
  it('fails the deploy with the connector error and registers no runtime', async () => {
    // The real factory: which check refuses a non-object tls is its business;
    // the deploy must fail with that error and keep no runtime.
    const actual = await vi.importActual<typeof import('@galvanigraph/connectors')>('@galvanigraph/connectors');
    const props = { port: 6661, tls: 'abc' };
    let factoryError = '';
    try {
      actual.createSourceConnector('TCP_MLLP', props);
    } catch (err) {
      factoryError = err instanceof Error ? err.message : String(err);
    }
    expect(factoryError).toMatch(/tls/i);

    const { createSourceConnector } = await import('@galvanigraph/connectors');
    vi.mocked(createSourceConnector).mockImplementationOnce((type, p) => actual.createSourceConnector(type, p));
    expect(await deployError(bundleOf(makeChannel({ sourceConnectorProperties: props })))).toBe(`Channel ${CHANNEL_ID} source: ${factoryError}`);
  });
});

const BAD_DELIMITED = {
  inboundDataType: 'DELIMITED',
  transformers: [{
    id: 't1', connectorId: null, inboundDataType: 'DELIMITED', outboundDataType: 'DELIMITED',
    inboundProperties: { delimited: { columnDelimiter: '' } }, outboundProperties: {}, inboundTemplate: null, outboundTemplate: null, steps: [],
  }],
};
const DEPLOY_SCRIPT_THROWS = { scripts: [{ scriptType: 'DEPLOY', script: "throw new Error('the deploy script ran');" }] };

function tcpDestination(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    metaDataId: 1, name: 'Out', enabled: true, connectorType: 'TCP_MLLP', properties: { host: 'h', port: 6662 },
    queueMode: 'NEVER', retryCount: 0, retryIntervalMs: 0, rotateQueue: false, ...fields,
  };
}

// A redeploy runs this before it stops the running channel (#480), so it must refuse what deploy
// refuses before it opens anything, with the same error, and never deploy or start the channel.
describe('EngineManager.checkDeploy', () => {
  /** A Channel Reader's undeploy unregisters the running channel's id, so the check never undeploys what it built. */
  async function checkError(bundle: DeploymentBundle): Promise<string> {
    const { createSourceConnector, createDestinationConnector } = await import('@galvanigraph/connectors');
    const engine = new EngineManager('test-server');
    const outcome = await engine.checkDeploy(bundle).then(() => 'passed', (e: unknown) => (e as Error).message);
    expect(engine.getRuntime(CHANNEL_ID)).toBeUndefined();
    const built = [...vi.mocked(createSourceConnector).mock.results, ...vi.mocked(createDestinationConnector).mock.results];
    for (const { value } of built) expect((value as { onUndeploy: ReturnType<typeof vi.fn> }).onUndeploy).not.toHaveBeenCalled();
    return outcome;
  }

  async function refusingDestination(): Promise<void> {
    const { createDestinationConnector } = await import('@galvanigraph/connectors');
    const built = vi.mocked(createDestinationConnector)('TCP_MLLP', {});
    vi.mocked(createDestinationConnector).mockReturnValueOnce({
      ...built, onDeploy: vi.fn().mockResolvedValue({ ok: false, value: null, error: new Error('Host is required') }),
    });
  }

  it.each<[string, Record<string, unknown>, (() => Promise<void>) | undefined]>([
    ['a response from a destination it does not have', { responseMode: 'DESTINATION', responseConnectorName: 'Old Name' }, undefined],
    ['a queued destination on RAW storage', { messageStorageMode: 'RAW', destinations: [tcpDestination({ queueMode: 'ALWAYS' })] }, undefined],
    ['Delimited settings that do not validate', BAD_DELIMITED, undefined],
    ['batch processing on a data type it cannot split', { inboundDataType: 'JSON', sourceConnectorProperties: { port: 6661, processBatch: true } }, undefined],
    ['a source filter that does not compile', sourceFilter(rule({ script: 'return msg.get("MSH.9.1" === ;' })), undefined],
    ['a script that is a draft from Mirth', sourceTransformer(step({ name: 'Map', script: DRAFT })), undefined],
    ['a certificate from the store it cannot read', { sourceConnectorType: 'HTTP' }, async () => {
      mockResolveTls.mockResolvedValueOnce({ ok: false, value: null, error: new Error('certificate 7 not found') });
    }],
    ['a destination whose connector refuses its settings', { destinations: [tcpDestination()] }, refusingDestination],
  ])('refuses %s with the error deploy gives', async (_what, overrides, arrange) => {
    const bundle = bundleOf(makeChannel(overrides));
    await arrange?.();
    const checked = await checkError(bundle);
    await arrange?.();
    const deployed = await deployError(bundle);

    expect(checked).not.toBe('passed');
    expect(checked).toBe(deployed);
  });

  it('passes a channel that deploys, and neither deploys, starts nor runs its deploy script', async () => {
    const { createSourceConnector } = await import('@galvanigraph/connectors');

    expect(await checkError(bundleOf(makeChannel({ destinations: [tcpDestination()], ...DEPLOY_SCRIPT_THROWS })))).toBe('passed');

    const source = vi.mocked(createSourceConnector).mock.results.at(-1)?.value as { onDeploy: ReturnType<typeof vi.fn>; onStart: ReturnType<typeof vi.fn> };
    expect(source.onDeploy).toHaveBeenCalledOnce();
    expect(source.onStart).not.toHaveBeenCalled();
  });
});

describe('What the API answers when a deploy is refused (#503)', () => {
  it.each<[string, Record<string, unknown>, string]>([
    ['a script that is a draft from Mirth', sourceTransformer(step({ name: 'Map', script: DRAFT })), 'Source transformer step "Map" is a draft made from a Mirth script, which nobody has accepted'],
    ['encryption without a key', { encryptData: true }, 'CONTENT_ENCRYPTION_KEY is not configured'],
    ['a queued destination on storage that cannot queue', { messageStorageMode: 'RAW', destinations: [tcpDestination({ queueMode: 'ALWAYS' })] }, 'has a queued destination but message storage mode is RAW'],
  ])('400 with the reason for %s', async (_what, overrides, reason) => {
    expect(await deployAnswer(bundleOf(makeChannel(overrides)))).toEqual({ status: 400, message: expect.stringContaining(reason) });
  });

  it('400 with the reason when a connector refuses its settings, at its deploy check or when it is built', async () => {
    const { createSourceConnector, createDestinationConnector } = await import('@galvanigraph/connectors');
    const built = vi.mocked(createDestinationConnector)('TCP_MLLP', {});
    vi.mocked(createDestinationConnector).mockReturnValueOnce({
      ...built, onDeploy: vi.fn().mockResolvedValue({ ok: false, value: null, error: new Error('Host is required') }),
    });
    expect(await deployAnswer(bundleOf(makeChannel({ destinations: [tcpDestination()] })))).toEqual({ status: 400, message: expect.stringContaining('Destination 1 deploy failed: Host is required') });

    vi.mocked(createSourceConnector).mockImplementationOnce(() => { throw new Error('TLS configuration is invalid'); });
    expect(await deployAnswer(bundleOf(makeChannel()))).toEqual({ status: 400, message: `Channel ${CHANNEL_ID} source: TLS configuration is invalid` });
  });

  it('500 without the path when a connector could not look up a file root', async () => {
    const { createDestinationConnector } = await import('@galvanigraph/connectors');
    const built = vi.mocked(createDestinationConnector)('FILE', {});
    const down = Object.assign(new Error("EIO: i/o error, realpath '/mnt/other-lab'"), { code: 'EIO', syscall: 'realpath' });
    vi.mocked(createDestinationConnector).mockReturnValueOnce({ ...built, onDeploy: vi.fn().mockResolvedValue({ ok: false, value: null, error: down }) });

    expect(await deployAnswer(bundleOf(makeChannel({ destinations: [tcpDestination()] })))).toEqual({ status: 500, message: 'Internal server error' });
  });

  it('400 for a certificate the store does not have, and 500 without details when the store cannot be read', async () => {
    mockResolveTls.mockResolvedValueOnce({ ok: false, value: null, error: new ServiceError('INVALID_INPUT', 'Certificate 7 not found') });
    expect(await deployAnswer(bundleOf(makeChannel({ sourceConnectorType: 'HTTP' })))).toEqual({ status: 400, message: expect.stringContaining('source TLS resolution failed: Certificate 7 not found') });

    mockResolveTls.mockResolvedValueOnce(DB_DOWN);
    expect(await deployAnswer(bundleOf(makeChannel({ sourceConnectorType: 'HTTP' })))).toEqual({ status: 500, message: 'Internal server error' });
  });
});

describe('EngineManager.deploy of data type settings it refuses', () => {
  it('refuses them before it runs the deploy script', async () => {
    expect(await deployError(bundleOf(makeChannel({ ...BAD_DELIMITED, ...DEPLOY_SCRIPT_THROWS })))).toContain('Delimited settings are invalid');
  });
});
