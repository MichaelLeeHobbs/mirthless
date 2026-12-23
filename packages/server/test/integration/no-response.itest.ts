// A channel with response mode NONE sends its sender nothing over MLLP, and over HTTP a status without a body (D-493, #416).

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createServer, connect, type AddressInfo } from 'node:net';
import { createChannelSchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, unwrap, WAIT, type ServerModules, type TestActor } from './_setup.js';

const HL7 = 'MSH|^~\\&|SEND|FAC|RECV|RFAC|20240101||ADT^A01|MSGID123|P|2.5.1';

async function unusedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => { probe.listen(0, '127.0.0.1', resolve); });
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => { probe.close(() => { resolve(); }); });
  return port;
}

describeIntegration('A channel that sends no response (real Postgres)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let engineMod: typeof import('../../src/engine.js');
  const created: string[] = [];

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    engineMod = await import('../../src/engine.js');
  });

  afterEach(async () => {
    for (const id of created.splice(0)) {
      await deployment.undeploy(id, actor);
      await deleteTestChannel(mods, id);
    }
  });

  afterAll(async () => {
    if (engineMod) await engineMod.getEngine().dispose();
    await mods?.pool.end();
  });

  async function listening(responseMode: string, sourceConnectorType: string, settings: Readonly<Record<string, unknown>>): Promise<{ readonly id: string; readonly port: number }> {
    const port = await unusedPort();
    const { id } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-416-none-${randomUUID()}`, enabled: true, inboundDataType: 'RAW', outboundDataType: 'RAW', properties: { initialState: 'STARTED' },
      responseMode, sourceConnectorType, sourceConnectorProperties: { host: '127.0.0.1', port, ...settings },
      destinations: [{ name: 'Script', connectorType: 'JAVASCRIPT', queueMode: 'NEVER', properties: { script: "if (rawData.includes('BAD')) throw new Error('refused'); return 1;" } }],
    }), actor));
    created.push(id);
    unwrap(await deployment.deploy(id, actor));
    return { id, port };
  }

  const processed = async (id: string): Promise<number> =>
    Number((await mods.pool.query('SELECT count(*) FROM messages WHERE channel_id = $1 AND processed', [id])).rows[0].count);

  it.each([['NONE', ''], ['AUTO_AFTER_DESTINATIONS', 'MSA|AA|MSGID123']])('over MLLP: with %s the sender reads "%s"', async (responseMode, answer) => {
    const { id, port } = await listening(responseMode, 'TCP_MLLP', {});
    const socket = connect(port, '127.0.0.1');
    let read = '';
    socket.on('data', (chunk: Buffer) => { read += chunk.toString('utf8'); });
    const closed = new Promise<void>((resolve) => { socket.once('close', () => { resolve(); }); });

    socket.end(`\x0b${HL7}\x1c\r`);
    await closed;

    await vi.waitFor(async () => { expect(await processed(id)).toBe(1); }, WAIT);
    if (answer === '') expect(read).toBe('');
    else expect(read).toContain(answer);
  });

  it('over HTTP: the sender reads the status, without a body', async () => {
    const { id, port } = await listening('NONE', 'HTTP', { path: '/in', method: 'POST' });
    const post = async (body: string): Promise<{ readonly status: number; readonly body: string }> => {
      const response = await fetch(`http://127.0.0.1:${String(port)}/in`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body });
      return { status: response.status, body: await response.text() };
    };

    expect(await post('good')).toEqual({ status: 200, body: '' });
    expect(await post('BAD')).toEqual({ status: 500, body: '' });
    expect(await processed(id)).toBe(2);
  });
});
