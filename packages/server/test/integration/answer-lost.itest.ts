// A change can be made although the server never hears so: the connection to Postgres breaks after its
// commit. A send then answered 409, which says that nothing was sent (#683), a reprocess answered with the
// failed statement (#685), and a resend and a delete left no event (#691).

import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { connect, createServer, type AddressInfo, type Server as TcpServer, type Socket } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createChannelSchema } from '@galvanigraph/core-models';
import { databaseDestination } from './_database-destination.js';
import { refuseEnds, takeEnds } from './support/refused-ends.js';
import { adminActor, apiCall, closeServer, deleteTestChannel, describeIntegration, listen, loadServerModules, lookedTwice, unwrap, userWithRole, WAIT, type ApiAnswer, type ServerModules, type TestActor, type TestUser } from './_setup.js';

const FIRST_INSERT = 'WITH new_msg AS';
const RESEND = 'update "connector_messages" set "status"';
const DELETE = 'DELETE FROM messages';
const EVENT = 'insert into "events"';
/** What Postgres sends when no transaction is open: what it was sent is committed, or rolled back. */
const READY_AND_IDLE = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);

/** What Postgres answers a statement with when it ends the connection, before it closes it. */
const ENDED = ((): Buffer => {
  const fields = Buffer.from(`SFATAL\0C57P01\0Mterminating connection due to administrator command\0\0`);
  const length = Buffer.alloc(4);
  length.writeInt32BE(fields.length + length.length);
  return Buffer.concat([Buffer.from('E'), length, fields]);
})();

type Break = 'before it arrives' | 'after its commit' | 'as Postgres ends it' | 'by silence';

/** Between the server and Postgres. `breakNext` breaks the connection of the next such statement, once. */
class BreakingProxy {
  private readonly sockets = new Set<Socket>();
  private next: { readonly when: Break; readonly statement: string } | null = null;
  private readonly server: TcpServer;

  constructor(private readonly target: { readonly host: string; readonly port: number }) {
    this.server = createServer((client) => { this.join(client); });
  }

  /** Whether the break asked for last has happened. */
  get broken(): boolean { return this.next === null; }

  /** So that a test which did not reach its break leaves none for the next. */
  breakNone(): void { this.next = null; }

  breakNext(when: Break, statement = FIRST_INSERT): void { this.next = { when, statement }; }

  async start(): Promise<number> {
    await new Promise<void>((resolve) => { this.server.listen(0, '127.0.0.1', resolve); });
    return (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => { this.server.close(() => { resolve(); }); });
  }

  private join(client: Socket): void {
    const database = connect(this.target);
    let end: Buffer | null = null;
    let silent = false;
    const drop = (): void => { client.destroy(); database.destroy(); };
    for (const socket of [client, database]) {
      this.sockets.add(socket);
      socket.on('error', drop);
      socket.on('close', () => { this.sockets.delete(socket); drop(); });
    }
    client.on('data', (sent) => {
      if (silent) return;
      if (this.next !== null && sent.includes(this.next.statement)) {
        const { when } = this.next;
        this.next = null;
        if (when === 'before it arrives') { drop(); return; }
        if (when === 'by silence') { silent = true; return; }
        // Later than the answer, so that one who takes the connection again at once is sure to lose it.
        if (when === 'as Postgres ends it') { client.write(ENDED); setTimeout(drop, 100); return; }
        end = Buffer.alloc(0);
      }
      database.write(sent);
    });
    database.on('data', (received) => {
      if (end !== null) {
        end = Buffer.concat([end, received]).subarray(-READY_AND_IDLE.length);
        if (end.equals(READY_AND_IDLE)) { drop(); return; }
      }
      client.write(received);
    });
  }
}

