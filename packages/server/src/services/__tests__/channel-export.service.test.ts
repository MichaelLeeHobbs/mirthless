import { describe, it, expect, vi, beforeEach } from 'vitest';
import { stderr } from '@galvanigraph/core-util';

vi.mock('../channel.service.js', () => ({
  ChannelService: {
    getById: vi.fn(),
    getImportState: vi.fn().mockResolvedValue({ ok: true, value: { nextMetaDataId: 4, pending: { source: null, destinations: new Map() } }, error: null }),
    list: vi.fn(),
  },
}));

const listWhole = vi.fn();
vi.mock('../channel-test-case.service.js', () => ({ ChannelTestCaseService: { listWhole } }));

const snapshot = vi.hoisted(() => ({ tx: {}, transaction: vi.fn((run: (tx: unknown) => unknown) => run(snapshot.tx)) }));
vi.mock('../../lib/db.js', () => ({ db: { transaction: snapshot.transaction } }));

vi.mock('../../lib/event-emitter.js', () => ({
  emitEvent: vi.fn(),
}));

vi.mock('../../lib/logger.js', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const { ChannelExportService } = await import('../channel-export.service.js');
const { ChannelService } = await import('../channel.service.js');
const { emitEvent } = await import('../../lib/event-emitter.js');
const { isServiceError, ServiceError } = await import('../../lib/service-error.js');

beforeEach(() => { listWhole.mockResolvedValue({ ok: true, value: [], error: null }); });

const mockGetById = vi.mocked(ChannelService.getById);
const mockList = vi.mocked(ChannelService.list);
const mockEmitEvent = vi.mocked(emitEvent);

function makeChannelDetail(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'ch-001',
    name: 'Test Channel',
    description: 'A test channel',
    enabled: true,
    revision: 1,
    inboundDataType: 'HL7V2',
    outboundDataType: 'HL7V2',
    sourceConnectorType: 'TCP_MLLP',
    sourceConnectorProperties: { host: '0.0.0.0', port: 6661 },
    responseMode: 'NONE',
    responseConnectorName: null,
    initialState: 'STARTED',
    messageStorageMode: 'DEVELOPMENT',
    encryptData: false,
    removeContentOnCompletion: false,
    removeAttachmentsOnCompletion: false,
    pruningEnabled: false,
    pruningMaxAgeDays: null,
    pruningArchiveEnabled: false,
    scripts: [
      { id: 's1', scriptType: 'DEPLOY', script: '' },
      { id: 's2', scriptType: 'UNDEPLOY', script: '' },
    ],
    destinations: [
      {
        id: 'd1', metaDataId: 1, name: 'Dest 1', enabled: true,
        connectorType: 'HTTP', properties: { url: 'http://localhost' },
        queueMode: 'NEVER', retryCount: 0, retryIntervalMs: 10000,
        rotateQueue: false, queueThreadCount: 1, waitForPrevious: false,
      },
    ],
    metadataColumns: [],
    tags: [],
    filters: [],
    transformers: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('ChannelExportService.exportChannel', () => {
  it('exports a single channel successfully', async () => {
    const detail = makeChannelDetail();
    mockGetById.mockResolvedValue({ ok: true, value: detail as never, error: null });

    const result = await ChannelExportService.exportChannel('ch-001');

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.version).toBe(1);
      expect(result.value.channels).toHaveLength(1);
      expect(result.value.channels[0]?.id).toBe('ch-001');
      expect(result.value.channels[0]?.name).toBe('Test Channel');
      expect(result.value.exportedAt).toBeDefined();
    }
  });

  it('reads a channel in one snapshot, or a save meanwhile gives a mixture of two revisions', async () => {
    mockGetById.mockResolvedValue({ ok: true, value: makeChannelDetail() as never, error: null });

    await ChannelExportService.exportChannel('ch-001');

    expect(snapshot.transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { isolationLevel: 'repeatable read', accessMode: 'read only' });
    expect(mockGetById.mock.calls[0]?.[1]).toBe(snapshot.tx);
    expect(vi.mocked(ChannelService.getImportState).mock.calls[0]?.[1]).toBe(snapshot.tx);
    expect(listWhole).toHaveBeenCalledWith('ch-001', snapshot.tx);
  });

  it('exports the script timeout (#334)', async () => {
    mockGetById.mockResolvedValue({ ok: true, value: makeChannelDetail({ scriptTimeoutSeconds: 240 }) as never, error: null });

    const result = await ChannelExportService.exportChannel('ch-001');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.channels[0]?.scriptTimeoutSeconds).toBe(240);
  });

  it.each([[4, 4], [1, 2]])('says which number the next destination gets, also when the stored one, %i, is behind', async (stored, next) => {
    mockGetById.mockResolvedValue({ ok: true, value: makeChannelDetail() as never, error: null });
    vi.mocked(ChannelService.getImportState).mockResolvedValueOnce({ ok: true, value: { nextMetaDataId: stored, pending: { source: null, destinations: new Map() } }, error: null });

    const result = await ChannelExportService.exportChannel('ch-001');

    expect(result.ok && result.value.channels[0]?.nextMetaDataId).toBe(next);
  });

  it('redacts secret connector properties and audits the export (finding 5c)', async () => {
    const detail = makeChannelDetail({
      sourceConnectorProperties: { host: 'lab', port: 6661, password: 'src-secret' },
      destinations: [
        {
          id: 'd1', metaDataId: 1, name: 'DB Dest', enabled: true,
          connectorType: 'DATABASE', properties: { host: 'db', user: 'svc', password: 'dest-secret' },
          queueMode: 'NEVER', retryCount: 0, retryIntervalMs: 10000,
          rotateQueue: false, queueThreadCount: 1, waitForPrevious: false,
        },
      ],
    });
    mockGetById.mockResolvedValue({ ok: true, value: detail as never, error: null });

    const result = await ChannelExportService.exportChannel('ch-001', { userId: 'u1', ipAddress: '10.0.0.9' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const json = JSON.stringify(result.value);
    expect(json).not.toContain('src-secret');
    expect(json).not.toContain('dest-secret');
    expect(result.value.channels[0]?.sourceConnectorProperties['password']).toBe('__REDACTED__');
    expect(result.value.channels[0]?.destinations[0]?.properties['password']).toBe('__REDACTED__');
    expect(result.value.channels[0]?.destinations[0]?.properties['user']).toBe('svc');
    expect(mockEmitEvent).toHaveBeenCalledWith(expect.objectContaining({ name: 'CHANNEL_EXPORTED' }));
  });

  it('includes scripts in export', async () => {
    const detail = makeChannelDetail();
    mockGetById.mockResolvedValue({ ok: true, value: detail as never, error: null });

    const result = await ChannelExportService.exportChannel('ch-001');

    expect(result.ok).toBe(true);
    if (result.ok) {
      const exported = result.value.channels[0];
      expect(exported?.scripts).toHaveLength(2);
      // A script stored before languages existed exports as JavaScript.
      expect(exported?.scripts[0]).toEqual({ scriptType: 'DEPLOY', script: '', language: 'JAVASCRIPT' });
    }
  });

  it('exports each script language and the destination response transformer, so import keeps them', async () => {
    const detail = makeChannelDetail();
    const withTs = {
      ...detail,
      scripts: [{ id: 's', scriptType: 'PREPROCESSOR', script: 'return rawData;', language: 'TYPESCRIPT' }],
      destinations: (detail['destinations'] as ReadonlyArray<Record<string, unknown>>).map((d) => ({
        ...d, responseTransformer: 'return msg;', responseTransformerLanguage: 'TYPESCRIPT',
      })),
    };
    mockGetById.mockResolvedValue({ ok: true, value: withTs as never, error: null });

    const result = await ChannelExportService.exportChannel('ch-001');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const exported = result.value.channels[0];
    expect(exported?.scripts[0]?.language).toBe('TYPESCRIPT');
    expect(exported?.destinations[0]?.responseTransformer).toBe('return msg;');
    expect(exported?.destinations[0]?.responseTransformerLanguage).toBe('TYPESCRIPT');
  });

  it('includes destinations in export', async () => {
    const detail = makeChannelDetail();
    mockGetById.mockResolvedValue({ ok: true, value: detail as never, error: null });

    const result = await ChannelExportService.exportChannel('ch-001');

    expect(result.ok).toBe(true);
    if (result.ok) {
      const exported = result.value.channels[0];
      expect(exported?.destinations).toHaveLength(1);
      expect(exported?.destinations[0]?.name).toBe('Dest 1');
      expect(exported?.destinations[0]?.connectorType).toBe('HTTP');
    }
  });

  it('strips internal IDs from scripts, and keeps those of destinations, which say which one each is', async () => {
    const detail = makeChannelDetail();
    mockGetById.mockResolvedValue({ ok: true, value: detail as never, error: null });

    const result = await ChannelExportService.exportChannel('ch-001');

    expect(result.ok).toBe(true);
    if (result.ok) {
      const exported = result.value.channels[0];
      expect(exported?.scripts[0]).not.toHaveProperty('id');
      const ids = (detail['destinations'] as ReadonlyArray<{ readonly id: string }>).map((d) => d.id);
      expect(ids.length).toBeGreaterThan(0);
      expect(exported?.destinations.map((d) => d.id)).toEqual(ids);
    }
  });

  it('returns error when channel not found', async () => {
    mockGetById.mockResolvedValue({
      ok: false,
      value: null,
      error: stderr({ name: 'ServiceError', message: 'Channel not found', code: 'NOT_FOUND' }),
    });

    const result = await ChannelExportService.exportChannel('nonexistent');
    expect(result.ok).toBe(false);
  });

  it('includes filters and transformers in export', async () => {
    const detail = makeChannelDetail({
      filters: [{
        id: 'f1', connectorId: null,
        rules: [{ id: 'r1', sequenceNumber: 0, enabled: true, name: 'Rule 1', operator: 'AND', type: 'JAVASCRIPT', script: 'true', field: null, condition: null, values: null }],
      }],
      transformers: [{
        id: 't1', connectorId: null,
        inboundDataType: 'HL7V2', outboundDataType: 'HL7V2',
        inboundProperties: {}, outboundProperties: {},
        inboundTemplate: null, outboundTemplate: null,
        steps: [{ id: 's1', sequenceNumber: 0, enabled: true, name: 'Step 1', type: 'JAVASCRIPT', script: 'return msg;', sourceField: null, targetField: null, defaultValue: null, targetMap: null, replacements: null }],
      }],
    });
    mockGetById.mockResolvedValue({ ok: true, value: detail as never, error: null });

    const result = await ChannelExportService.exportChannel('ch-001');

    expect(result.ok).toBe(true);
    if (result.ok) {
      const exported = result.value.channels[0];
      expect(exported?.filters).toHaveLength(1);
      expect(exported?.filters[0]?.rules).toHaveLength(1);
      expect(exported?.transformers).toHaveLength(1);
      expect(exported?.transformers[0]?.steps).toHaveLength(1);
    }
  });
});

describe('ChannelExportService.exportAll', () => {
  it('exports all channels', async () => {
    mockList.mockResolvedValue({
      ok: true,
      value: {
        data: [
          { id: 'ch-1', name: 'Channel 1' },
          { id: 'ch-2', name: 'Channel 2' },
        ],
        pagination: { page: 1, pageSize: 10000, total: 2, totalPages: 1 },
      } as never,
      error: null,
    });

    mockGetById.mockImplementation(async (id) => ({
      ok: true as const,
      value: makeChannelDetail({ id, name: `Channel ${id}` }) as never,
      error: null,
    }));

    const result = await ChannelExportService.exportAll();

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.channels).toHaveLength(2);
    }
  });

  function listOf(ids: readonly string[], total = ids.length): void {
    mockList.mockResolvedValue({
      ok: true,
      value: {
        data: ids.map((id) => ({ id, name: `Channel ${id}` })),
        pagination: { page: 1, pageSize: 10000, total, totalPages: Math.ceil(total / 10000) },
      } as never,
      error: null,
    });
  }

  it('records an export as files once there is an archive, and none for one that is refused', async () => {
    listOf(['ch-1', 'ch-2']);
    const ids = ['3f2a9c1e-0000-4000-8000-000000000001', '3f2a9c1e-0000-4000-8000-000000000002'];
    mockGetById.mockImplementation(async (id) => ({ ok: true as const, value: makeChannelDetail({ id: id === 'ch-1' ? ids[0] : ids[1] }) as never, error: null }));
    const refused = await ChannelExportService.exportAllFiles();
    expect(!refused.ok && isServiceError(refused.error, 'CONFLICT')).toBe(true);
    expect(mockEmitEvent).not.toHaveBeenCalled();

    expect((await ChannelExportService.exportChannelFiles('ch-1')).ok).toBe(true);
    expect(mockEmitEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'CHANNEL_EXPORTED', attributes: { scope: 'single', format: 'files' } }));
  });

  it('fails, naming the channel, when one channel cannot be read', async () => {
    listOf(['ch-1', 'ch-2', 'ch-3']);
    mockGetById.mockImplementation(async (id) => (id === 'ch-2'
      ? { ok: false as const, value: null, error: stderr({ name: 'Error', message: 'connection reset', code: 'ECONNRESET' }) }
      : { ok: true as const, value: makeChannelDetail({ id }) as never, error: null }));

    const result = await ChannelExportService.exportAll();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain('Channel ch-2');
    expect(isServiceError(result.error, 'INTERNAL')).toBe(true);
    expect(mockEmitEvent).not.toHaveBeenCalled();
  });

  it('leaves out a channel deleted after the list was read', async () => {
    listOf(['ch-1', 'ch-2']);
    mockGetById.mockImplementation(async (id) => (id === 'ch-2'
      ? { ok: false as const, value: null, error: stderr(new ServiceError('NOT_FOUND', 'Channel ch-2 not found')) }
      : { ok: true as const, value: makeChannelDetail({ id }) as never, error: null }));

    const result = await ChannelExportService.exportAll();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.channels.map((c) => c.id)).toEqual(['ch-1']);
  });

  it('fails when there are more channels than one export reads', async () => {
    listOf(['ch-1'], 10001);
    mockGetById.mockImplementation(async (id) => ({ ok: true as const, value: makeChannelDetail({ id }) as never, error: null }));

    const result = await ChannelExportService.exportAll();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain('10001');
    expect(mockEmitEvent).not.toHaveBeenCalled();
  });

  it('returns error when list fails', async () => {
    mockList.mockResolvedValue({
      ok: false,
      value: null,
      error: stderr({ name: 'Error', message: 'DB error', code: 'INTERNAL' }),
    });

    const result = await ChannelExportService.exportAll();
    expect(result.ok).toBe(false);
  });
});
