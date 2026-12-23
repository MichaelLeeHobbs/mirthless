import { describe, it, expect, vi } from 'vitest';
import type { Result } from '@galvanigraph/core-util';
import { CONTENT_TYPE } from '@galvanigraph/core-models';
import { MessageProcessor, type DestinationConfig, type MessageStore, type PipelineConfig, type SendToDestination } from '../message-processor.js';
import { VmSandboxExecutor, DEFAULT_EXECUTION_OPTIONS, type CompiledScript } from '../../sandbox/sandbox-executor.js';
import { compileScript, compileTransformerStepsToScript } from '../../sandbox/script-compiler.js';
import type { TypedText } from '../data-type-handler.js';
import { noDeadline } from './support/no-deadline.js';

const ORU = 'MSH|^~\\&|LAB|HOSP|||20260101||ORU^R01|MSG1|P|2.5\rPID|1||4711||DOE^JANE';
const ADT_TEMPLATE = 'MSH|^~\\&|||||||ADT^A08||P|2.5\nPID|1||||\n';
const ADT: TypedText = { content: ADT_TEMPLATE, dataType: 'HL7V2' };
const ORDER: TypedText = { content: '{ "patient": { "id": "" }, "dose": 1.50 }', dataType: 'JSON' };

function ok<T>(value: T): Result<T> {
  return { ok: true, value, error: null } as Result<T>;
}

function makeStore(): MessageStore {
  return {
    createMessage: vi.fn().mockResolvedValue(ok({ messageId: 1, correlationId: '00000000-0000-0000-0000-000000000099' })),
    createConnectorMessage: vi.fn().mockResolvedValue(ok(undefined)),
    updateConnectorMessageStatus: vi.fn().mockResolvedValue(ok(undefined)),
    storeContent: vi.fn().mockResolvedValue(ok(undefined)),
    markProcessed: vi.fn().mockResolvedValue(ok(undefined)),
    enqueue: vi.fn().mockResolvedValue(ok(undefined)),
    enqueueBehind: vi.fn().mockResolvedValue(ok(false)),
    loadContent: vi.fn().mockResolvedValue(ok(null)),
    incrementStats: vi.fn().mockResolvedValue(ok(undefined)),
    dequeue: vi.fn().mockResolvedValue(ok([])),
    release: vi.fn().mockResolvedValue(ok(undefined)),
    removeCompletedContent: vi.fn().mockResolvedValue(ok(undefined)),
  };
}

async function script(code: string): Promise<CompiledScript> {
  const compiled = await compileScript(code, { sourcefile: 'test.ts' });
  if (!compiled.ok) throw compiled.error;
  return compiled.value;
}

/** The steps as deploy compiles them for a transformer with a template. */
async function building(...steps: string[]): Promise<CompiledScript> {
  const body = compileTransformerStepsToScript(
    steps.map((step) => ({ enabled: true, type: 'JAVASCRIPT', script: step })), 'HL7V2', { dataType: 'HL7V2' },
  );
  if (!body.ok) throw body.error;
  return script(body.value ?? '');
}

const destination = (overrides: Partial<DestinationConfig> = {}): DestinationConfig => ({
  metaDataId: 1, name: 'Out', enabled: true, scripts: {}, queueMode: 'NEVER', ...overrides,
});

interface Ran {
  readonly status: string;
  readonly sent: string | undefined;
  readonly stored: ReadonlyArray<{ readonly metaDataId: number; readonly contentType: number; readonly content: string; readonly dataType: string }>;
}

async function run(config: Partial<PipelineConfig>, content = ORU): Promise<Ran> {
  const store = makeStore();
  const send = vi.fn<SendToDestination>().mockResolvedValue(ok({ status: 'SENT' as const, content: 'done' }));
  const processor = new MessageProcessor(new VmSandboxExecutor(), store, send, {
    channelId: '00000000-0000-0000-0000-000000000001', serverId: 'server-01', dataType: 'HL7V2', scripts: {}, destinations: [destination()], ...config,
  }, DEFAULT_EXECUTION_OPTIONS);
  const result = await processor.processMessage({ rawContent: content, sourceMap: {} }, noDeadline());
  if (!result.ok) throw result.error;
  return {
    status: result.value.status,
    sent: send.mock.calls[0]?.[2],
    stored: vi.mocked(store.storeContent).mock.calls.map(([, , metaDataId, contentType, text, dataType]) => ({ metaDataId, contentType, content: text, dataType })),
  };
}

