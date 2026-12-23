// What the POP3 client makes of a server's answers (#172). The source's own tests are in pop3-receiver.test.ts.

import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { startPop3Server, type Pop3Server } from '../../__fixtures__/starttls-server.js';
import { createPop3Client, Pop3Refusal, type Pop3Client } from '../pop3-client.js';

const open: Array<{ close(): Promise<void> | void }> = [];
afterEach(async () => { for (const { close } of open.splice(0)) await close(); });

function clientFor(port: number, settings: { readonly username?: string; readonly password?: string } = {}): Pop3Client {
  const client = createPop3Client({ host: '127.0.0.1', port, secure: false, requireTLS: false, username: 'lab', password: 'secret', ...settings });
  open.unshift({ close: () => { client.destroy(); } });
  return client;
}

async function serverWith(...args: Parameters<typeof startPop3Server>): Promise<Pop3Server> {
  const server = await startPop3Server(...args);
  open.push(server);
  return server;
}

/** A server that runs `talk` for each connection. */
async function rawServer(talk: (socket: Socket) => void): Promise<number> {
  const sockets: Socket[] = [];
  const server: Server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => undefined);
    talk(socket);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  open.push({ close: async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => { server.close(resolve); });
  } });
  return (server.address() as AddressInfo).port;
}

describe('the POP3 client', () => {
  it('reads an answer that comes byte by byte', async () => {
    const answers: Record<string, string> = { CAPA: '-ERR\r\n', UIDL: '+OK\r\n1 a\r\n.\r\n', RETR: '+OK 9 octets\r\nA: 1\r\n\r\n..\r\n..x\r\n\r\n.\r\n' };
    const port = await rawServer((socket) => {
      const say = async (text: string): Promise<void> => {
        for (const byte of Buffer.from(text)) await new Promise<void>((resolve) => { socket.write(Buffer.of(byte), () => { setImmediate(resolve); }); });
      };
      socket.setNoDelay(true);
      socket.on('data', (data) => { void say(answers[data.toString().trim().split(' ')[0] ?? ''] ?? '+OK\r\n'); });
      void say('+OK ready\r\n');
    });
    const client = clientFor(port);
    await client.connect();
    expect(await client.list()).toEqual([{ number: 1, id: 'a' }]);
    expect((await client.read(1)).toString()).toBe('A: 1\r\n\r\n.\r\n.x\r\n\r\n');
  });

  it.each([
    ['is another kind of server', 'HTTP/1.1 400 Bad Request\r\n', 'does not answer as a POP3 server'],
    ['sends a first line without an end', 'x'.repeat(9_000), 'does not answer as a POP3 server'],
    ['is too busy', '-ERR [SYS/TEMP] too many connections\r\n', 'refused the connection: [SYS/TEMP] too many connections'],
    ['gives no reason', '-ERR\r\n', 'refused the connection: no reason given'],
    ['says more than its greeting', '+OK ready\r\n+OK and more\r\n', 'something it was not asked for'],
  ])('says why it cannot connect to a server that %s', async (_what, greeting, why) => {
    const client = clientFor(await rawServer((socket) => { socket.write(greeting); }));
    await expect(client.connect()).rejects.toThrow(why);
  });

  it('is told of a server that hangs up', async () => {
    const client = clientFor(await rawServer((socket) => { socket.end(); }));
    await expect(client.connect()).rejects.toThrow('The POP3 server closed the connection');
    await expect(client.list()).rejects.toThrow('The POP3 server closed the connection');
  });

  it('sends no command before the answer to the last one', async () => {
    const server = await serverWith({ emails: [] });
    const client = clientFor(server.port);
    await client.connect();
    const asked = client.list();
    await expect(client.list()).rejects.toThrow('before the answer to the last one');
    expect(await asked).toEqual([]);
    expect(server.heard.filter(({ line }) => line === 'UIDL')).toHaveLength(1);
  });

  it.each(['username', 'password'])('sends no %s with a line break, which would be a command of its own', async (setting) => {
    const server = await serverWith({ emails: [] });
    const client = clientFor(server.port, { [setting]: 'x\r\nDELE 1' });
    await expect(client.connect()).rejects.toThrow('cannot have a line break');
    expect(server.heard.map(({ line }) => line).filter((line) => line.includes('x') || line.includes('DELE'))).toEqual([]);
  });

  it.each(['1', 'one a', '1 a b'])('refuses a list with a line it cannot read: %s', async (line) => {
    const server = await serverWith({ emails: [], instead: (command) => (command === 'UIDL' ? `+OK\r\n${line}\r\n.\r\n` : undefined) });
    const client = clientFor(server.port);
    await client.connect();
    await expect(client.list()).rejects.toThrow('without its number or its id');
  });

  it('takes a refusal for an answer, after which the connection goes on', async () => {
    const server = await serverWith({ emails: [['a', 'Subject: x\r\n\r\n']], instead: (line) => (line === 'RETR 1' ? '-ERR damaged\r\n' : undefined) });
    const client = clientFor(server.port);
    await client.connect();
    await expect(client.read(1)).rejects.toThrow(Pop3Refusal);
    expect(await client.list()).toHaveLength(1);
  });

  it('does nothing before it is connected', async () => {
    const client = clientFor(1);
    await expect(client.list()).rejects.toThrow('not connected');
    client.destroy();
  });
});
