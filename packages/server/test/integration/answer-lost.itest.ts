// A message can be stored although the server never hears so: the connection to Postgres breaks after
// the commit of its first insert. A send then answered 409, which says that nothing was sent (#683), and a
// reprocess answered with the failed statement (#685).

import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { connect, createServer, type AddressInfo, type Server as TcpServer, type Socket } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { createChannelSchema } from '@galvanigraph/core-models';
import { adminActor, apiCall, closeServer, deleteTestChannel, describeIntegration, listen, loadServerModules, unwrap, userWithRole, type ApiAnswer, type ServerModules, type TestActor, type TestUser } from './_setup.js';

const FIRST_INSERT = 'WITH new_msg AS';
/** What Postgres sends when a statement outside a transaction is over: it is committed. */
const READY_AND_IDLE = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);

type Break = 'before the insert arrives' | 'after its commit';

/** Between the server and Postgres. `breakNext` breaks the connection of the next first insert, once. */
class BreakingProxy {
  private readonly sockets = new Set<Socket>();
  private next: Break | null = null;
  private readonly server: TcpServer;

  constructor(private readonly target: { readonly host: string; readonly port: number }) {
    this.server = createServer((client) => { this.join(client); });
  }

  /** Whether the break asked for last has happened. */
  get broken(): boolean { return this.next === null; }

  breakNext(when: Break): void { this.next = when; }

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
    let answer: Buffer | null = null;
    const drop = (): void => { client.destroy(); database.destroy(); };
    for (const socket of [client, database]) {
      this.sockets.add(socket);
      socket.on('error', drop);
      socket.on('close', () => { this.sockets.delete(socket); drop(); });
    }
    client.on('data', (sent) => {
      if (this.next !== null && sent.includes(FIRST_INSERT)) {
        const when = this.next;
        this.next = null;
        if (when === 'before the insert arrives') { drop(); return; }
        answer = Buffer.alloc(0);
      }
      database.write(sent);
    });
    database.on('data', (received) => {
      if (answer === null) { client.write(received); return; }
      answer = Buffer.concat([answer, received]);
      if (answer.subarray(-READY_AND_IDLE.length).equals(READY_AND_IDLE)) drop();
    });
  }
}

describeIntegration('A message whose first insert gets no answer from the database (#683, #685)', () => {
  let proxy: BreakingProxy;
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let engineMod: typeof import('../../src/engine.js');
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
    actor = await adminActor(mods.pool);
    sender = await userWithRole(mods.pool, 'admin', null);
    ({ server, base } = await listen((await import('../../src/app.js')).default));
  });

  beforeEach(async () => {
    channelId = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-683-${randomUUID()}`, enabled: true, properties: { initialState: 'STARTED' }, inboundDataType: 'RAW', outboundDataType: 'RAW',
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];', pollingIntervalMs: 600_000 },
      destinations: [{ name: 'Sink', connectorType: 'JAVASCRIPT', properties: { script: "return 'ok';" } }],
    }), actor)).id;
    expect(unwrap(await deployment.deploy(channelId, actor)).state).toBe('STARTED');
  });

  afterEach(async () => {
    const runtime = engineMod.getEngine().getRuntime(channelId)?.runtime;
    if (runtime?.getState() === 'STARTED') unwrap(await deployment.stop(channelId));
    if (runtime) unwrap(await deployment.undeploy(channelId));
    await deleteTestChannel(mods, channelId);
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
    ['before the insert arrives', 0],
  ])('broken %s, it is answered as not known, and never as refused', async (when, messages) => {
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
    ['before the insert arrives', 0],
  ])('reprocessed, and broken %s, it is answered as not known, without the failed statement', async (when, made) => {
    const { messageId } = (await send()).json.data!;
    proxy.breakNext(when);

    const answer = await apiCall(base, sender.token, 'POST', `/channels/${channelId}/messages/${String(messageId)}/reprocess`);

    expect(proxy.broken).toBe(true);
    expect(await stored()).toBe(1 + made);
    expect(answer).toMatchObject({ status: 500, json: { error: LOOK_FIRST } });
  });

  it('reprocessed with others, it is the one listed as not known, and the others are reprocessed', async () => {
    // A send answers the id as text, and the bulk route takes numbers (#686).
    const first = Number((await send()).json.data!.messageId);
    const second = Number((await send()).json.data!.messageId);
    proxy.breakNext('after its commit');

    const answer = await apiCall(base, sender.token, 'POST', `/channels/${channelId}/messages/bulk-reprocess`, { messageIds: [first, second] });

    expect(await stored()).toBe(4);
    expect(answer.json.data).toEqual({
      requested: 2, reprocessed: 1,
      results: [{ messageId: first, error: LOOK_FIRST.message, code: LOOK_FIRST.code }, { messageId: second, newMessageId: expect.anything() as unknown }],
    });
  });

  it('refused because the channel is stopped, it is a conflict and nothing is stored', async () => {
    unwrap(await deployment.stop(channelId));

    const answer = await send();

    expect(answer).toMatchObject({ status: 409, json: { error: { code: 'CONFLICT' } } });
    expect(await stored()).toBe(0);
  });
});
