// An IMAP server that stops answering during the connect: no connection may be left open (#434).

import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EmailReceiver, EMAIL_POST_ACTION, EMAIL_PROTOCOL } from '../email-receiver.js';
import { UNIT_WAIT } from '../../../../test-limits.js';

/** From this step on the server says nothing. */
let hangsAt: string;
let hung: Promise<void>;
let server: Server;
const open = new Set<Socket>();

function answer(socket: Socket, line: string, onHang: () => void): void {
  const [tag, name = ''] = line.split(' ');
  if (name.toUpperCase() === hangsAt) { onHang(); return; }
  const untagged = name.toUpperCase() === 'CAPABILITY' ? '* CAPABILITY IMAP4rev1 NAMESPACE\r\n' : '';
  socket.write(`${untagged}${tag!} OK done\r\n`);
}

beforeEach(async () => {
  hangsAt = '';
  let onHang = (): void => undefined;
  hung = new Promise((resolve) => { onHang = resolve; });
  server = createServer((socket) => {
    open.add(socket);
    socket.on('close', () => { open.delete(socket); });
    socket.on('error', () => { /* The client drops the connection: that is the test. */ });
    let silent = false;
    socket.on('data', (data) => {
      for (const line of data.toString('latin1').split('\r\n').filter((l) => l !== '')) {
        if (!silent) answer(socket, line, () => { silent = true; onHang(); });
      }
    });
    if (hangsAt === 'GREETING') onHang();
    else socket.write('* OK ready\r\n');
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
});

afterEach(async () => {
  vi.useRealTimers();
  for (const socket of open) socket.destroy();
  await new Promise((resolve) => { server.close(resolve); });
});

function makeReceiver(): EmailReceiver {
  const receiver = new EmailReceiver({
    host: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
    secure: false,
    requireTLS: false,
    username: 'lab',
    password: 'secret',
    protocol: EMAIL_PROTOCOL.IMAP,
    folder: 'INBOX',
    pollingIntervalMs: 1_000,
    postAction: EMAIL_POST_ACTION.MARK_READ,
    moveToFolder: '',
    subjectFilter: '',
  });
  receiver.setDispatcher(async () => ({ ok: true as const, value: { messageId: 1 }, error: null }));
  return receiver;
}

describe('an IMAP server that stops answering during the connect', () => {
  it.each(['GREETING', 'CAPABILITY', 'LOGIN', 'NAMESPACE'])('has no connection left once the source has given up (%s)', async (step) => {
    hangsAt = step;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const receiver = makeReceiver();
    const failures: Array<Error | null> = [];
    receiver.setHealthHandler((failure) => { failures.push(failure); });
    await receiver.onStart();
    await hung;
    expect(open.size).toBe(1);

    // The connect (the library itself gives up the greeting sooner), then the 10 s it waits
    // for the answer to a LOGOUT on a signed-in connection.
    await vi.advanceTimersByTimeAsync(30_000 + 11_000);
    vi.useRealTimers();
    await vi.waitFor(() => { expect(failures.some((failure) => failure !== null)).toBe(true); }, UNIT_WAIT);
    await receiver.onHalt();

    await vi.waitFor(() => { expect(open.size).toBe(0); }, { timeout: 5_000 });
  });

  it.each([
    ['onStop', 'GREETING'], ['onStop', 'LOGIN'], ['onHalt', 'GREETING'], ['onHalt', 'LOGIN'],
  ] as const)('has no connection left at once when %s comes during a reconnect (%s, #484)', async (end, step) => {
    const receiver = makeReceiver();
    let connected = (): void => undefined;
    const working = new Promise<void>((resolve) => { connected = resolve; });
    receiver.setHealthHandler((failure) => { if (failure === null) connected(); });
    expect((await receiver.onStart()).ok).toBe(true);
    await working;
    hangsAt = step;
    for (const socket of open) socket.destroy();
    await hung;

    expect((await receiver[end]()).ok).toBe(true);

    await vi.waitFor(() => { expect(open.size).toBe(0); }, { timeout: 2_000 });
  });
});