/** What one processor sends of each message, as a deployed channel handles them. */
async function runEach(config: Partial<PipelineConfig>, contents: readonly string[]): Promise<readonly string[]> {
  const send = vi.fn<SendToDestination>().mockResolvedValue(ok({ status: 'SENT' as const, content: 'done' }));
  const processor = new MessageProcessor(new VmSandboxExecutor(), makeStore(), send, {
    channelId: '00000000-0000-0000-0000-000000000001', serverId: 'server-01', dataType: 'HL7V2', scripts: {}, destinations: [destination()], ...config,
  }, DEFAULT_EXECUTION_OPTIONS);
  for (const rawContent of contents) await processor.processMessage({ rawContent, sourceMap: {} }, noDeadline());
  return send.mock.calls.map((call) => call[2]);
}

describe('a source transformer with an outbound template', () => {
  it('sends the template as its steps filled it from the message', async () => {
    const transformer = await building("tmp.set('PID.3', msg.get('PID.3'));", "tmp.set('PID.5', msg.get('PID.5.1'));");
    const { sent } = await run({ scripts: { sourceTransformer: transformer }, outboundTemplate: ADT });
    expect(sent).toBe('MSH|^~\\&|||||||ADT^A08||P|2.5\rPID|1||4711||DOE');
  });

  it('sends the template unchanged, as its data type writes it, when no step touches tmp', async () => {
    const { sent } = await run({ scripts: { sourceTransformer: await building("msg.set('PID.3', '1');") }, outboundTemplate: ADT });
    expect(sent).toBe('MSH|^~\\&|||||||ADT^A08||P|2.5\rPID|1||||');
  });

  it('sends the template of a transformer without steps', async () => {
    const { sent } = await run({ scripts: { sourceTransformer: await building() }, outboundTemplate: ORDER });
    expect(sent).toBe('{"patient":{"id":""},"dose":1.50}');
  });

  it('starts each message from the template, not from what the last one made of it', async () => {
    const sourceTransformer = await building("if (msg.get('PID.5.1') === 'DOE') tmp.set('PID.5', 'DOE');");
    const sent = await runEach({ scripts: { sourceTransformer }, outboundTemplate: ADT }, [ORU, ORU.replace('DOE', 'ROE')]);
    expect(sent).toEqual(['MSH|^~\\&|||||||ADT^A08||P|2.5\rPID|1||||DOE', 'MSH|^~\\&|||||||ADT^A08||P|2.5\rPID|1||||']);
  });

  it('sends tmp when a step ends the transformer early', async () => {
    const transformer = await building("tmp.patient.id = msg.get('PID.3');", 'return;', "tmp.patient.id = 'not reached';");
    const { sent } = await run({ scripts: { sourceTransformer: transformer }, outboundTemplate: ORDER });
    expect(sent).toBe('{"patient":{"id":"4711"},"dose":1.50}');
  });

  it('sends what a step returns in place of tmp', async () => {
    const { sent } = await run({ scripts: { sourceTransformer: await building("return { id: msg.get('PID.3') };") }, outboundTemplate: ORDER });
    expect(sent).toBe('{"id":"4711"}');
  });

  it('sends the message itself when a step makes tmp the message', async () => {
    const { sent } = await run({ scripts: { sourceTransformer: await building("tmp = msg; tmp.set('PID.3', '1');") }, outboundTemplate: ADT });
    expect(sent).toBe(ORU.replace('4711', '1'));
  });

  it('starts the transformer from the template, not from what the filter made of it', async () => {
    const sourceFilter = await script("tmp.set('PID.5', 'FILTER'); return true;");
    const { sent } = await run({ scripts: { sourceFilter, sourceTransformer: await building() }, outboundTemplate: ADT });
    expect(sent).toBe('MSH|^~\\&|||||||ADT^A08||P|2.5\rPID|1||||');
  });

  it('gives the filter the template as tmp', async () => {
    const sourceFilter = await script("return tmp.get('MSH.9.2') === 'A08' && msg.get('MSH.9.2') === 'R01';");
    const { status } = await run({ scripts: { sourceFilter, sourceTransformer: await building() }, outboundTemplate: ADT });
    expect(status).toBe('SENT');
  });

  it('stores what it made in the data type of the template, and what is sent of it', async () => {
    const { stored } = await run({ scripts: { sourceTransformer: await building() }, outboundTemplate: ORDER });
    const ofType = (type: number): string | undefined => stored.find((row) => row.contentType === type)?.dataType;
    expect([ofType(CONTENT_TYPE.RAW), ofType(CONTENT_TYPE.TRANSFORMED), ofType(CONTENT_TYPE.SENT)]).toEqual(['HL7V2', 'JSON', 'JSON']);
  });

  it('gives destinations and the postprocessor the message in the data type of the template', async () => {
    const { sent, status } = await run({
      scripts: {
        sourceTransformer: await building("tmp.patient.id = msg.get('PID.3');"),
        postprocessor: await script("if (msg.patient.id !== '4711') throw new Error('not the order');"),
      },
      outboundTemplate: ORDER,
      destinations: [destination({
        scripts: { filter: await script("return msg.patient.id === '4711';"), transformer: await script("msg.patient.id += '-X'; return msg;") },
      })],
    });
    expect([sent, status]).toEqual(['{"patient":{"id":"4711-X"},"dose":1.50}', 'SENT']);
  });

  it('fails the message when tmp cannot be written', async () => {
    const { status, sent } = await run({ scripts: { sourceTransformer: await building('tmp.self = tmp;') }, outboundTemplate: ORDER });
    expect([status, sent]).toEqual(['ERROR', undefined]);
  });
});