describeIntegration('A change that gets no answer from the database (#683, #685, #691)', () => {
  const TABLE = 'itest_answer_lost';
  let proxy: BreakingProxy;
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let engineMod: typeof import('../../src/engine.js');
  let service: typeof import('../../src/services/message-reprocess.service.js').MessageReprocessService;
  let server: Server | undefined;
  let base: string;
  let sender: TestUser;
  let channelId: string;

  beforeAll(async () => {
    const saved = process.env['DATABASE_URL'];
    const url = new URL(saved ?? '');
    proxy = new BreakingProxy({ host: url.hostname, port: Number(url.port || 5432) });
    url.port = String(await proxy.start());
    url.hostname = '127.0.0.1';
    // lib/db.ts reads it at its first import, and each test file has modules of its own.
    process.env['DATABASE_URL'] = url.href;
    mods = await loadServerModules();
    process.env['DATABASE_URL'] = saved;
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    engineMod = await import('../../src/engine.js');
    ({ MessageReprocessService: service } = await import('../../src/services/message-reprocess.service.js'));
    actor = await adminActor(mods.pool);
    sender = await userWithRole(mods.pool, 'admin', null);
    ({ server, base } = await listen((await import('../../src/app.js')).default));
  });

  beforeEach(async () => {
    await mods.pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
    await mods.pool.query(`CREATE TABLE ${TABLE} (content text)`);
    channelId = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-683-${randomUUID()}`, enabled: true, properties: { initialState: 'STARTED' }, inboundDataType: 'RAW', outboundDataType: 'RAW',
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];', pollingIntervalMs: 600_000 },
      responseMode: 'AUTO_AFTER_DESTINATIONS', destinations: [databaseDestination('Partner', 'ON_FAILURE', `INSERT INTO ${TABLE} VALUES (\${content})`)],
    }), actor)).id;
    expect(unwrap(await deployment.deploy(channelId, actor)).state).toBe('STARTED');
  });

  afterEach(async () => {
    proxy.breakNone();
    await takeEnds(mods.pool);
    const runtime = engineMod.getEngine().getRuntime(channelId)?.runtime;
    if (runtime?.getState() === 'STARTED') unwrap(await deployment.stop(channelId));
    if (runtime) unwrap(await deployment.undeploy(channelId));
    await deleteTestChannel(mods, channelId);
    await mods.pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
  });

  afterAll(async () => {
    await closeServer(server);
    if (engineMod) await engineMod.getEngine().dispose();
    if (sender) await mods.pool.query('DELETE FROM users WHERE id = $1', [sender.id]);
    await mods?.pool.end();
    await proxy?.stop();
  });

  const send = (): Promise<ApiAnswer<{ readonly messageId: number }>> => apiCall(base, sender.token, 'POST', `/channels/${channelId}/send-message`, { content: 'MSH|683' });

  async function stored(): Promise<number> {
    const { rows } = await mods.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM messages WHERE channel_id = $1', [channelId]);
    return rows[0]!.n;
  }

  it.each<[Break, number]>([
    ['after its commit', 1],
    ['before it arrives', 0],
  ])('sent, and its insert broken %s, it is answered as not known, and never as refused', async (when, messages) => {
    proxy.breakNext(when);

    const answer = await send();

    expect(proxy.broken).toBe(true);
    expect(await stored()).toBe(messages);
    expect(answer).toMatchObject({ status: 500, json: { error: { code: 'INTERNAL' } } });
    expect((await send()).status).toBe(200);
  });

  const LOOK_FIRST = { code: 'INTERNAL', message: 'The server failed while storing the new message. Look for it in the channel before you reprocess this one again.' };

  it.each<[Break, number]>([
    ['after its commit', 1],
    ['before it arrives', 0],
  ])('reprocessed, and its insert broken %s, it is answered as not known, without the failed statement', async (when, made) => {
    const { messageId } = (await send()).json.data!;
    proxy.breakNext(when);

    const answer = await apiCall(base, sender.token, 'POST', `/channels/${channelId}/messages/${String(messageId)}/reprocess`);

    expect(proxy.broken).toBe(true);
    expect(await stored()).toBe(1 + made);
    expect(answer).toMatchObject({ status: 500, json: { error: LOOK_FIRST } });
  });

  it.each([
    ['', 'AUTO_AFTER_DESTINATIONS', false],
    [' although its end is not stored', 'AUTO_AFTER_DESTINATIONS', true],
    [' on a channel that answers on receipt', 'AUTO_BEFORE', false],
  ])('reprocessed by a job, the new message that was stored runs once%s, and the job goes on (#339)', async (_case, responseMode, endsRefused) => {
    const { ReprocessJobService: jobs } = await import('../../src/services/reprocess-job.service.js');
    await mods.pool.query('UPDATE channels SET response_mode = $2 WHERE id = $1', [channelId, responseMode]);
    unwrap(await deployment.redeploy(channelId, actor));
    for (const _message of ['first', 'second']) await send();
    const delivered = async (): Promise<number> => (await mods.pool.query(`SELECT 1 FROM ${TABLE}`)).rowCount ?? 0;
    await expect.poll(delivered).toBe(2);
    await expect.poll(async () => (await mods.pool.query('SELECT 1 FROM messages WHERE channel_id = $1 AND processed', [channelId])).rowCount).toBe(2);
    if (endsRefused) await refuseEnds(mods.pool, channelId);
    const input = { filter: { status: ['SENT' as const] }, again: false };
    const { confirmed } = unwrap(await jobs.preview(channelId, input));
    proxy.breakNext('after its commit');

    unwrap(await jobs.start(channelId, { ...input, ratePerMinute: 6_000, confirmed }, { userId: sender.id, ipAddress: null }));

    await expect.poll(async () => unwrap(await jobs.latest(channelId))).toMatchObject({ state: 'DONE', done: 2, failed: 0, ended: { error: 0, underWay: endsRefused ? 2 : 0 } });
    expect(proxy.broken).toBe(true);
    expect([await stored(), await delivered()]).toEqual([4, 4]);
  });

  it('refused because the channel is stopped, it is a conflict and nothing is stored', async () => {
    unwrap(await deployment.stop(channelId));

    const answer = await send();

    expect(answer).toMatchObject({ status: 409, json: { error: { code: 'CONFLICT' } } });
    expect(await stored()).toBe(0);
  });

  it('a connection that breaks as a transaction begins leaves its place in the pool to another (#699)', async () => {
    const places = mods.pool.options.max;

    for (let lost = 0; lost < places; lost += 1) {
      proxy.breakNext('before it arrives', 'begin');
      await expect(mods.db.transaction(() => Promise.resolve())).rejects.toThrow('Connection terminated unexpectedly');
    }

    expect(await mods.db.transaction(() => Promise.resolve('served'))).toBe('served');
  });

  it.each(['begin', 'rollback'])('a connection that Postgres ends at the %s of a transaction is not given to the next statement', async (statement) => {
    proxy.breakNext('as Postgres ends it', statement);

    await expect(mods.db.transaction(() => Promise.reject(new Error('undone')))).rejects.toThrow('Failed query (57P01)');

    expect((await mods.pool.query('SELECT 1 AS served')).rows).toEqual([{ served: 1 }]);
  });

  it('a transaction whose statement gets no answer fails after the limit, once, and leaves its place in the pool (#704)', async () => {
    const LIMIT_MS = 1_000;
    const { default: pg } = await import('pg');
    const { closeUnanswered } = await import('../../src/lib/unanswered-statement.js');
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const { sql } = await import('drizzle-orm');
    const pool = new pg.Pool({ connectionString: mods.pool.options.connectionString, max: 1 });
    closeUnanswered(pool, LIMIT_MS);
    try {
      proxy.breakNext('by silence', 'into the silence');
      const from = performance.now();

      await expect(drizzle(pool).transaction((tx) => tx.execute(sql.raw("SELECT 'into the silence'")))).rejects.toThrow('Failed query');

      expect(performance.now() - from).toBeLessThan(3.5 * LIMIT_MS);
      expect((await pool.query("SELECT 'served' AS served")).rows).toEqual([{ served: 'served' }]);
    } finally {
      await pool.end();
    }
  });

  it('a statement that takes longer than the limit while a script holds up the event loop keeps its answer (#704)', async () => {
    const { default: pg } = await import('pg');
    const { closeUnanswered } = await import('../../src/lib/unanswered-statement.js');
    const pool = new pg.Pool({ connectionString: process.env['DATABASE_URL'], max: 1 });
    closeUnanswered(pool, 300);
    try {
      await pool.query('SELECT 1');
      const answer = pool.query("SELECT pg_sleep(0.05), 'kept' AS kept");
      setImmediate(() => { const until = performance.now() + 1_500; while (performance.now() < until) { /* a script */ } });

      expect((await answer).rows).toMatchObject([{ kept: 'kept' }]);
    } finally {
      await pool.end();
    }
  });

  it('a connection whose transaction was committed or rolled back stays in the pool', async () => {
    const released: { readonly pid: number; readonly closed: boolean }[] = [];
    const note = (closed: unknown, client: unknown): void => { released.push({ pid: (client as { readonly processID: number }).processID, closed: Boolean(closed) }); };
    const pidOf = async (tx: Pick<typeof mods.db, 'execute'>): Promise<number> => (await tx.execute<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    let failed = 0;
    mods.pool.on('release', note);
    try {
      const committed = await mods.db.transaction(pidOf);
      await expect(mods.db.transaction(async (tx) => { failed = await pidOf(tx); throw new Error('undone'); })).rejects.toThrow('undone');

      const own = released.filter(({ pid }) => pid === committed || pid === failed);
      expect(own.length).toBeGreaterThanOrEqual(2);
      expect(own.filter(({ closed }) => closed)).toEqual([]);
    } finally {
      mods.pool.off('release', note);
    }
  });

  describe('resent or deleted', () => {
    const NO_ANSWER = { status: 500, json: { error: { code: 'INTERNAL' } } };
    let messageId: number;

    beforeEach(async () => {
      ({ messageId } = (await send()).json.data!);
      expect(await delivered()).toBe(1);
    });

    async function delivered(): Promise<number> {
      return (await mods.pool.query(`SELECT 1 FROM ${TABLE}`)).rows.length;
    }

    async function eventsOf(names: readonly string[]): Promise<unknown[]> {
      const { rows } = await mods.pool.query('SELECT name, level, user_id AS "userId", attributes FROM events WHERE channel_id = $1 AND name = ANY($2) ORDER BY id', [channelId, names]);
      return rows;
    }

    const resends = (): Promise<unknown[]> => eventsOf(['MESSAGE_RESEND_QUEUED']);
    const deletions = (): Promise<unknown[]> => eventsOf(['MESSAGE_DELETED', 'MESSAGES_DELETED']);
    const resend = (): Promise<ApiAnswer<unknown>> => apiCall(base, sender.token, 'POST', `/channels/${channelId}/messages/${String(messageId)}/connectors/1/resend`);

    const ways = [
      ['alone', (id: number): Promise<ApiAnswer<unknown>> => apiCall(base, sender.token, 'DELETE', `/channels/${channelId}/messages/${String(id)}`),
        (id: number): unknown => ({ name: 'MESSAGE_DELETED', level: 'WARN', userId: sender.id, attributes: { messageId: id } })],
      ['in bulk', (id: number): Promise<ApiAnswer<unknown>> => apiCall(base, sender.token, 'DELETE', `/channels/${channelId}/messages/bulk`, { messageIds: [id] }),
        (id: number): unknown => ({ name: 'MESSAGES_DELETED', level: 'INFO', userId: sender.id, attributes: { deletedCount: 1, messageIds: [id] } })],
    ] as const;

    it('a resend that was made has its event, although its answer was lost', async () => {
      proxy.breakNext('after its commit', RESEND);

      const answer = await resend();

      expect(proxy.broken).toBe(true);
      expect(answer).toMatchObject(NO_ANSWER);
      expect(await resends()).toEqual([{ name: 'MESSAGE_RESEND_QUEUED', level: 'INFO', userId: sender.id, attributes: { messageId, metaDataId: 1 } }]);
      await expect.poll(delivered, WAIT).toBe(2);
    });

    it.each([
      ['does not arrive', RESEND],
      ['cannot have its event', EVENT],
    ])('a resend that %s is not made, and has none', async (_what, statement) => {
      proxy.breakNext('before it arrives', statement);

      const answer = await resend();

      expect(proxy.broken).toBe(true);
      expect(answer).toMatchObject(NO_ANSWER);
      await lookedTwice();
      expect(await resends()).toEqual([]);
      expect(await delivered()).toBe(1);
      expect((await resend()).status).toBe(200);
    });

    it.each(ways)('deleted %s, a deletion that was made has its event, although its answer was lost', async (_how, remove, event) => {
      proxy.breakNext('after its commit', DELETE);

      const answer = await remove(messageId);

      expect(proxy.broken).toBe(true);
      expect(answer).toMatchObject(NO_ANSWER);
      expect(await stored()).toBe(0);
      expect(await deletions()).toEqual([event(messageId)]);
    });

    it.each(ways)('deleted %s, it is not deleted when the event cannot be written', async (_how, remove, event) => {
      proxy.breakNext('before it arrives', EVENT);

      const answer = await remove(messageId);

      expect(proxy.broken).toBe(true);
      expect(answer).toMatchObject(NO_ANSWER);
      expect(await stored()).toBe(1);
      expect(await deletions()).toEqual([]);
      // Refused until Postgres has seen that the connection is gone and let the row go.
      await expect.poll(async () => (await remove(messageId)).status, WAIT).toBeLessThan(300);
      expect(await deletions()).toEqual([event(messageId)]);
    });

    it('nor is it deleted or resent when the database refuses the event', async () => {
      const nobody = { userId: randomUUID() };
      const noSuchUser = { ok: false, error: { message: expect.stringContaining('(23503, events_user_id') as string } };

      expect(await service.deleteMessage(channelId, messageId, nobody)).toMatchObject(noSuchUser);
      expect(await service.bulkDelete(channelId, [messageId], nobody)).toMatchObject(noSuchUser);
      expect(await service.resendDestination(channelId, messageId, 1, nobody)).toMatchObject(noSuchUser);

      await lookedTwice();
      expect(await stored()).toBe(1);
      expect(await delivered()).toBe(1);
    });
  });
});
