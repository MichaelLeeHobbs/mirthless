// Reprocess jobs (#339, D-680).

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  createChannelSchema, reprocessPreviewInputSchema, type ReprocessJobView, type ReprocessPreview, type ReprocessPreviewInput,
} from '@galvanigraph/core-models';
import {
  adminActor, closeServer, deleteTestChannel, describeIntegration, heldTransactions, listen, loadServerModules, unwrap, userWithRole, waitForBlocked,
  type ServerModules, type TestActor, type TestUser,
} from './_setup.js';
import { refuseEnds, takeEnds } from './support/refused-ends.js';
import { startAndDie, WAITS_FOR_THE_LOCK, withDeaths } from './support/killed-server.js';

const FASTEST = 6_000;
const LAB = 1;
const BILLING = 2;
/** For that many messages, which took 100 s on a busy host and over 240 s on one whose cores were all taken. */
const TWO_THOUSAND_MS = 600_000;

describeIntegration('MSG-REP-05: a reprocess job (real Postgres)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let starter: TestUser;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let reprocess: typeof import('../../src/services/message-reprocess.service.js').MessageReprocessService;
  let jobs: typeof import('../../src/services/reprocess-job.service.js').ReprocessJobService;
  let engineMod: typeof import('../../src/engine.js');
  let shutdown: typeof import('../../src/lib/shutdown.js');
  let partner: Awaited<ReturnType<typeof listen>>;
  /** What the lab got, in order. */
  let got: string[] = [];
  let labIsDown = false;
  let labAnswers = Promise.resolve();
  const created: string[] = [];
  const { hold, end, endAll } = heldTransactions(() => mods.pool);

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    starter = await userWithRole(mods.pool, 'admin', null);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    ({ MessageReprocessService: reprocess } = await import('../../src/services/message-reprocess.service.js'));
    ({ ReprocessJobService: jobs } = await import('../../src/services/reprocess-job.service.js'));
    engineMod = await import('../../src/engine.js');
    shutdown = await import('../../src/lib/shutdown.js');
    partner = await listen((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      req.on('end', () => {
        got.push(body);
        void labAnswers.then(() => { res.statusCode = labIsDown ? 500 : 200; res.end('filed'); });
      });
    });
  });

  beforeEach(() => { got = []; labIsDown = false; labAnswers = Promise.resolve(); });

  const stopServer = (): Promise<void> => shutdown.undeployAll(engineMod.getEngine(), { error: () => {} });

  afterEach(async () => {
    await endAll();
    await stopServer();
    await takeEnds(mods.pool);
    for (const id of created.splice(0)) await deleteTestChannel(mods, id);
  });

  afterAll(async () => {
    await closeServer(partner?.server);
    if (engineMod) await engineMod.getEngine().dispose();
    if (starter) await mods.pool.query('DELETE FROM users WHERE id = $1', [starter.id]);
    await mods?.pool.end();
  });

  const lab = (queueMode: string): Record<string, unknown> => ({
    name: 'Lab', connectorType: 'HTTP', queueMode, retryCount: 0, retryIntervalMs: 100, properties: { url: partner.base, method: 'POST', contentType: 'text/plain' },
  });

  async function channel({ queueMode = 'NEVER', script = '', overrides = {} }: { readonly queueMode?: string; readonly script?: string; readonly overrides?: Record<string, unknown> } = {}): Promise<string> {
    const { id } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-339-${randomUUID()}`, enabled: true, properties: { initialState: 'STARTED' }, responseMode: 'AUTO_AFTER_DESTINATIONS',
      inboundDataType: 'RAW', outboundDataType: 'RAW', sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {},
      transformers: script === '' ? [] : [{ inboundDataType: 'RAW', outboundDataType: 'RAW', steps: [{ type: 'JAVASCRIPT', script }] }],
      destinations: [lab(queueMode), { name: 'Billing', connectorType: 'JAVASCRIPT', queueMode: 'NEVER', properties: { script: "return 'ok';" } }],
      ...overrides,
    }), actor));
    created.push(id);
    unwrap(await deployment.deploy(id, actor));
    return id;
  }

  const send = async (id: string, content: string): Promise<number> => unwrap(await engineMod.getEngine().sendMessage(id, content)).messageId;

  /** Messages that the lab refused. */
  async function outage(id: string, contents: readonly string[]): Promise<number[]> {
    labIsDown = true;
    const ids: number[] = [];
    for (const content of contents) ids.push(await send(id, content));
    await expect.poll(() => statusesOf(id, LAB)).toEqual(contents.map(() => 'ERROR'));
    labIsDown = false;
    got = [];
    return ids;
  }

  async function statusesOf(id: string, metaDataId: number): Promise<string[]> {
    const { rows } = await mods.pool.query<{ status: string }>('SELECT status FROM connector_messages WHERE channel_id = $1 AND meta_data_id = $2 ORDER BY message_id', [id, metaDataId]);
    return rows.map((r) => r.status);
  }

  const by = (): { readonly userId: string; readonly ipAddress: null } => ({ userId: starter.id, ipAddress: null });
  const ERRORS = { filter: { status: 'ERROR' } };
  const asked = (input: object): ReprocessPreviewInput => reprocessPreviewInputSchema.parse(input);
  const look = async (id: string, input: object = ERRORS): Promise<ReprocessPreview> => unwrap(await jobs.preview(id, asked(input)));

  async function start(id: string, input: object = ERRORS, ratePerMinute = FASTEST): Promise<string> {
    const { confirmed } = await look(id, input);
    return unwrap(await jobs.start(id, { ...asked(input), ratePerMinute, confirmed }, by())).id;
  }

  const latest = async (id: string): Promise<ReprocessJobView> => unwrap(await jobs.latest(id))!;
  const ends = (id: string, how: Partial<ReprocessJobView> = { state: 'DONE' }): Promise<void> => expect.poll(() => latest(id)).toMatchObject(how);
  const itemsOf = async (id: string, jobId: string): Promise<unknown> => unwrap(await jobs.items(id, jobId, { page: 1 })).items;

  it('reprocesses what matches, in order, and shows what it did', async () => {
    const id = await channel();
    const [first, second, third] = await outage(id, ['a', 'b', 'c']);
    await send(id, 'fine');
    got = [];

    expect(await look(id)).toMatchObject({
      items: 3, messages: 3, leftOut: {},
      destinations: [{ metaDataId: LAB, name: 'Lab', delivered: 0 }, { metaDataId: BILLING, name: 'Billing', delivered: 3 }],
    });
    const jobId = await start(id);
    await ends(id);

    expect(got).toEqual(['a', 'b', 'c']);
    expect(await latest(id)).toMatchObject({ total: 3, done: 3, failed: 0, ended: { error: 0, underWay: 0 }, waitsFor: null });
    const made = (messageId: number | undefined): unknown => ({ messageId, metaDataId: null, state: 'DONE', newMessageId: expect.any(Number) as number, reason: null });
    expect(await itemsOf(id, jobId)).toEqual([made(first), made(second), made(third)]);
  });

  it('MSG-REP-08: leaves out what was reprocessed before, unless that is asked for, and then takes one of the copies', async () => {
    const id = await channel();
    await outage(id, ['a', 'b']);
    await start(id);
    await ends(id);

    expect(await look(id)).toMatchObject({ items: 0, leftOut: { REPROCESSED: 2 } });
    expect(await look(id, { ...ERRORS, again: true })).toMatchObject({ items: 2, destinations: [{ delivered: 2 }, { delivered: 2 }] });

    labIsDown = true;
    await start(id, { ...ERRORS, again: true });
    await ends(id, { state: 'DONE', ended: { error: 2, underWay: 0 } });
    // Each of the two is there as the first message and as the copy that failed.
    expect(await look(id)).toMatchObject({ items: 2, leftOut: { REPROCESSED: 2 } });
    expect(await look(id, { ...ERRORS, again: true })).toMatchObject({ items: 2, leftOut: { OLDER_COPY: 2 } });
  });

  it('MSG-REP-08: takes an older copy when what the newest one holds is gone', async () => {
    const id = await channel();
    const [first] = await outage(id, ['a']);
    labIsDown = true;
    const copy = unwrap(await reprocess.reprocessMessage(id, first!)).newMessageId;
    labIsDown = false;
    got = [];
    await mods.pool.query('DELETE FROM message_content WHERE channel_id = $1 AND message_id = $2', [id, copy]);

    expect(await look(id, { ...ERRORS, again: true })).toMatchObject({ items: 1, leftOut: { NOT_STORED: 1 } });
    await start(id, { ...ERRORS, again: true });
    await ends(id);
    expect(got).toEqual(['a']);
  });

  it('for a chosen destination does not take a message for in work because one of another channel is', async () => {
    const [id, other] = [await channel({ queueMode: 'ON_FAILURE' }), await channel()];
    const sent = await send(id, 'a');
    const busy = await send(other, 'b');
    await mods.pool.query('UPDATE messages SET processed = false WHERE channel_id = $1 AND id = $2', [id, sent]);
    await mods.pool.query("UPDATE connector_messages SET status = 'RECEIVED' WHERE channel_id = $1 AND message_id = $2 AND meta_data_id = 0", [other, busy]);

    expect(await look(id, { messageIds: [sent], destinations: [LAB] })).toMatchObject({ items: 0, leftOut: { DELIVERED: 1 } });
  });

  it('leaves out one whose copy somebody deleted', async () => {
    const id = await channel();
    const [first] = await outage(id, ['a']);
    await start(id);
    await ends(id);
    await mods.pool.query('DELETE FROM messages WHERE channel_id = $1 AND id > $2', [id, first]);

    expect(await look(id)).toMatchObject({ items: 0, leftOut: { REPROCESSED: 1 } });
  });

  it('MSG-REP-08: leaves out what waits in a queue, and says when nothing sends from that queue', async () => {
    const id = await channel({ queueMode: 'ALWAYS', overrides: { destinations: [{ ...lab('ALWAYS'), retryCount: 1_000, retryIntervalMs: 60_000 }] } });
    labIsDown = true;
    const waits = await send(id, 'a');
    await expect.poll(() => got.length).toBe(1);
    await expect.poll(() => statusesOf(id, LAB)).toEqual(['QUEUED']);
    const all = { messageIds: [waits] };

    expect(await look(id, all)).toMatchObject({ items: 0, leftOut: { IN_WORK: 1 } });
    expect(await look(id, { ...all, destinations: [LAB] })).toMatchObject({ items: 0, leftOut: { IN_WORK: 1 } });
    expect(await reprocess.resendDestination(id, waits, LAB)).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringContaining('waits on the queue') as string } });

    await mods.pool.query('UPDATE channel_connectors SET enabled = false WHERE channel_id = $1', [id]);
    unwrap(await deployment.redeploy(id, actor));
    expect(await look(id, all)).toMatchObject({ items: 0, leftOut: { QUEUE_HELD: 1 } });
  });

  it('MSG-REP-03: sends again to the chosen destination alone, once', async () => {
    const id = await channel({ queueMode: 'ON_FAILURE' });
    await mods.pool.query('UPDATE channel_connectors SET retry_count = 1 WHERE channel_id = $1', [id]);
    unwrap(await deployment.redeploy(id, actor));
    await outage(id, ['a', 'b']);
    const toLab = { filter: {}, destinations: [LAB] };
    const { rows: before } = await mods.pool.query('SELECT * FROM connector_messages WHERE channel_id = $1 AND meta_data_id <> $2 ORDER BY 1, 2, 3', [id, LAB]);

    await start(id, toLab);
    await ends(id, { state: 'DONE', ended: { error: 0, underWay: 0 } });

    expect([...got].sort()).toEqual(['a', 'b']);
    expect(await statusesOf(id, LAB)).toEqual(['SENT', 'SENT']);
    expect((await mods.pool.query('SELECT * FROM connector_messages WHERE channel_id = $1 AND meta_data_id <> $2 ORDER BY 1, 2, 3', [id, LAB])).rows).toEqual(before);
    expect(await look(id, toLab)).toMatchObject({ items: 0, leftOut: { DELIVERED: 2 } });
    expect(await look(id, { ...toLab, again: true })).toMatchObject({ items: 2 });
  });

  it.each([false, true])('sends an empty message again to the chosen destination (encrypted: %s)', async (encryptData) => {
    const id = await channel({ queueMode: 'ON_FAILURE', overrides: { properties: { initialState: 'STARTED', encryptData } } });
    const empty = await send(id, '');
    await expect.poll(() => statusesOf(id, LAB)).toEqual(['SENT']);
    got = [];

    await start(id, { messageIds: [empty], destinations: [LAB], again: true });
    await ends(id, { state: 'DONE', done: 1, failed: 0 });
    await expect.poll(() => got).toEqual(['']);
  });

  it('is refused for a destination without a queue, which could not send to it alone', async () => {
    const id = await channel();
    await outage(id, ['a']);

    expect(await jobs.preview(id, asked({ ...ERRORS, destinations: [LAB] }))).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringContaining('does not queue') as string } });
  });

  it('MSG-REP-10: is refused when the messages or the deployment are not those that were shown', async () => {
    const id = await channel();
    const [first] = await outage(id, ['a', 'b']);
    const { confirmed } = await look(id);
    const confirm = (what: typeof confirmed): ReturnType<typeof jobs.start> => jobs.start(id, { ...asked(ERRORS), ratePerMinute: FASTEST, confirmed: what }, by());

    unwrap(await reprocess.reprocessMessage(id, first!));
    expect(await confirm(confirmed)).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringContaining('not the same any more') as string } });

    const now = (await look(id)).confirmed;
    unwrap(await deployment.redeploy(id, actor));
    expect(await confirm(now)).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringContaining('deployed anew') as string } });
    expect(await mods.pool.query('SELECT 1 FROM reprocess_jobs WHERE channel_id = $1', [id])).toMatchObject({ rowCount: 0 });
  });

  it('MSG-REP-09: runs alone on its channel, and a message it has still to do is not reprocessed by hand, nor a copy of it', async () => {
    const id = await channel();
    const [first, second] = await outage(id, ['a', 'b']);
    labIsDown = true;
    const copy = unwrap(await reprocess.reprocessMessage(id, second!)).newMessageId;
    labIsDown = false;
    const jobId = await start(id, { messageIds: [first, copy] }, 1);
    await expect.poll(() => latest(id)).toMatchObject({ done: 1 });

    expect(await jobs.start(id, { ...asked(ERRORS), ratePerMinute: 1, confirmed: (await look(id)).confirmed }, by())).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringContaining('runs on this channel already') as string } });
    for (const messageId of [copy, second!]) {
      expect(await reprocess.reprocessMessage(id, messageId)).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringContaining('still has this message') as string } });
    }

    unwrap(await jobs.cancel(id, jobId, by()));
    expect((await reprocess.reprocessMessage(id, copy)).ok).toBe(true);
  });

  it('stops before the next message when it is cancelled, and says which were done', async () => {
    const id = await channel();
    const [first, second] = await outage(id, ['a', 'b']);
    let labGoesOn = (): void => undefined;
    labAnswers = new Promise((resolve) => { labGoesOn = resolve; });
    const jobId = await start(id);
    await expect.poll(() => got).toEqual(['a']);

    unwrap(await jobs.cancel(id, jobId, by()));
    labGoesOn();

    await ends(id, { state: 'CANCELLED', done: 1, ended: { error: 0, underWay: 0 } });
    unwrap(await deployment.stop(id));
    expect(got).toEqual(['a']);
    expect(await itemsOf(id, jobId)).toMatchObject([{ messageId: first, state: 'DONE' }, { messageId: second, state: 'WAITING', newMessageId: null }]);
    expect(await jobs.cancel(id, jobId, by())).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
  });

  it('lets its message end before a stop closes the destinations, and goes on after the next start', async () => {
    const id = await channel();
    await outage(id, ['a', 'b']);
    let labGoesOn = (): void => undefined;
    labAnswers = new Promise((resolve) => { labGoesOn = resolve; });
    await start(id);
    await expect.poll(() => got).toEqual(['a']);

    const stopped = deployment.stop(id);
    await expect.poll(() => latest(id)).toMatchObject({ state: 'RUNNING', waitsFor: 'stopping' });
    labGoesOn();
    unwrap(await stopped);
    expect(await latest(id)).toMatchObject({ state: 'RUNNING', done: 1, waitsFor: 'STOPPED', ended: { error: 0, underWay: 0 } });

    unwrap(await deployment.start(id));
    await ends(id);
    expect(got).toEqual(['a', 'b']);
  });

  it('leaves a message for later that a pause came before, and does not count it as failed', async () => {
    const id = await channel();
    await outage(id, ['a', 'b']);
    let labGoesOn = (): void => undefined;
    labAnswers = new Promise((resolve) => { labGoesOn = resolve; });
    await start(id);
    await expect.poll(() => got).toEqual(['a']);
    unwrap(await deployment.pause(id));
    labGoesOn();
    await expect.poll(() => latest(id)).toMatchObject({ done: 1, ended: { underWay: 0 } });

    const holder = await hold('LOCK TABLE message_content IN ACCESS EXCLUSIVE MODE');
    unwrap(await deployment.resume(id));
    // The job has seen that the channel runs, and reads the message.
    await waitForBlocked(mods.pool, 'select "content_type"');
    unwrap(await deployment.pause(id));
    await end(holder, 'COMMIT');

    await expect.poll(() => latest(id)).toMatchObject({ state: 'RUNNING', waitsFor: 'PAUSED' });
    unwrap(await deployment.resume(id));
    await ends(id, { state: 'DONE', done: 2, failed: 0 });
    expect(got).toEqual(['a', 'b']);
  });

  it('sends a message once although its end could not be stored, also after a stop and a start', async () => {
    const id = await channel();
    await outage(id, ['a', 'b']);
    await refuseEnds(mods.pool, id);
    await start(id, ERRORS, 60);
    await expect.poll(() => latest(id)).toMatchObject({ done: 1, ended: { underWay: 1 } });

    unwrap(await deployment.stop(id));
    unwrap(await deployment.start(id));

    await ends(id, { state: 'DONE', done: 2 });
    expect(got).toEqual(['a', 'b']);
  });

  it('leaves to crash recovery what a server left, though recovery could not store its end either', async () => {
    const id = await channel();
    await outage(id, ['a', 'b']);
    await refuseEnds(mods.pool, id);
    await start(id, ERRORS, 1);
    await expect.poll(() => latest(id)).toMatchObject({ done: 1, ended: { underWay: 1 } });
    await stopServer();

    unwrap(await deployment.autoDeployChannels());

    await ends(id, { state: 'DONE', done: 2 });
    // The second time by crash recovery, as for any message.
    expect(got).toEqual(['a', 'a', 'b']);
  });

  it('MSG-REP-12: records why a message was not reprocessed, and goes on', async () => {
    const id = await channel();
    const [first, second] = await outage(id, ['a', 'b', 'c']);
    const jobId = await start(id, ERRORS, 60);
    await expect.poll(() => latest(id)).toMatchObject({ done: 1 });
    await mods.pool.query('DELETE FROM message_content WHERE channel_id = $1 AND message_id = $2', [id, second]);

    await ends(id, { state: 'DONE', done: 2, failed: 1 });

    expect(got).toEqual(['a', 'c']);
    expect(await itemsOf(id, jobId)).toMatchObject([{ messageId: first, state: 'DONE' }, { messageId: second, state: 'FAILED', reason: expect.stringContaining('Raw content not found') as string }, { state: 'DONE' }]);
  });

  it('MSG-REP-11: ends when the one who started it may not reprocess any more', async () => {
    const id = await channel();
    await outage(id, ['a', 'b']);
    const leaving = await userWithRole(mods.pool, 'deployer', null);
    const { confirmed } = await look(id);
    unwrap(await jobs.start(id, { ...asked(ERRORS), ratePerMinute: 60, confirmed }, { userId: leaving.id, ipAddress: null }));
    await expect.poll(() => latest(id)).toMatchObject({ done: 1 });

    await mods.pool.query('DELETE FROM users WHERE id = $1', [leaving.id]);

    await ends(id, { state: 'ENDED', endReason: 'NOT_ALLOWED', done: 1, startedBy: null });
    expect(got).toEqual(['a']);
  });

  it('MSG-REP-11: ends when its channel runs with another configuration value, after a restart too', async () => {
    const id = await channel();
    await outage(id, ['a', 'b']);
    await start(id, ERRORS, 1);
    await expect.poll(() => latest(id)).toMatchObject({ done: 1 });
    await stopServer();
    const name = `itest-339-${randomUUID()}`;
    await mods.pool.query("INSERT INTO configuration (category, name, value) VALUES ('itest', $1, 'another host')", [name]);

    try {
      unwrap(await deployment.autoDeployChannels());
      await ends(id, { state: 'ENDED', endReason: 'DEPLOYED_ANEW', done: 1 });
    } finally {
      await mods.pool.query('DELETE FROM configuration WHERE name = $1', [name]);
    }
  });

  it('MSG-REP-11: ends after a day in which its channel was not started, and is deleted a month after its end', async () => {
    const id = await channel();
    await outage(id, ['a', 'b']);
    await start(id, ERRORS, 1);
    await expect.poll(() => latest(id)).toMatchObject({ done: 1 });
    unwrap(await deployment.stop(id));
    const later = (column: string, days: number): Promise<unknown> => mods.pool.query(`UPDATE reprocess_jobs SET ${column} = now() - make_interval(days => $2) WHERE channel_id = $1`, [id, days]);

    unwrap(await jobs.cleanUp());
    expect(await latest(id)).toMatchObject({ state: 'RUNNING' });
    await later('progressed_at', 2);
    unwrap(await jobs.cleanUp());
    expect(await latest(id)).toMatchObject({ state: 'ENDED', endReason: 'NO_PROGRESS', done: 1 });

    await later('ended_at', 31);
    unwrap(await jobs.cleanUp());
    expect(unwrap(await jobs.latest(id))).toBeNull();
  });

  it('is through with each message before the next on a channel that answers on receipt', async () => {
    const id = await channel({ overrides: { responseMode: 'AUTO_BEFORE' } });
    await outage(id, ['a', 'b', 'c']);
    let labGoesOn = (): void => undefined;
    labAnswers = new Promise((resolve) => { labGoesOn = resolve; });
    const jobId = await start(id);
    await expect.poll(() => got).toEqual(['a']);

    unwrap(await jobs.cancel(id, jobId, by()));
    labGoesOn();

    await ends(id, { state: 'CANCELLED', done: 1, ended: { error: 0, underWay: 0 } });
    expect(got).toEqual(['a']);
  });

  it('goes past a message of a channel that answers on receipt whose end could not be stored', async () => {
    const id = await channel({ overrides: { responseMode: 'AUTO_BEFORE' } });
    await outage(id, ['a', 'b']);
    await refuseEnds(mods.pool, id);

    await start(id);

    await ends(id, { state: 'DONE', done: 2 });
    await expect.poll(() => got).toEqual(['a', 'b']);
  });

  it('MSG-REP-13: is recorded with its filter in the audit log, and without the text in the events', async () => {
    const id = await channel();
    const [first] = await outage(id, ['DOE^JANE']);
    const jobId = await start(id, { filter: { contentSearch: 'DOE^JANE' } });
    await ends(id);

    const { rows: audit } = await mods.pool.query('SELECT user_id, attributes FROM audit_log WHERE channel_id = $1 AND action = $2', [id, 'MESSAGES_REPROCESS_STARTED']);
    expect(audit).toEqual([{ user_id: starter.id, attributes: expect.objectContaining({ jobId, items: 1, filter: { contentSearch: 'DOE^JANE' } }) as object }]);
    const { rows: events } = await mods.pool.query<{ name: string; attributes: object }>("SELECT name, user_id, attributes FROM events WHERE channel_id = $1 AND name LIKE '%REPROCESS%' ORDER BY id", [id]);
    expect(events).toEqual([
      { name: 'REPROCESS_JOB_STARTED', user_id: starter.id, attributes: expect.objectContaining({ jobId, items: 1, filter: { contentSearch: true } }) as object },
      { name: 'MESSAGE_REPROCESSED', user_id: starter.id, attributes: { originalMessageId: first, newMessageId: expect.any(Number) as number, jobId } },
      { name: 'REPROCESS_JOB_ENDED', user_id: starter.id, attributes: { jobId, state: 'DONE', reason: null, done: 1, failed: 0, left: 0 } },
    ]);
  });

  it('MSG-REP-06: of 2,000 messages reprocesses each once and in order, though the server dies in the middle', { timeout: withDeaths(1) + TWO_THOUSAND_MS }, async () => {
    const MESSAGES = 2_000;
    const DIES_AT = 400;
    const id = await channel({ script: `if (msg === 'order ${String(DIES_AT)}') { ${WAITS_FOR_THE_LOCK} }`, overrides: { destinations: [{ name: 'Billing', connectorType: 'JAVASCRIPT', properties: { script: 'return msg;' } }] } });
    await mods.pool.query(`
      WITH made AS (
        INSERT INTO messages (channel_id, server_id, processed) SELECT $1, 'itest', true FROM generate_series(1, $2::int) RETURNING id
      ), numbered AS (SELECT id, row_number() OVER (ORDER BY id) AS n FROM made),
      failed AS (INSERT INTO connector_messages (channel_id, message_id, meta_data_id, connector_name, status) SELECT $1, id, 0, 'Source', 'ERROR' FROM made)
      INSERT INTO message_content (channel_id, message_id, meta_data_id, content_type, content, data_type) SELECT $1, id, 0, 1, 'order ' || n, 'RAW' FROM numbered`, [id, MESSAGES]);
    await start(id);
    await stopServer();

    await startAndDie(mods.pool);
    expect(await latest(id)).toMatchObject({ state: 'RUNNING', done: DIES_AT });
    unwrap(await deployment.autoDeployChannels());

    await expect.poll(() => latest(id), { timeout: TWO_THOUSAND_MS }).toMatchObject({ state: 'DONE', done: MESSAGES, failed: 0, ended: { error: 0, underWay: 0 } });
    const { rows } = await mods.pool.query<{ content: string; processed: boolean }>(`
      SELECT c.content, m.processed FROM messages m JOIN message_content c ON c.channel_id = m.channel_id AND c.message_id = m.id AND c.meta_data_id = 0 AND c.content_type = 1
      WHERE m.channel_id = $1 AND m.original_message_id IS NOT NULL ORDER BY m.id`, [id]);
    expect(rows.map((r) => r.content)).toEqual(Array.from({ length: MESSAGES }, (_, i) => `order ${String(i + 1)}`));
    expect(rows.every((r) => r.processed)).toBe(true);
  });
});
