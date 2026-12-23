// Test cases that are saved with a channel, over the API (#345, D-604).

import { afterAll, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { ALL_CHANNELS, createChannelSchema, createTestCaseSchema, type TestCaseDetail, type TestCaseSummary, type TestCasesRun } from '@galvanigraph/core-models';
import {
  adminActor, apiCall, closeServer, deleteTestChannel, describeIntegration, issueKey, listen, loadServerModules, unwrap, userWithRole,
  type ServerModules, type TestActor,
} from './_setup.js';

describeIntegration('The test cases of a channel (real Postgres)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let api: { readonly server: Server; readonly base: string };
  let developer: string;
  const created: string[] = [];

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    const { default: app } = await import('../../src/app.js');
    api = await listen(app);
    developer = (await userWithRole(mods.pool, 'developer', null)).token;
  });

  afterAll(async () => {
    await closeServer(api?.server);
    for (const id of created) await deleteTestChannel(mods, id);
    await mods?.pool.end();
  });

  async function channel(): Promise<string> {
    const { id } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-604-${randomUUID()}`, enabled: true, inboundDataType: 'RAW', outboundDataType: 'RAW', sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {}, responseMode: 'NONE',
      destinations: [{ name: 'Script', connectorType: 'JAVASCRIPT', properties: { script: "return 'got ' + msg;" } }],
    }), actor));
    created.push(id);
    return id;
  }

  const fields = (name: string, input = 'hello', over: Record<string, unknown> = {}): Record<string, unknown> => ({
    name, description: '', case: { input, time: '2026-12-24T08:30:00Z' }, expected: { destinations: [{ metaDataId: 1, content: input, response: `got ${input}` }] }, madeUp: true, ...over,
  });
  const call = <T>(method: string, path: string, body?: unknown, token = developer): ReturnType<typeof apiCall<T>> => apiCall<T>(api.base, token, method, `/channels/${path}`, body);
  const names = async (id: string): Promise<readonly string[]> => (await call<readonly TestCaseSummary[]>('GET', `${id}/test-cases`)).json.data!.map((c) => c.name);

  it('are saved whole, with characters that jsonb refuses, and who confirmed them is recorded', async () => {
    const id = await channel();
    const input = `a${String.fromCharCode(0)}b${String.fromCharCode(0xd800)}`;
    const saved = await call<TestCaseDetail>('POST', `${id}/test-cases`, fields('Admit', input));
    expect(saved.status).toBe(201);

    const read = (await call<TestCaseDetail>('GET', `${id}/test-cases/${saved.json.data!.id}`)).json.data!;
    expect(read).toEqual(saved.json.data);
    expect(read).toMatchObject({ name: 'Admit', revision: 1, case: { input, answers: [] } });

    const { rows } = await mods.pool.query<{ attributes: unknown }>("SELECT attributes FROM audit_log WHERE action = 'CHANNEL_TEST_CASE_SAVED' AND channel_id = $1", [id]);
    expect(rows).toEqual([{ attributes: { caseId: read.id, name: 'Admit', revision: 1, confirmedMadeUp: true } }]);
  });

  it('are not saved over a change that somebody else made, or under a name that is taken', async () => {
    const id = await channel();
    const first = (await call<TestCaseDetail>('POST', `${id}/test-cases`, fields('Admit'))).json.data!;
    await call('POST', `${id}/test-cases`, fields('Discharge'));

    const change = (over: Record<string, unknown>): ReturnType<typeof apiCall> => call('PUT', `${id}/test-cases/${first.id}`, { ...fields('Admit again'), revision: 1, ...over });
    expect((await change({ name: 'Discharge' })).status).toBe(409);
    expect((await change({})).json.data).toMatchObject({ name: 'Admit again', revision: 2 });
    expect((await change({})).json.error).toMatchObject({ code: 'CONFLICT' });
    expect((await call('POST', `${id}/test-cases`, fields('Discharge'))).json.error).toMatchObject({ code: 'ALREADY_EXISTS' });
    expect((await call('PUT', `${await channel()}/test-cases/${first.id}`, { ...fields('Moved'), revision: 2 })).status).toBe(404);
    expect(await names(id)).toEqual(['Admit again', 'Discharge']);

    expect((await call('DELETE', `${id}/test-cases/${first.id}`)).status).toBe(200);
    expect((await call('DELETE', `${id}/test-cases/${first.id}`)).status).toBe(404);
    expect(await names(id)).toEqual(['Discharge']);
  });

  it('are found only through their own channel', async () => {
    const saved = (await call<TestCaseDetail>('POST', `${await channel()}/test-cases`, fields('Admit'))).json.data!;
    const other = await channel();
    for (const method of ['GET', 'DELETE']) expect((await call(method, `${other}/test-cases/${saved.id}`)).status).toBe(404);
  });

  it('take 5 MB of a channel at most, however they are saved', async () => {
    const id = await channel();
    const large = 'x'.repeat(250 * 1024);
    const answers: number[] = [];
    // The message is in each twice: as it comes in, and as it is expected.
    for (let i = 0; i < 11; i += 1) answers.push((await call('POST', `${id}/test-cases`, { ...fields(String(i), large), expected: { destinations: [{ metaDataId: 1, content: large }] } })).status);
    expect(answers).toEqual([...Array.from({ length: 10 }, () => 201), 409]);

    const small = (await call<TestCaseDetail>('POST', `${id}/test-cases`, fields('Small'))).json.data!;
    expect((await call('PUT', `${id}/test-cases/${small.id}`, { ...fields('Small', large), revision: 1 })).status).toBe(409);
  });

  it('of a deleted channel are kept, and can only be deleted', async () => {
    const id = await channel();
    const saved = (await call<TestCaseDetail>('POST', `${id}/test-cases`, fields('Admit'))).json.data!;
    unwrap(await mods.ChannelService.delete(id, actor));
    const { ChannelTestCaseService } = await import('../../src/services/channel-test-case.service.js');
    const input = createTestCaseSchema.parse(fields('Admit'));
    expect(await ChannelTestCaseService.replace(id, saved.id, { ...input, revision: 1 }, actor)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await ChannelTestCaseService.delete(id, saved.id, actor)).toMatchObject({ ok: true });
  });

  it('CHAN-TEST-03 CHAN-TEST-04: run for a CI job that may only deploy, and say which one failed', async () => {
    const id = await channel();
    await call('POST', `${id}/test-cases`, fields('Good'));
    await call('POST', `${id}/test-cases`, fields('Wrong', 'hello', { expected: { destinations: [{ metaDataId: 1, content: 'bye' }] } }));
    const { token: job } = await issueKey(api.base, await userWithRole(mods.pool, 'admin', null), ['channels:deploy']);

    const run = await call<TestCasesRun>('POST', `${id}/test-cases/run`, {}, job);

    expect(run.json.data).toMatchObject({ passed: false, cases: [{ name: 'Good', verdict: 'PASSED', differences: [] }, { name: 'Wrong', verdict: 'FAILED', differences: [{ metaDataId: 1, what: 'content' }] }] });
    const good = (await call<readonly TestCaseSummary[]>('GET', `${id}/test-cases`)).json.data!.find(({ name }) => name === 'Good')!;
    const report = async (path: string, body: unknown): Promise<readonly [number, string | null, string]> => {
      const res = await fetch(`${api.base}/api/v1/channels/${path}/test-cases/run?format=junit`, { method: 'POST', headers: { Authorization: `Bearer ${job}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return [res.status, res.headers.get('content-type'), await res.text()];
    };
    const xml = 'application/xml; charset=utf-8';
    expect(await report(id, {})).toEqual([422, xml, expect.stringMatching(/tests="2" failures="1" errors="0"[^]*name="Wrong"[^]*message="Differs: destination 1 content"/)]);
    expect(await report(id, { ids: [good.id] })).toEqual([200, xml, expect.stringContaining('tests="1" failures="0" errors="0"')]);
    expect(await report(await channel(), {})).toEqual([422, xml, expect.stringContaining('The channel has no test cases')]);
    expect(await report(id, { version: 'DEPLOYED' })).toEqual([409, 'application/json; charset=utf-8', expect.stringContaining('"code":"CONFLICT"')]);
    expect((await call('POST', `${id}/test-cases/run?format=xml`, {}, job)).status).toBe(400);
    expect((await call('POST', `${id}/test-cases/run?fromat=junit`, {}, job)).status).toBe(400);
    expect((await call('POST', `${id}/test-cases/try`, { case: { input: 'a', time: '2026-12-24T08:30:00Z' } }, job)).status).toBe(403);
    const { token: viewer } = await userWithRole(mods.pool, 'viewer', null);
    expect((await call('POST', `${id}/test-cases/run`, {}, viewer)).status).toBe(403);
  });

  it('go with a clone, and with the export over a channel, where a file without a list keeps the stored ones', async () => {
    const id = await channel();
    await call('POST', `${id}/test-cases`, fields('Admit'));
    const clone = unwrap(await mods.ChannelService.clone(id, `itest-604-clone-${randomUUID()}`, actor)).id;
    created.push(clone);
    expect(await names(clone)).toEqual(['Admit']);

    const { ChannelExportService } = await import('../../src/services/channel-export.service.js');
    const { ChannelImportService } = await import('../../src/services/channel-import.service.js');
    const entry = unwrap(await ChannelExportService.exportChannel(id)).channels[0]!;
    const kept = (await call<readonly TestCaseSummary[]>('GET', `${clone}/test-cases`)).json.data![0]!;
    await call('POST', `${clone}/test-cases`, fields('Only here'));
    const over = async (testCases: typeof entry.testCases): Promise<readonly string[]> => {
      const { testCases: _own, ...rest } = entry;
      const file = { ...rest, enabled: false, id: clone, name: `itest-604-over-${randomUUID()}`, ...(testCases === undefined ? {} : { testCases }) };
      const { errors, notices } = unwrap(await ChannelImportService.importChannels([file], 'OVERWRITE', actor));
      expect(errors).toEqual([]);
      return notices;
    };

    const { testCases: _own, ...without } = entry;
    const dry = unwrap(await ChannelImportService.importChannels([{ ...without, enabled: false, id: clone, testCases: [] }], 'OVERWRITE', actor, { dryRun: ALL_CHANNELS }));
    expect(dry.preview?.changes[0]?.files.filter((f) => /(^|\/)cases\//.test(f.path)).map((f) => f.after)).toEqual([null, null]);
    expect(await names(clone)).toEqual(['Admit', 'Only here']);

    await over(undefined);
    expect(await names(clone)).toEqual(['Admit', 'Only here']);
    expect(await over([...entry.testCases!, { name: 'Old', description: '', case: {}, expected: {} }])).toEqual([expect.stringContaining('its test case "Old" was left out')]);
    expect((await call<readonly TestCaseSummary[]>('GET', `${clone}/test-cases`)).json.data).toMatchObject([{ id: kept.id, name: 'Admit', revision: 2 }]);
    await over([]);
    expect(await names(clone)).toEqual([]);
  });

  it('go by the number that their destination gets here', async () => {
    const id = await channel();
    await call('POST', `${id}/test-cases`, fields('Admit'));
    const { ChannelExportService } = await import('../../src/services/channel-export.service.js');
    const { ChannelImportService } = await import('../../src/services/channel-import.service.js');
    const entry = unwrap(await ChannelExportService.exportChannel(id)).channels[0]!;

    // Another destination than the stored one, which keeps its number for good.
    const destinations = entry.destinations.map((d) => ({ ...d, id: randomUUID(), name: 'Another script' }));
    expect(unwrap(await ChannelImportService.importChannels([{ ...entry, destinations }], 'OVERWRITE', actor))).toMatchObject({ errors: [], notices: [] });

    const number = unwrap(await mods.ChannelService.getById(id)).destinations[0]!.metaDataId;
    expect(number).not.toBe(1);
    const { id: caseId } = (await call<readonly TestCaseSummary[]>('GET', `${id}/test-cases`)).json.data![0]!;
    expect((await call<TestCaseDetail>('GET', `${id}/test-cases/${caseId}`)).json.data?.expected.destinations?.map((d) => d.metaDataId)).toEqual([number]);
  });
});
