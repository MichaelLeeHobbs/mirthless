import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockChannelService = { getById: vi.fn() };
const mockTemplates = { listTemplatesForChannel: vi.fn(), listTemplates: vi.fn() };
const emitAuditEvent = vi.fn();
const recordOrRefuse = vi.fn(async () => ({ ok: true, value: undefined }));
const getResource = vi.fn(async () => 'from-resource');
const collectionFind = vi.fn(async () => []);

vi.mock('../channel.service.js', () => ({ ChannelService: mockChannelService }));
vi.mock('../code-template.service.js', () => ({ CodeTemplateService: mockTemplates }));
vi.mock('../../lib/event-emitter.js', () => ({ emitAuditEvent }));
vi.mock('../audit.service.js', () => ({ AuditService: { recordOrRefuse } }));
vi.mock('../../engine.js', () => ({
  createResourceBridge: () => getResource,
  createCollectionBridge: () => ({ find: collectionFind }),
}));

const { ScriptTestRunService } = await import('../script-test-run.service.js');
const { TEST_RUN_START_LIMIT_MS, TEST_RUN_TIMEOUT_MS } = await import('../../lib/test-run-limits.js');
const { ServiceError } = await import('../../lib/service-error.js');

const ADT = 'MSH|^~\\&|EPIC|HOSP|GF|HOSP|20261115093000||ADT^A01|MSG1|P|2.5.1\rPID|1||4821193^^^HOSP^MR||NGUYEN^AVERY';
const CHANNEL_ID = '00000000-0000-0000-0000-000000000001';
const BOTH_READS = { resources: true, collections: true } as const;

function ok<T>(value: T): { ok: true; value: T; error: null } {
  return { ok: true, value, error: null };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockChannelService.getById.mockResolvedValue(ok({
    id: CHANNEL_ID, scriptTimeoutSeconds: 5, destinations: [{ name: 'To EHR', metaDataId: 1, enabled: true }, { name: 'Archive', metaDataId: 2, enabled: true }, { name: 'Old', metaDataId: 3, enabled: false }],
  }));
  mockTemplates.listTemplatesForChannel.mockResolvedValue(ok([
    { type: 'FUNCTION', contexts: ['SOURCE_FILTER_TRANSFORMER'], code: "function family(m: any): string { return m.get('PID.5.1'); }" },
  ]));
  mockTemplates.listTemplates.mockResolvedValue(ok([]));
});

async function run(...args: Parameters<typeof ScriptTestRunService.run>): ReturnType<typeof ScriptTestRunService.run> {
  const result = await ScriptTestRunService.run(...args);
  // Nothing ran, so whatever the test asserts next would fail without saying why, or pass.
  const error = result.ok ? result.value.error : null;
  if (error?.startsWith(`The test run could not start within ${String(TEST_RUN_START_LIMIT_MS / 1000)} s`) === true) throw new Error(error);
  return result;
}

