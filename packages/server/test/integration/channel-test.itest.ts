// A test of a channel gives what the deployed channel gives, and leaves nothing behind (#345, D-603).

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Server } from 'node:http';
import { CONTENT_TYPE, channelTestCaseSchema, createChannelSchema, updateChannelSchema, type ChannelReplay, type ChannelTestCaseInput, type ChannelTestResult, type ReplayedMessage, type ReplayedMessageDetail, type TriedTestCase } from '@galvanigraph/core-models';
import {
  adminActor, apiCall, closeServer, deleteTestChannel, describeIntegration, listen, loadServerModules, trackRecords, unwrap, userWithRole, WAIT,
  type ServerModules, type TestActor,
} from './_setup.js';
import { databaseDestination } from './_database-destination.js';

describeIntegration('A test of a channel, beside the same channel deployed (real Postgres, real HTTP partner)', () => {
  const TABLE = 'itest_channel_test';
  const RESOURCE = 'itest-345-codes';
  const COLLECTION = 'itest-345-orders';
  let mods: ServerModules;
  let recorded: () => Promise<void>;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let tests: typeof import('../../src/services/channel-test.service.js').ChannelTestService;
  let replays: typeof import('../../src/services/channel-replay.service.js').ChannelReplayService;
  let engineMod: typeof import('../../src/engine.js');
  let partner: { readonly server: Server; readonly base: string };
  let api: { readonly server: Server; readonly base: string } | undefined;
  let folder: string;
  /** What the partner answers, by destination. */
  let answers: NonNullable<ChannelTestCaseInput['answers']> = [];
  let requests = 0;
  const created: string[] = [];

  beforeAll(async () => {
    folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'itest-345-')));
    vi.stubEnv('FILE_CONNECTOR_ROOTS', folder);
    mods = await loadServerModules();
    recorded = await trackRecords();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    ({ ChannelTestService: tests } = await import('../../src/services/channel-test.service.js'));
    ({ ChannelReplayService: replays } = await import('../../src/services/channel-replay.service.js'));
    engineMod = await import('../../src/engine.js');
    const { ResourceService } = await import('../../src/services/resource.service.js');
    unwrap(await ResourceService.create({ name: RESOURCE, description: '', mimeType: 'text/plain', content: 'F=Female' }, actor));
    unwrap(await mods.CollectionService.create({ name: COLLECTION, description: '', indexedFields: ['order'], defaultTtlSeconds: null }, actor));
    await mods.pool.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (content text)`);
    partner = await listen((req, res) => {
      requests += 1;
      const given = answers.find((a) => `/${String(a.metaDataId)}` === req.url);
      req.resume().on('end', () => {
        res.writeHead(given?.status === 'SENT' ? 200 : 500, { 'content-type': 'text/plain; charset=utf-8' }).end(given?.content ?? '');
      });
    });
  });

  beforeEach(() => { answers = []; });

  afterEach(async () => {
    for (const id of created.splice(0)) {
      if (engineMod.getEngine().getRuntime(id)) {
        await deployment.stop(id, actor);
        await deployment.undeploy(id, actor);
      }
      await deleteTestChannel(mods, id);
    }
  });

  afterAll(async () => {
    if (engineMod) await engineMod.getEngine().dispose();
    await closeServer(partner?.server);
    await closeServer(api?.server);
    if (mods) {
      await mods.pool.query('DELETE FROM resources WHERE name = $1', [RESOURCE]);
      await mods.pool.query('DELETE FROM collections WHERE name = $1', [COLLECTION]);
      await mods.pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
      await mods.pool.end();
    }
    vi.unstubAllEnvs();
    await fs.rm(folder, { recursive: true, force: true });
  });

  async function channel(over: Record<string, unknown>): Promise<string> {
    const { id } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-345-${randomUUID()}`, enabled: true, inboundDataType: 'RAW', outboundDataType: 'RAW', properties: { initialState: 'STARTED' },
      sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {},
      ...over,
    }), actor));
    created.push(id);
    return id;
  }

  const http = (metaDataId: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    name: `Partner ${String(metaDataId)}`, connectorType: 'HTTP', retryIntervalMs: 100,
    properties: { url: `${partner.base}/${String(metaDataId)}`, method: 'POST', contentType: 'text/plain' }, ...over,
  });
  const javaScript = (script: string): Record<string, unknown> => ({ name: 'Script', connectorType: 'JAVASCRIPT', properties: { script } });
  const step = (script: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({ inboundDataType: 'RAW', outboundDataType: 'RAW', steps: [{ type: 'JAVASCRIPT', script }], ...over });
  const rule = (script: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({ rules: [{ type: 'JAVASCRIPT', script }], ...over });

  const ALL_MAPS = { configuration: true, globalMap: true };

  /** The replay of one message, once the deployed channel has finished with it. */
  async function replayed(channelId: string, messageId: number): Promise<ReplayedMessage> {
    let message: ReplayedMessage | undefined;
    await vi.waitFor(async () => {
      const replay = unwrap(await replays.replay(channelId, { messageIds: [messageId] }, ALL_MAPS, new AbortController().signal));
      expect(replay.settingsChanged).toEqual([]);
      message = replay.messages[0];
      expect(message?.reasons).not.toContain('NOT_FINISHED');
    }, WAIT);
    return message!;
  }

  interface Outcome {
    readonly reply: Readonly<Record<string, unknown>>;
    readonly destinations: ReadonlyArray<Readonly<Record<string, unknown>>>;
    readonly metadata: unknown;
  }

  const outcomeOf = ({ reply, destinations, metadata }: ChannelTestResult): Outcome => ({
    reply: { ...reply },
    destinations: destinations.map(({ metaDataId, status, content, response, error }) => ({ metaDataId, status, content, response, error })),
    metadata,
  });

  async function storedOutcome(channelId: string, messageId: number, numbers: readonly number[]): Promise<Omit<Outcome, 'reply'>> {
    const key = [channelId, messageId];
    const statuses = await mods.pool.query<{ id: number; status: string }>('SELECT meta_data_id AS id, status FROM connector_messages WHERE channel_id = $1 AND message_id = $2', key);
    const contents = await mods.pool.query<{ id: number; type: number; content: string }>(
      'SELECT meta_data_id AS id, content_type AS type, content FROM message_content WHERE channel_id = $1 AND message_id = $2', key,
    );
    const metadata = await mods.pool.query<{ metadata: unknown }>('SELECT metadata FROM message_custom_metadata WHERE channel_id = $1 AND message_id = $2', key);
    const first = (id: number, ...types: readonly number[]): string | null =>
      types.map((type) => contents.rows.find((c) => c.id === id && c.type === type)?.content).find((c) => c !== undefined) ?? null;
    return {
      destinations: numbers.map((metaDataId) => ({
        metaDataId,
        status: statuses.rows.find((s) => s.id === metaDataId)?.status ?? 'NOT_ROUTED',
        content: first(metaDataId, CONTENT_TYPE.SENT),
        response: first(metaDataId, CONTENT_TYPE.RESPONSE_TRANSFORMED, CONTENT_TYPE.RESPONSE),
        error: first(metaDataId, CONTENT_TYPE.PROCESSING_ERROR, CONTENT_TYPE.ERROR),
      })),
      metadata: metadata.rows[0]?.metadata ?? {},
    };
  }

  const sent = (metaDataId: number, content = `taken by ${String(metaDataId)}`): (typeof answers)[number] => ({ metaDataId, status: 'SENT', content });
  const refused = (metaDataId: number): (typeof answers)[number] => ({ metaDataId, status: 'ERROR', content: 'no room', error: 'HTTP 500' });

  interface Sample {
    readonly channel: () => Record<string, unknown>;
    readonly input?: string;
    readonly answers?: typeof answers;
    readonly calls?: ChannelTestCaseInput['calls'];
    /** Of a script that is meant to fail before the message is routed. */
    readonly error?: string;
  }

  const ADT = 'MSH|^~\\&|LAB|HOSP|EHR|HOSP|20261201||ADT^A01|MSG1|P|2.5\rPID|1||MRN7||DOE^JANE||19700101|F\r';
  const twoPartners = (): Record<string, unknown> => ({ destinations: [http(1), http(2)] });

  const SAMPLES: Readonly<Record<string, Sample>> = {
    'every kind of script, maps and a metadata column': {
      input: 'F',
      channel: () => ({
        scripts: {
          deploy: "$gc('table', 'site A');", preprocessor: "return msg + '!';",
          postprocessor: "return 'done ' + $r('Partner 1').content;",
        },
        responseMode: 'POSTPROCESSOR',
        filters: [rule("return msg.startsWith('F');"), rule('return true;', { metaDataId: 1 })],
        transformers: [step("$c('sex', await getResource('itest-345-codes')); msg = msg + ' at ' + $gc('table');"), step("msg = msg + ' ' + $c('sex');", { metaDataId: 1 })],
        metadataColumns: [{ name: 'sex', dataType: 'STRING', mappingExpression: 'sex' }],
        destinations: [http(1, { responseTransformer: "return msg.toUpperCase();" })],
      }),
      answers: [sent(1)],
      calls: [{ at: 0, kind: 'getResource', target: RESOURCE, result: 'F=Female' }],
    },
    'an outbound template': {
      input: ADT,
      channel: () => ({
        inboundDataType: 'HL7V2', outboundDataType: 'JSON',
        transformers: [step("tmp.id = msg.get('MSH.10'); tmp.patient = msg.get('PID.3');", { inboundDataType: 'HL7V2', outboundDataType: 'JSON', outboundTemplate: '{"id":"","patient":""}' })],
        destinations: [http(1)],
      }),
      answers: [sent(1)],
    },
    'a message its source filters': { channel: () => ({ ...twoPartners(), filters: [rule('return false;')] }) },
    'a destination that filters, one left out and one switched off': {
      channel: () => ({
        destinations: [http(1), http(2), http(3, { enabled: false }), http(4)],
        filters: [rule('return false;', { metaDataId: 1 })],
        transformers: [step("destinationSet.remove('Partner 2');")],
      }),
      answers: [sent(4)],
    },
    'a source transformer that fails': { channel: () => ({ ...twoPartners(), transformers: [step("throw new Error('no such code');")] }), error: 'no such code' },
    'a destination transformer that fails': {
      channel: () => ({ ...twoPartners(), transformers: [step("throw new Error('no such code');", { metaDataId: 1 })] }), answers: [sent(2)],
    },
    'a response transformer that fails': { channel: () => ({ destinations: [http(1, { responseTransformer: "throw new Error('not an ACK');" })] }), answers: [sent(1)] },
    'a partner that refuses, before one that waits for it': {
      channel: () => ({ destinations: [http(1), http(2, { waitForPrevious: true }), http(3)] }), answers: [refused(1), sent(2), sent(3)],
    },
    'a chain that reads the answer before it': {
      channel: () => ({ destinations: [http(1), http(2, { waitForPrevious: true })], transformers: [step("msg = 'after ' + $r('Partner 1').content;", { metaDataId: 2 })] }),
      answers: [sent(1), sent(2)],
    },
    'a JavaScript destination': {
      channel: () => ({ destinations: [javaScript("return 'made of ' + msg;"), http(2)] }), answers: [sent(2)],
    },
    'a JavaScript destination that fails': { channel: () => ({ destinations: [javaScript("throw new Error('full');")] }) },
    'the queue mode ALWAYS, with a response transformer': {
      channel: () => ({ destinations: [http(1, { queueMode: 'ALWAYS', responseTransformer: "return 'read ' + msg;" }), http(2)] }), answers: [sent(1), sent(2)],
    },
    'the queue mode ON_FAILURE, with a partner that answers': { channel: () => ({ destinations: [http(1, { queueMode: 'ON_FAILURE' })] }), answers: [sent(1)] },
    ...Object.fromEntries(['NONE', 'AUTO_BEFORE', 'AUTO_AFTER_TRANSFORMER', 'AUTO_AFTER_DESTINATIONS', 'DESTINATION'].flatMap((responseMode) => {
      const over = (): Record<string, unknown> => ({ ...twoPartners(), responseMode, ...(responseMode === 'DESTINATION' ? { responseConnectorName: 'Partner 2' } : {}) });
      return [
        [`the response mode ${responseMode}`, { channel: over, answers: [sent(1), sent(2)] }],
        [`the response mode ${responseMode}, and a partner that refuses`, { channel: over, answers: [refused(1), sent(2)] }],
      ] as const;
    })),
  };

  it.each(Object.entries(SAMPLES))('CHAN-TEST-03: %s', async (_name, sample) => {
    const input = sample.input ?? 'a patient';
    answers = sample.answers ?? [];
    const id = await channel(sample.channel());
    const given = channelTestCaseSchema.parse({ input, time: '2026-12-01T10:00:00Z', answers, calls: sample.calls ?? [] });
    const before = requests;
    const { result: saved } = unwrap(await tests.try(id, { version: 'SAVED', case: given }, actor, new AbortController().signal));
    expect(saved.missing).toEqual({ calls: [], answers: [], configuration: [] });
    // A sample that stops short is the same everywhere, and shows nothing.
    expect(saved.error).toEqual(sample.error === undefined ? null : expect.stringContaining(sample.error));
    expect(saved.calls).toHaveLength((sample.calls ?? []).length);
    expect(requests).toBe(before);

    unwrap(await deployment.deploy(id, actor));
    const { result: deployed } = unwrap(await tests.try(id, { version: 'DEPLOYED', case: given }, actor, new AbortController().signal));
    expect(outcomeOf(deployed)).toEqual(outcomeOf(saved));

    const { messageId, status, response, queued } = unwrap(await engineMod.getEngine().sendMessage(id, input));
    expect(saved.reply).toEqual({ status, response: response ?? null, queued: queued === true });
    const { destinations, metadata } = outcomeOf(saved);
    await expect.poll(() => storedOutcome(id, messageId, saved.destinations.map((d) => d.metaDataId))).toEqual({ destinations, metadata });

    const sentSoFar = requests;
    // What a call gave is not stored with a message.
    const reasons = (sample.calls ?? []).length > 0 ? ['CALL'] : [];
    expect(await replayed(id, messageId)).toMatchObject({
      verdict: reasons.length > 0 ? 'NOT_COMPARABLE' : 'SAME', reasons, differences: [], ...(reasons.length > 0 ? {} : { asStored: true }),
    });
    expect(requests).toBe(sentSoFar);
  });

  it('CHAN-TEST-07: shows what a change of a transformer changes for the messages that came in, and leaves nothing behind', async () => {
    const { default: app } = await import('../../src/app.js');
    api ??= await listen(app);
    const { token } = await userWithRole(mods.pool, 'developer', null);
    const { token: reader } = await userWithRole(mods.pool, 'viewer', null);
    const id = await channel({ ...twoPartners(), transformers: [step('msg = msg.toUpperCase();', { metaDataId: 2 })] });
    unwrap(await deployment.deploy(id, actor));
    answers = [sent(1), refused(2)];
    const ids: number[] = [];
    for (const text of ['one', 'TWO']) {
      const { messageId } = unwrap(await engineMod.getEngine().sendMessage(id, text));
      await replayed(id, messageId);
      ids.push(messageId);
    }
    const { revision, transformers } = unwrap(await mods.ChannelService.getById(id));
    const changed = transformers.map((t) => ({ ...t, metaDataId: null, steps: t.steps.map((s) => ({ ...s, script: 'msg = String(msg);' })) }));
    unwrap(await mods.ChannelService.update(id, updateChannelSchema.parse({ revision, transformers: changed }), actor));
    const before = { rows: await rows(), requests };

    const res = await apiCall<ChannelReplay>(api.base, token, 'POST', `/channels/${id}/replay`, { last: 10 });

    expect(res.status).toBe(200);
    expect(res.json.data).toMatchObject({
      deployedRevision: revision, settingsChanged: [],
      messages: [
        { messageId: ids[1], verdict: 'SAME', asStored: true },
        { messageId: ids[0], verdict: 'DIFFERS', asStored: true, differences: [{ metaDataId: 2, what: 'content' }] },
      ],
    });
    expect(JSON.stringify(res.json)).not.toContain('ONE');
    const one = await apiCall<ReplayedMessageDetail>(api.base, token, 'POST', `/channels/${id}/replay/${String(ids[0])}`);
    expect(one.json.data?.differences).toEqual([{ metaDataId: 2, what: 'content', expected: 'ONE', actual: 'one' }]);
    expect((await apiCall(api.base, reader, 'POST', `/channels/${id}/replay`, { last: 10 })).status).toBe(403);
    // How many is not known: the refusal and the reads of the maps are recorded after the answer.
    expect(Object.keys(await added(before.rows))).toEqual(['audit_log']);
    expect(requests).toBe(before.requests);
    const { rows: audits } = await mods.pool.query<{ attributes: unknown }>("SELECT attributes FROM audit_log WHERE action = 'MESSAGES_REPLAYED' AND channel_id = $1 ORDER BY id", [id]);
    expect(audits.map((a) => a.attributes)).toMatchObject([{ messageIds: [ids[1], ids[0]], same: 1, differs: 1 }, { messageIds: [ids[0]], differs: 1 }]);
  });

  /** The rows of each table there is, those of its partitions counted in it. */
  async function rows(): Promise<ReadonlyMap<string, number>> {
    await recorded();
    const { rows: tables } = await mods.pool.query<{ name: string }>(
      "SELECT relname AS name FROM pg_class WHERE relkind IN ('r', 'p') AND NOT relispartition AND relnamespace = 'public'::regnamespace",
    );
    const counts = new Map<string, number>();
    for (const { name } of tables) counts.set(name, Number((await mods.pool.query<{ n: string }>(`SELECT count(*) AS n FROM "${name}"`)).rows[0]!.n));
    return counts;
  }

  const added = async (before: ReadonlyMap<string, number>): Promise<Readonly<Record<string, number>>> =>
    Object.fromEntries([...await rows()].filter(([name, count]) => count !== before.get(name)).map(([name, count]) => [name, count - (before.get(name) ?? 0)]));

  it('CHAN-TEST-03: leaves no message, queue entry, record, file or request, where the deployed channel leaves each', async () => {
    const { default: app } = await import('../../src/app.js');
    api ??= await listen(app);
    const { token } = await userWithRole(mods.pool, 'developer', null);
    const target = await channel({ destinations: [http(1)] });
    const targetName = unwrap(await mods.ChannelService.getById(target)).name;
    const id = await channel({
      transformers: [step(`await getCollection('${COLLECTION}').store({ order: '7' }, msg); await routeMessage('${targetName}', msg);`)],
      destinations: [
        http(1), http(2, { queueMode: 'ALWAYS' }), databaseDestination('Table', 'NEVER', `INSERT INTO ${TABLE} (content) VALUES (\${content})`),
        { name: 'File', connectorType: 'FILE', properties: { directory: folder, outputPattern: 'out.txt' } },
      ],
    });
    unwrap(await deployment.deploy(target, actor));
    unwrap(await deployment.deploy(id, actor));
    answers = [sent(1), sent(2)];
    const now = new Date().toISOString();
    const body = {
      version: 'DEPLOYED',
      case: {
        input: 'a patient', time: now, answers: [...answers, sent(3), sent(4)],
        calls: [
          { at: 0, kind: 'collectionStore', target: COLLECTION, result: { id: randomUUID(), fields: { order: '7' }, payload: 'a patient', expireAt: null, createdAt: now } },
          { at: 0, kind: 'routeMessage', target: targetName, result: { success: true, messageId: 1 } },
        ],
      },
    };
    const before = { rows: await rows(), requests };

    const res = await apiCall<TriedTestCase>(api.base, token, 'POST', `/channels/${id}/test-cases/try`, body);

    expect(res.status).toBe(200);
    const { result } = res.json.data!;
    expect(result).toMatchObject({ outcome: 'PROCESSED', missing: { calls: [], answers: [], configuration: [] } });
    expect(result.destinations.map((d) => [d.status, d.content])).toEqual(Array.from({ length: 4 }, () => ['SENT', 'a patient']));
    expect(await added(before.rows)).toEqual({ audit_log: 1 });
    expect(requests).toBe(before.requests);
    expect(await fs.readdir(folder)).toEqual([]);

    unwrap(await engineMod.getEngine().sendMessage(id, 'a patient'));
    await vi.waitFor(async () => {
      expect(requests).toBe(before.requests + 3);
      expect(await fs.readdir(folder)).toEqual(['out.txt']);
      expect(await added(before.rows)).toMatchObject({ [TABLE]: 1, collection_records: 1 });
    }, WAIT);
  });
});