describe('a destination transformer with an outbound template', () => {
  const xml: TypedText = { content: '<order>\n  <id/>\n</order>', dataType: 'XML' };

  it('sends its own message, and leaves the other destinations theirs', async () => {
    const store = makeStore();
    const send = vi.fn<SendToDestination>().mockResolvedValue(ok({ status: 'SENT' as const, content: 'done' }));
    const processor = new MessageProcessor(new VmSandboxExecutor(), store, send, {
      channelId: '00000000-0000-0000-0000-000000000001', serverId: 'server-01', dataType: 'HL7V2', scripts: {},
      destinations: [
        destination({ scripts: { transformer: await building("tmp.order.id = msg.get('PID.3');") }, outboundTemplate: xml }),
        destination({ metaDataId: 2, name: 'As received' }),
      ],
    }, DEFAULT_EXECUTION_OPTIONS);
    await processor.processMessage({ rawContent: ORU, sourceMap: {} }, noDeadline());
    const sentBy = new Map(send.mock.calls.map((call) => [call[0], call[2]]));
    expect(sentBy.get(1)).toBe('<order>\n  <id>4711</id>\n</order>');
    expect(sentBy.get(2)).toBe(ORU);
    const sentTypes = vi.mocked(store.storeContent).mock.calls.filter((c) => c[3] === CONTENT_TYPE.SENT).map((c) => [c[2], c[5]]);
    expect(sentTypes).toEqual(expect.arrayContaining([[1, 'XML'], [2, 'HL7V2']]));
  });

  it('gives its filter the template as tmp', async () => {
    const filter = await script("return tmp.order !== undefined && msg.get('PID.3') === '4711';");
    const { status, sent } = await run({ destinations: [destination({ scripts: { filter, transformer: await building() }, outboundTemplate: xml })] });
    expect([status, sent]).toEqual(['SENT', '<order>\n  <id></id>\n</order>']);
  });
});

describe('a transformer without an outbound template', () => {
  it('has the message as tmp and sends msg', async () => {
    const sourceTransformer = await script("msg.set('PID.3', tmp.get('PID.3') + '9'); return msg;");
    expect((await run({ scripts: { sourceTransformer } })).sent).toBe(ORU.replace('4711', '47119'));
  });
});