describe('ScriptTestRunService.run', () => {
  it("runs with the channel's templates and destinations and returns the result", async () => {
    const result = await run({
      kind: 'transformer', dataType: 'HL7V2', templateContext: 'SOURCE_FILTER_TRANSFORMER', destinationSet: true,
      channelId: CHANNEL_ID, sample: ADT,
      script: "logger.info(family(msg));\nlogger.info(await getResource('codes'));\ndestinationSet.remove('Archive');",
    }, undefined, BOTH_READS);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.error).toBeNull();
    expect(result.value.outcome).toBe('completed');
    expect(result.value.logs.map((l) => l.message)).toEqual(['NGUYEN', 'from-resource']);
    expect(result.value.destinations).toEqual(['To EHR']);
    expect(mockTemplates.listTemplatesForChannel).toHaveBeenCalledWith(CHANNEL_ID);
  });

  it.each([
    ['a channel that is not saved', undefined], ['a saved channel', CHANNEL_ID],
  ])('goes by the destinations as they are in the editor: %s', async (_what, channelId) => {
    const routed = await run({
      kind: 'transformer', dataType: 'HL7V2', templateContext: 'SOURCE_FILTER_TRANSFORMER', destinationSet: true, channelId, sample: ADT,
      destinations: [{ name: 'Lab', metaDataId: null, enabled: true }, { name: 'EHR renamed', metaDataId: 1, enabled: true }, { name: 'Off', metaDataId: null, enabled: false }],
      script: "destinationSet.removeAllExcept(['Lab', 'Off']);",
    }, undefined, BOTH_READS);

    expect(routed).toMatchObject({ ok: true, value: { error: null, outcome: 'completed', destinations: ['Lab'], logs: [] } });
  });

  it.each([
    ['resources:read', { resources: false, collections: true }, "await getCollection('orders').find({}); await getResource('codes');", collectionFind, getResource],
    ['collections:read', { resources: true, collections: false }, "await getResource('codes'); await getCollection('orders').find({});", getResource, collectionFind],
  ] as const)('wires a read only for a caller holding its read permission, and names the one missing (D-310): %s', async (missing, reads, script, held, refused) => {
    const result = await run({ kind: 'script', destinationSet: false, sample: '', script }, { userId: 'u1', ipAddress: null }, reads);

    expect(held).toHaveBeenCalledOnce();
    expect(refused).not.toHaveBeenCalled();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.outcome).toBe('error');
    expect(result.value.error).toContain(missing);
  });

  it("reads the sample with the editor's data type settings, as deploy reads them (#474)", async () => {
    const result = await run({
      kind: 'transformer', dataType: 'DELIMITED', destinationSet: false, sample: '1|Test\n',
      dataTypeProperties: { delimited: { columnDelimiter: '|', columnNames: ['mrn', 'name'] } },
      script: 'logger.info(JSON.stringify(msg));',
    }, undefined, BOTH_READS);
    expect(result.ok && result.value.logs.map((l) => l.message)).toEqual(['[{"mrn":"1","name":"Test"}]']);
  });

  it('refuses data type settings that would not deploy, and runs nothing', async () => {
    const result = await run({
      kind: 'script', dataType: 'DELIMITED', destinationSet: false, sample: '1\n', script: 'return 1;',
      dataTypeProperties: { delimited: { columnDelimiter: '\n' } },
    }, undefined, BOTH_READS);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatchObject({ code: 'INVALID_INPUT', message: 'Delimited settings are invalid: Column and record delimiters must differ' });
    expect(recordOrRefuse).not.toHaveBeenCalled();
    expect(emitAuditEvent).not.toHaveBeenCalled();
    expect((await run({ kind: 'script', destinationSet: false, sample: '', script: 'return 1;' }, undefined, BOTH_READS)).ok).toBe(true);
  });

  it('gives a transformer its outbound template as tmp, and shows the message it makes', async () => {
    const template = { content: '{"id":""}', dataType: 'JSON', properties: {} } as const;
    const step = { kind: 'transformer', dataType: 'HL7V2', destinationSet: false, sample: 'MSH|^~\\&|||||||ADT^A08|7|P|2.5\r' } as const;
    const filled = await run({ ...step, script: "tmp.id = msg.get('MSH.10');", outboundTemplate: template }, undefined, BOTH_READS);
    expect(filled.ok && filled.value.output).toBe('{"id":"7"}');
    const blank = await run({ ...step, script: '', outboundTemplate: { ...template, content: ' ' } }, undefined, BOTH_READS);
    expect(blank.ok && blank.value.output).toBe('MSH|^~\\&|||||||ADT^A08|7|P|2.5');
  });

  it('refuses an outbound template that would not deploy', async () => {
    const result = await run({
      kind: 'transformer', dataType: 'RAW', destinationSet: false, sample: 'x', script: '', outboundTemplate: { content: '{', dataType: 'JSON', properties: {} },
    }, undefined, BOTH_READS);
    if (!result.ok) expect(result.error).toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining('The outbound template cannot be used: it is not valid JSON: ') });
    expect(result.ok).toBe(false);
  });

  it('audits who ran a script for which channel, never the sample', async () => {
    await run(
      { kind: 'filter', dataType: 'HL7V2', destinationSet: false, channelId: CHANNEL_ID, sample: ADT, script: 'return true;' },
      { userId: 'u1', ipAddress: '10.0.0.1' },
      BOTH_READS,
    );

    expect(recordOrRefuse).toHaveBeenCalledTimes(1);
    const event = (recordOrRefuse.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(event).toMatchObject({ action: 'SCRIPT_TEST_RUN', outcome: 'SUCCESS', userId: 'u1', channelId: CHANNEL_ID });
    expect(JSON.stringify(event)).not.toContain('NGUYEN');
  });

  it('withholds the result, with AUDIT_UNAVAILABLE, when the run cannot be recorded', async () => {
    recordOrRefuse.mockResolvedValueOnce({ ok: false, error: Object.assign(new Error('audit down'), { name: 'ServiceError', code: 'AUDIT_UNAVAILABLE' }) } as never);

    const result = await run({ kind: 'script', destinationSet: false, sample: '', script: 'return 1;' }, { userId: 'u1', ipAddress: null }, BOTH_READS);

    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: 'AUDIT_UNAVAILABLE' });
  });

  it('stops an endless loop at the test-run limit, even for a channel that allows longer', async () => {
    // Short enough that a run given this limit by mistake ends, and reports it, before the test times out.
    const channelLimitSeconds = 4 * (TEST_RUN_TIMEOUT_MS / 1_000);
    mockChannelService.getById.mockResolvedValue(ok({ id: CHANNEL_ID, scriptTimeoutSeconds: channelLimitSeconds, destinations: [] }));
    const result = await run({
      kind: 'script', dataType: 'HL7V2', destinationSet: false, channelId: CHANNEL_ID, sample: ADT, script: 'while (true) {}',
    }, undefined, BOTH_READS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.outcome).toBe('error');
    // The sandbox's own words. The worker's backstop, 2 x the limit + 5 s, says "was stopped after" the same limit.
    expect(result.value.error).toBe(`Script execution timed out after ${String(TEST_RUN_TIMEOUT_MS)}ms`);
  });

  it('runs one test at a time per server, and the second after the first', async () => {
    // Longer than a second worker takes to start, so that it would overtake.
    const slow = 'const end = Date.now() + 3000; while (Date.now() < end) {} return 1;';
    const ended: string[] = [];
    const ends = async (name: string, script: string): Promise<void> => {
      const result = await run({ kind: 'script', destinationSet: false, sample: '', script }, undefined, BOTH_READS);
      expect(result).toMatchObject({ ok: true, value: { outcome: 'completed' } });
      ended.push(name);
    };
    await Promise.all([ends('first', slow), ends('second', 'return 1;')]);
    expect(ended).toEqual(['first', 'second']);
  });

  it('audits a run whose script fails, as well as one that succeeds', async () => {
    await run({ kind: 'script', destinationSet: false, sample: '', script: "throw new Error('bad');" }, { userId: 'u1', ipAddress: null }, BOTH_READS);
    expect(recordOrRefuse).toHaveBeenCalledTimes(1);
    expect((recordOrRefuse.mock.calls[0] as unknown[])[0]).toMatchObject({ action: 'SCRIPT_TEST_RUN', outcome: 'FAILURE', userId: 'u1' });
  });

  it('refuses a channel that does not exist', async () => {
    mockChannelService.getById.mockResolvedValue({ ok: false, value: null, error: new ServiceError('NOT_FOUND', 'Channel not found') });
    const result = await run({
      kind: 'script', destinationSet: false, channelId: CHANNEL_ID, sample: '', script: 'return 1;',
    }, undefined, BOTH_READS);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toHaveProperty('code', 'NOT_FOUND');
    expect(recordOrRefuse).not.toHaveBeenCalled();
    expect(emitAuditEvent).not.toHaveBeenCalled();
  });

  it('reports a channel that could not be read as the read failure, not as missing', async () => {
    mockChannelService.getById.mockResolvedValue({ ok: false, value: null, error: new Error('connection refused') });
    const result = await run({
      kind: 'script', destinationSet: false, channelId: CHANNEL_ID, sample: '', script: 'return 1;',
    }, undefined, BOTH_READS);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toBe('connection refused');
    expect(result.error).not.toHaveProperty('code', 'NOT_FOUND');
    expect(recordOrRefuse).not.toHaveBeenCalled();
  });

  it('uses every template when no channel is given', async () => {
    const template = (code: string): object => ({ type: 'FUNCTION', contexts: ['SOURCE_FILTER_TRANSFORMER'], code });
    mockTemplates.listTemplates.mockResolvedValue(ok([
      template("function one(): string { return 'one'; }"), template("function two(): string { return 'two'; }"),
    ]));

    const result = await run({
      kind: 'script', templateContext: 'SOURCE_FILTER_TRANSFORMER', destinationSet: false, sample: '', script: 'logger.info(one() + two());',
    }, undefined, BOTH_READS);

    expect(result.ok && result.value.logs.map((l) => l.message)).toEqual(['onetwo']);
    expect(mockChannelService.getById).not.toHaveBeenCalled();
  });
});
