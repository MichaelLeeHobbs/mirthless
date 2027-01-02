import { describe, it, expect, vi, afterEach } from 'vitest';
import * as diagnostics from 'node:diagnostics_channel';
import dns from 'node:dns';
import { getEventListeners } from 'node:events';
import * as net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import * as tls from 'node:tls';
import { TcpMllpDispatcher, type TcpMllpDispatcherConfig } from '../tcp-mllp-dispatcher.js';
import { wrapMllp, MllpParser } from '../../transmission/mllp-mode.js';
import type { Result } from '@galvanigraph/core-util';
import type { ConnectorMessage, ConnectorResponse } from '../../base.js';
import { allNamesAreLocal } from '../../__fixtures__/local-names.js';
import { CA_PEM, CERT_FOR, CERT_FOR_ANOTHER_ADDRESS, SERVER_KEY_PEM } from '../../__fixtures__/named-certs.js';
import { TEST_CERT_PEM, TEST_KEY_PEM } from '../../__fixtures__/tls-certs.js';
import { makeMockLogger, type MockLogger } from '../../__fixtures__/mock-logger.js';
import { withTimeout } from '../../timeout.js';
import { freePort } from '../../__fixtures__/free-port.js';
import { UNIT_WAIT } from '../../../../test-limits.js';

const DEST_PORT = await freePort();

/** For what must come: below the limit of a test, so a miss names the wait (#497). */
const WAIT = { timeout: 20_000, interval: 10 } as const;

function ackFrame(code: string): string {
  return `MSH|^~\\&|R|F|S|SF|20240101||ACK|1|P|2.5.1\rMSA|${code}|MSGID`;
}

function makeConfig(overrides?: Partial<TcpMllpDispatcherConfig>): TcpMllpDispatcherConfig {
  return {
    host: '127.0.0.1',
    port: DEST_PORT,
    maxConnections: 5,
    responseTimeout: 5_000,
    acquireTimeoutMs: 5_000,
    charset: 'utf-8',
    ...overrides,
  };
}

function makeMessage(overrides?: Partial<ConnectorMessage>): ConnectorMessage {
  return {
    channelId: '00000000-0000-0000-0000-000000000001',
    messageId: 1,
    metaDataId: 1,
    content: 'MSH|^~\\&|SENDER',
    dataType: 'HL7V2',
    ...overrides,
  };
}

function createMockServer(
  port: number,
  handler?: (msg: string) => string,
): { server: net.Server; close: () => Promise<void> } {
  const ackHandler = handler ?? (() => 'MSA|AA|12345');

  const server = net.createServer((socket) => {
    const parser = new MllpParser();
    socket.on('data', (chunk: Buffer) => {
      const msgs = parser.parse(chunk);
      for (const msg of msgs) {
        const response = ackHandler(msg);
        socket.write(wrapMllp(response));
      }
    });
  });

  server.listen(port, '127.0.0.1');

  return {
    server,
    close: () => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }),
  };
}

let dispatcher: TcpMllpDispatcher | null = null;
let mockServer: { server: net.Server; close: () => Promise<void> } | null = null;

afterEach(async () => {
  if (dispatcher) {
    await dispatcher.onStop();
    await dispatcher.onUndeploy();
    dispatcher = null;
  }
  if (mockServer) {
    await mockServer.close();
    mockServer = null;
  }
});

describe('TcpMllpDispatcher', () => {
  it('validates config on deploy', async () => {
    dispatcher = new TcpMllpDispatcher(makeConfig({ port: 0 }));
    const result = await dispatcher.onDeploy();

    expect(result.ok).toBe(false);
  });

  it('validates host on deploy', async () => {
    dispatcher = new TcpMllpDispatcher(makeConfig({ host: '' }));
    const result = await dispatcher.onDeploy();

    expect(result.ok).toBe(false);
  });

  it('sends message and receives response', async () => {
    mockServer = createMockServer(DEST_PORT);
    await new Promise<void>((resolve) => {
      mockServer!.server.once('listening', resolve);
    });

    dispatcher = new TcpMllpDispatcher(makeConfig());
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('SENT');
    expect(result.value.content).toBe('MSA|AA|12345');
  });

  it('connects and sends nothing when the charset cannot hold the message (#415)', async () => {
    let connections = 0;
    mockServer = createMockServer(DEST_PORT);
    mockServer.server.on('connection', () => { connections += 1; });
    await new Promise<void>((resolve) => {
      mockServer!.server.once('listening', resolve);
    });
    dispatcher = new TcpMllpDispatcher(makeConfig({ charset: 'latin1' }));
    await dispatcher.onStart();

    // Node would write U+010D as 0x0D, the end of an HL7 segment.
    const result = await dispatcher.send(makeMessage({ content: 'PID|1||DO\u010dEK' }), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(false);
    expect(result.error?.message).toBe('The text holds the character U+010D, which the charset latin1 does not have');
    const next = await dispatcher.send(makeMessage({ content: 'PID|1||DO\u00dfEK' }), AbortSignal.timeout(5_000));
    expect(next.value?.status).toBe('SENT');
    expect(connections).toBe(1);
  });

  it('sends nothing of a message that holds the end bytes of a frame before its end, and no queue tries it again', async () => {
    const taken: string[] = [];
    mockServer = createMockServer(DEST_PORT, (message) => { taken.push(message); return 'MSA|AA|12345'; });
    await new Promise<void>((resolve) => {
      mockServer!.server.once('listening', resolve);
    });
    dispatcher = new TcpMllpDispatcher(makeConfig());
    await dispatcher.onStart();

    const cut = await dispatcher.send(makeMessage({ content: 'MSH|^~\\&|A\rOBX|1|TX|X||one\x1c\rtwo' }), AbortSignal.timeout(5_000));

    expect(cut).toEqual({
      ok: true, error: null,
      value: { status: 'ERROR', content: '', final: true, errorMessage: 'The message holds the bytes that end a frame (1C 0D) before its end, so its receiver would take only a part of it; it was not sent' },
    });
    const whole = await dispatcher.send(makeMessage({ content: 'MSH|^~\\&|A\rOBX|1|TX|X||one\x1ctwo' }), AbortSignal.timeout(5_000));
    expect(whole.value?.status).toBe('SENT');
    expect(taken).toEqual(['MSH|^~\\&|A\rOBX|1|TX|X||one\x1ctwo']);
  });

  it('sends custom content and gets custom response', async () => {
    mockServer = createMockServer(DEST_PORT, (msg) => `ACK:${msg}`);
    await new Promise<void>((resolve) => {
      mockServer!.server.once('listening', resolve);
    });

    dispatcher = new TcpMllpDispatcher(makeConfig());
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(
      makeMessage({ content: 'HELLO' }),
      AbortSignal.timeout(5_000),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.content).toBe('ACK:HELLO');
  });

  it('errors when dispatcher not started', async () => {
    dispatcher = new TcpMllpDispatcher(makeConfig());

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.ok).toBe(false);
  });

  it('errors when signal is already aborted', async () => {
    mockServer = createMockServer(DEST_PORT);
    await new Promise<void>((resolve) => {
      mockServer!.server.once('listening', resolve);
    });

    dispatcher = new TcpMllpDispatcher(makeConfig());
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const controller = new AbortController();
    controller.abort();

    const result = await dispatcher.send(makeMessage(), controller.signal);

    expect(result.ok).toBe(false);
  });

  it('errors when abort signal fires during send', async () => {
    const silentServer = net.createServer(() => {
      // Accept connection but never send data
    });
    silentServer.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => {
      silentServer.once('listening', resolve);
    });

    dispatcher = new TcpMllpDispatcher(makeConfig({ port: (silentServer.address() as net.AddressInfo).port, responseTimeout: 30_000 }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const controller = new AbortController();
    setTimeout(() => { controller.abort(); }, 200);

    const result = await dispatcher.send(makeMessage(), controller.signal);
    expect(result.ok).toBe(false);

    silentServer.close();
  });

  it('reuses connections from pool', async () => {
    let connectionCount = 0;
    mockServer = createMockServer(DEST_PORT);
    mockServer.server.on('connection', () => { connectionCount++; });
    await new Promise<void>((resolve) => {
      mockServer!.server.once('listening', resolve);
    });

    dispatcher = new TcpMllpDispatcher(makeConfig());
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    await dispatcher.send(makeMessage({ messageId: 1 }), AbortSignal.timeout(5_000));
    await dispatcher.send(makeMessage({ messageId: 2 }), AbortSignal.timeout(5_000));

    expect(connectionCount).toBe(1);
  });

  it('stops and clears pool without error', async () => {
    mockServer = createMockServer(DEST_PORT);
    await new Promise<void>((resolve) => {
      mockServer!.server.once('listening', resolve);
    });

    dispatcher = new TcpMllpDispatcher(makeConfig());
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    const stopResult = await dispatcher.onStop();
    expect(stopResult.ok).toBe(true);

    dispatcher = null; // Already stopped
  });
});

describe('TcpMllpDispatcher acknowledgement validation', () => {
  it('marks an AA acknowledgement as SENT', async () => {
    mockServer = createMockServer(DEST_PORT, () => ackFrame('AA'));
    await new Promise<void>((r) => mockServer!.server.once('listening', r));
    dispatcher = new TcpMllpDispatcher(makeConfig());
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('SENT');
  });

  it('marks an AE negative acknowledgement as ERROR (not a silent SENT)', async () => {
    mockServer = createMockServer(DEST_PORT, () => ackFrame('AE'));
    await new Promise<void>((r) => mockServer!.server.once('listening', r));
    dispatcher = new TcpMllpDispatcher(makeConfig());
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('ERROR');
    expect(result.value.errorMessage).toContain('AE');
  });

  it('marks an AR rejection as ERROR', async () => {
    mockServer = createMockServer(DEST_PORT, () => ackFrame('AR'));
    await new Promise<void>((r) => mockServer!.server.once('listening', r));
    dispatcher = new TcpMllpDispatcher(makeConfig());
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('ERROR');
  });

  it('CPI-DST-22: gives an empty acknowledgement frame as the partner\'s answer (#763)', async () => {
    mockServer = createMockServer(DEST_PORT, () => '');
    await new Promise<void>((r) => mockServer!.server.once('listening', r));
    dispatcher = new TcpMllpDispatcher(makeConfig());
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));

    expect(result.value).toEqual({ status: 'ERROR', content: '', answered: true, errorMessage: expect.stringContaining('Unparseable') as string });
  });

  it('marks an unparseable response as ERROR with a clear message', async () => {
    mockServer = createMockServer(DEST_PORT, () => 'not-an-hl7-ack');
    await new Promise<void>((r) => mockServer!.server.once('listening', r));
    dispatcher = new TcpMllpDispatcher(makeConfig());
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('ERROR');
    expect(result.value.errorMessage).toContain('Unparseable');
  });
});

describe('CONN-DST-08: what a queue does not send again (#977)', () => {
  const hl7 = (id: string): string => `MSH|^~\\&|S|F|R|F|20260101||ADT^A01|${id}|P|2.5.1`;
  const ack = (code: string, id: string): string => `MSH|^~\\&|R|F|S|F|20260101||ACK|X|P|2.5.1\rMSA|${code}|${id}|why`;
  const idOf = (msg: string): string => msg.split('|')[9]!;

  interface Partner {
    readonly connections: net.Socket[];
    readonly received: string[];
    readonly logger: MockLogger;
    readonly send: (id: string) => Promise<ConnectorResponse>;
  }

  async function partner(answer: (id: string, socket: net.Socket) => void, config?: Partial<TcpMllpDispatcherConfig>): Promise<Partner> {
    const connections: net.Socket[] = [];
    const received: string[] = [];
    const server = net.createServer((socket) => {
      connections.push(socket);
      const parser = new MllpParser();
      socket.on('data', (chunk: Buffer) => {
        for (const msg of parser.parse(chunk)) {
          received.push(idOf(msg));
          answer(idOf(msg), socket);
        }
      });
    });
    mockServer = { server, close: () => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }) };
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const logger = makeMockLogger();
    dispatcher = new TcpMllpDispatcher(makeConfig({ port: (server.address() as net.AddressInfo).port, maxConnections: 1, ...config }), logger.logger);
    await dispatcher.onStart();
    const send = async (id: string): Promise<ConnectorResponse> => {
      const sent = await dispatcher!.send(makeMessage({ content: hl7(id) }), AbortSignal.timeout(20_000));
      if (!sent.ok) throw sent.error;
      return sent.value;
    };
    return { connections, received, logger, send };
  }

  const answering = (...frames: readonly string[]) => (_id: string, socket: net.Socket): void => { socket.write(Buffer.concat(frames.map((f) => wrapMllp(f)))); };

  it.each(['AE', 'AR', 'CE', 'CR'])('%s is final, and the next message goes out over the same connection', async (code) => {
    const { send, connections } = await partner((id, socket) => { answering(ack(id === 'A' ? code : 'AA', id))(id, socket); });

    expect(await send('A')).toMatchObject({ status: 'ERROR', final: true, errorMessage: `Negative acknowledgement (MSA-1=${code}): why` });
    expect(await send('B')).toMatchObject({ status: 'SENT' });
    expect(connections).toHaveLength(1);
  });

  it.each(['AA', 'CA', 'AE', 'AR'])('%s for another control ID is final and says that the partner may have the message, which a refusal would not', async (code) => {
    const { send } = await partner(answering(ack(code, 'OTHER')));

    const response = await send('A');

    expect(response).toMatchObject({ status: 'ERROR', final: true });
    expect(response.errorMessage).toBe(`Acknowledgement is for a different message (MSA-1=${code}, MSA-2=OTHER, sent A), so it is not known whether the partner has this one: why`);
  });

  it('a refusal without a control ID is taken for the message sent', async () => {
    const { send } = await partner(answering(ack('AR', '')));
    expect(await send('A')).toMatchObject({ final: true, errorMessage: 'Negative acknowledgement (MSA-1=AR): why' });
  });

  it.each([['AE', 'A'], ['CR', 'A'], ['AA', 'OTHER']])('with Retry Refusals on, %s for %s may be sent again', async (code, id) => {
    const { send } = await partner(answering(ack(code, id)), { retryRefusals: true });
    const response = await send('A');
    expect(response.status).toBe('ERROR');
    expect(response).not.toHaveProperty('final');
  });

  it.each([
    ['no HL7', 'OK'],
    ['an empty frame', ''],
    ['no MSA-1', ack('', 'A')],
    ['a code HL7 does not have', ack('XX', 'A')],
  ])('an answer that cannot be read (%s) may be sent again', async (_what, answer) => {
    const { send } = await partner(answering(answer));
    const response = await send('A');
    expect(response.status).toBe('ERROR');
    expect(response).not.toHaveProperty('final');
  });

  it('a missing answer may be sent again, and when it comes late the next message does not read it', async () => {
    const { send, connections } = await partner((id, socket) => {
      if (id === 'B') {
        connections[0]!.write(wrapMllp(ack('AE', 'A')), () => undefined);
        answering(ack('AA', 'B'))(id, socket);
      }
    }, { responseTimeout: 200 });

    await expect(send('A')).rejects.toThrow('Response timeout');
    expect(await send('B')).toMatchObject({ status: 'SENT' });
    expect(connections).toHaveLength(2);
  });

  it('closes the connection after an answer for another message, so the next message does not read the one that was still to come', async () => {
    const { send, connections } = await partner((id, socket) => { answering(ack('AA', id === 'A' ? 'OTHER' : id))(id, socket); });

    await send('A');
    expect(await send('B')).toMatchObject({ status: 'SENT' });
    expect(connections).toHaveLength(2);
  });

  it.each([
    ['in one piece with its own', true],
    ['before its own', false],
  ])('a second answer to an earlier message, %s, is left out, and the message gets its own', async (_what, together) => {
    const { send, connections, logger } = await partner((id, socket) => {
      if (id === 'A') return answering(ack('CA', 'A'))(id, socket);
      if (together) return answering(ack('AE', 'A'), ack('CA', 'B'))(id, socket);
      socket.write(wrapMllp(ack('AE', 'A')), () => { setTimeout(() => { answering(ack('CA', 'B'))(id, socket); }, 50); });
    });

    expect(await send('A')).toMatchObject({ status: 'SENT' });
    const second = await send('B');

    expect(second).toMatchObject({ status: 'SENT', content: ack('CA', 'B') });
    expect(connections).toHaveLength(1);
    expect(logger.warnings).toEqual([{ obj: { ackCode: 'AE', hl7ControlId: 'A' }, msg: expect.stringContaining('second acknowledgement') }]);
  });

  it.each([
    ['the time runs out', false, 'Response timeout after 200ms'],
    ['the partner closes the connection', true, 'MLLP connection closed before an acknowledgement was received'],
  ])('when only the second answer to an earlier message comes before %s, the error says so, and the message may be sent again', async (_what, closes, reason) => {
    const { send } = await partner((id, socket) => {
      answering(ack(id === 'A' ? 'CA' : 'AE', 'A'))(id, socket);
      if (closes && id === 'B') socket.end();
    }, { responseTimeout: 200 });

    await send('A');
    await expect(send('B')).rejects.toThrow(`${reason}; an acknowledgement for a message sent earlier was left out (MSA-1=AE, MSA-2=A)`);
  });

  it('a partner that always names the message before gets each message once', async () => {
    let before = 'A';
    const { send, received, connections } = await partner((id, socket) => { answering(ack('AA', before))(id, socket); before = id; }, { responseTimeout: 200 });

    expect(await send('A')).toMatchObject({ status: 'SENT' });
    for (const id of ['B', 'C']) expect(await send(id)).toMatchObject({ status: 'ERROR', final: true, errorMessage: expect.stringContaining('different message') });
    expect(received).toEqual(['A', 'B', 'C']);
    expect(connections).toHaveLength(2);
  });

  it('one answer after CA is left out, and a further one is for another message', async () => {
    const { send } = await partner((id, socket) => {
      answering(...(id === 'A' ? [ack('CA', 'A')] : [ack('AA', 'A'), ack('AA', 'A'), ack('AA', id)]))(id, socket);
    });
    await send('A');
    expect(await send('B')).toMatchObject({ final: true, errorMessage: expect.stringContaining('MSA-2=A, sent B') });
  });

  it('a message without a control ID takes any answer, also after one that was answered CA', async () => {
    const { send, logger } = await partner((id, socket) => { answering(ack(id === 'A' ? 'CA' : 'AA', 'A'))(id, socket); }, { responseTimeout: 200 });

    expect(await send('A')).toMatchObject({ status: 'SENT' });
    expect(await send('')).toMatchObject({ status: 'SENT', content: ack('AA', 'A') });
    expect(logger.warnings).toEqual([]);
  });

  it('a second message with the same control ID takes the late answer to the first, and its own one harms no later message', async () => {
    let sent = 0;
    const { send, connections } = await partner((id, socket) => {
      sent += 1;
      answering(...(sent === 1 ? [ack('CA', 'A')] : sent === 2 ? [ack('AE', 'A')] : [ack('CA', 'A'), ack('AA', id)]))(id, socket);
    });

    expect(await send('A')).toMatchObject({ status: 'SENT' });
    expect(await send('A')).toMatchObject({ status: 'ERROR', final: true, errorMessage: 'Negative acknowledgement (MSA-1=AE): why' });
    expect(await send('B')).toMatchObject({ status: 'SENT' });
    expect(connections).toHaveLength(1);
  });

  it.each([
    ['in one piece with the first', (socket: net.Socket): void => { answering(ack('CA', 'A'), ack('AE', 'A'))('A', socket); }],
    ['after it, in two parts', (socket: net.Socket): void => {
      const second = wrapMllp(ack('AE', 'A'));
      socket.write(Buffer.concat([wrapMllp(ack('CA', 'A')), second.subarray(0, 20)]), () => { setTimeout(() => { socket.write(second.subarray(20)); }, 50); });
    }],
  ])('a second answer that comes %s while no message waits is logged once, and the next message gets its own', async (_what, answerA) => {
    const { send, connections, logger } = await partner((id, socket) => { if (id === 'A') answerA(socket); else answering(ack('AA', id))(id, socket); });

    expect(await send('A')).toMatchObject({ status: 'SENT' });
    await vi.waitFor(() => { expect(logger.warnings).toHaveLength(1); }, UNIT_WAIT);
    expect(logger.warnings).toEqual([{ obj: { ackCode: 'AE', hl7ControlId: 'A' }, msg: expect.stringContaining('second acknowledgement') }]);
    expect(await send('B')).toMatchObject({ status: 'SENT' });
    expect(connections).toHaveLength(1);
    expect(logger.warnings).toHaveLength(1);
  });

  it('an answer that nothing waits for is logged, without its text', async () => {
    const { send, logger } = await partner(answering(ack('AA', 'A'), ack('AR', 'A')));
    await send('A');
    expect(logger.warnings).toEqual([{ obj: { ackCode: 'AR', hl7ControlId: 'A' }, msg: expect.stringContaining('no message waited') }]);
  });

  it('with several connections, messages sent at once and answered with another control ID are each final, and each is sent once', async () => {
    const { send, received } = await partner(answering(ack('AA', 'OTHER')), { maxConnections: 2 });
    const ids = ['A', 'B', 'C', 'D', 'E', 'F'];

    const responses = await Promise.all(ids.map(send));

    for (const [i, response] of responses.entries()) expect(response).toMatchObject({ status: 'ERROR', final: true, errorMessage: expect.stringContaining(`sent ${ids[i]!})`) });
    expect([...received].sort()).toEqual(ids);
  });

  it('a message that is sent again over the same connection takes the answer to its own control ID', async () => {
    const { send, received } = await partner((id, socket) => { answering(ack(received.length === 1 ? 'AE' : 'AA', id))(id, socket); }, { retryRefusals: true });
    expect((await send('A')).status).toBe('ERROR');
    expect((await send('A')).status).toBe('SENT');
  });
});

describe('TcpMllpDispatcher resilience', () => {
  it('does not crash and evicts an idle pooled socket that errors', async () => {
    let connectionCount = 0;
    let serverSocket: net.Socket | null = null;
    const server = net.createServer((socket) => {
      connectionCount++;
      serverSocket = socket;
      const parser = new MllpParser();
      socket.on('data', (chunk: Buffer) => {
        for (const _msg of parser.parse(chunk)) socket.write(wrapMllp(ackFrame('AA')));
      });
      socket.on('error', () => { /* ignore RST on the server side */ });
    });
    server.listen(DEST_PORT, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', r));
    mockServer = { server, close: () => new Promise<void>((r) => server.close(() => r())) };

    dispatcher = new TcpMllpDispatcher(makeConfig());
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const first = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));
    expect(first.ok).toBe(true);

    // Force a reset on the now-idle pooled socket — with no persistent error
    // handler this would become an uncaughtException that crashes the engine.
    serverSocket!.resetAndDestroy();
    await new Promise<void>((r) => setTimeout(r, 150));

    const second = await dispatcher.send(makeMessage({ messageId: 2 }), AbortSignal.timeout(5_000));
    expect(second.ok).toBe(true);
    expect(connectionCount).toBe(2);
  });

  it('sends over TLS and validates the acknowledgement', async () => {
    const server = tls.createServer({ cert: TEST_CERT_PEM, key: TEST_KEY_PEM }, (socket) => {
      const parser = new MllpParser();
      socket.on('data', (chunk: Buffer) => {
        for (const _msg of parser.parse(chunk)) socket.write(wrapMllp(ackFrame('AA')));
      });
    });
    server.listen(DEST_PORT, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', r));
    mockServer = { server: server as unknown as net.Server, close: () => new Promise<void>((r) => server.close(() => r())) };

    dispatcher = new TcpMllpDispatcher(makeConfig({ tls: { ca: TEST_CERT_PEM } }));
    await dispatcher.onDeploy();
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('SENT');
  });
});

describe('TcpMllpDispatcher and the name of a partner that uses TLS (#595)', () => {
  interface Met {
    readonly status: string;
    /** What the partner was named in each handshake that ended; false when it was not. */
    readonly named: readonly (string | false | null)[];
  }

  /** One send to a partner that has this certificate, and `byName` for who names it. */
  async function sendTo(host: string, cert: string, byName?: Readonly<Record<string, string>>, rejectUnauthorized = true): Promise<Met> {
    const named: (string | false | null)[] = [];
    const server = tls.createServer({
      cert, key: SERVER_KEY_PEM,
      SNICallback: (name, done) => {
        const its = byName?.[name];
        done(null, its === undefined ? undefined : tls.createSecureContext({ cert: its, key: SERVER_KEY_PEM }));
      },
    }, (socket) => {
      named.push(socket.servername);
      socket.on('error', () => undefined);
      const parser = new MllpParser();
      socket.on('data', (chunk: Buffer) => {
        for (const _msg of parser.parse(chunk)) socket.write(wrapMllp(ackFrame('AA')));
      });
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    mockServer = { server: server as unknown as net.Server, close: () => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }) };
    dispatcher = new TcpMllpDispatcher(makeConfig({
      host, port: (server.address() as net.AddressInfo).port, acquireTimeoutMs: 400, tls: { ca: `${CA_PEM}\n${CERT_FOR_ANOTHER_ADDRESS}`, rejectUnauthorized },
    }), makeMockLogger().logger);
    await dispatcher.onDeploy();
    await dispatcher.onStart();
    const result = await dispatcher.send(makeMessage(), AbortSignal.timeout(5_000));
    return { status: result.ok ? result.value.status : result.error.message, named };
  }

  it('gives a host name, so a partner with several certificates answers with its own', async () => {
    expect(await sendTo('localhost', CERT_FOR['db.example.test'], { localhost: CERT_FOR.localhost })).toEqual({ status: 'SENT', named: ['localhost'] });
  });

  it('gives no name for an address, which TLS does not allow as one', async () => {
    expect(await sendTo('127.0.0.1', CERT_FOR['127.0.0.1'])).toEqual({ status: 'SENT', named: [false] });
  });

  // A partner on Java ends the handshake for a name with a dot at its end or a character that no host name has.
  it.each([
    ['without the dot at the end of a full name', 'db.example.test.', 'db.example.test', true],
    ['not at all when it is no host name', 'lab_1.example.test', false, false],
  ] as const)('gives the name %s', async (_what, host, named, verify) => {
    using _names = allNamesAreLocal();
    expect(await sendTo(host, CERT_FOR['db.example.test'], undefined, verify)).toEqual({ status: 'SENT', named: [named] });
  });

  it.each([
    ['another host', 'localhost', CERT_FOR['db.example.test']],
    ['another address', '127.0.0.1', CERT_FOR_ANOTHER_ADDRESS],
    ['localhost, and the host is given by address', '127.0.0.1', CERT_FOR.localhost],
  ] as const)('does not send to a partner whose certificate is for %s', async (_what, host, cert) => {
    expect((await sendTo(host, cert)).status).toContain("does not match certificate's altnames");
  });
});

describe('TcpMllpDispatcher while the remote refuses connections', () => {
  /** A quarter of this is the pause between connection attempts. */
  const ACQUIRE_MS = 400;

  interface Remote {
    /** Stops accepting connections; the open ones keep working. */
    stopListening(): void;
    dropConnections(): Promise<void>;
  }

  async function listenOn(port: number): Promise<Remote> {
    const { server } = createMockServer(port);
    const connections = new Set<net.Socket>();
    server.on('connection', (socket) => { connections.add(socket); });
    await new Promise<void>((resolve) => { server.once('listening', resolve); });
    const closed = new Promise<void>((resolve) => { server.once('close', resolve); });
    const remote: Remote = {
      stopListening: () => { server.close(); },
      dropConnections: async () => {
        for (const socket of connections) socket.destroy();
        await closed;
      },
    };
    mockServer = { server, close: async () => { if (server.listening) remote.stopListening(); await remote.dropConnections(); } };
    return remote;
  }

  interface Started {
    readonly dispatcher: TcpMllpDispatcher;
    readonly log: MockLogger;
    send(signal?: AbortSignal): ReturnType<TcpMllpDispatcher['send']>;
  }

  async function startAgainst(port: number, overrides: Partial<TcpMllpDispatcherConfig> = {}): Promise<Started> {
    const log = makeMockLogger();
    const started = new TcpMllpDispatcher(makeConfig({ port, acquireTimeoutMs: ACQUIRE_MS, ...overrides }), log.logger);
    dispatcher = started;
    expect((await started.onStart()).ok).toBe(true);
    return { dispatcher: started, log, send: (signal) => started.send(makeMessage(), signal ?? new AbortController().signal) };
  }

  const outages = (log: MockLogger): number => log.errors.filter((e) => e.msg.includes('cannot be reached')).length;

  /** Sends until one was refused in its time: on a busy machine the wait can end before the refusal comes (#497). */
  async function refused({ send, log }: Started, outagesLogged: number): Promise<void> {
    await vi.waitFor(async () => {
      expect((await send()).ok).toBe(false);
      expect(outages(log)).toBe(outagesLogged);
    }, WAIT);
  }

  /** Sends until one had its connection in time. */
  async function delivered({ send }: Started): Promise<void> {
    await vi.waitFor(async () => { expect((await send()).ok).toBe(true); }, WAIT);
  }

  /** Runs with a send's wait on a faked clock, so what comes before its end gets the real time it needs. */
  async function onFakedClock(run: () => Promise<void>): Promise<void> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await run();
    } finally {
      vi.useRealTimers();
    }
  }

  /** Longer than every `vi.waitFor` before it can move the faked clock. */
  const FAKED_WAIT = { acquireTimeoutMs: 30_000, responseTimeout: 60_000 };

  it('waits between connection attempts', async () => {
    let attempts = 0;
    const count = (): void => { attempts += 1; };
    const { send } = await startAgainst(await freePort());
    diagnostics.subscribe('net.client.socket', count);
    try {
      expect((await send()).ok).toBe(false);
    } finally {
      diagnostics.unsubscribe('net.client.socket', count);
    }
    expect(attempts).toBeGreaterThanOrEqual(1);
    expect(attempts).toBeLessThanOrEqual(5);
  });

  it('fails with what it waited for and why it did not come', async () => {
    const port = await freePort();
    const { send, log } = await startAgainst(port, FAKED_WAIT);
    await onFakedClock(async () => {
      const sending = send();
      await vi.waitFor(() => { expect(outages(log)).toBe(1); }, WAIT);
      await vi.advanceTimersByTimeAsync(FAKED_WAIT.acquireTimeoutMs);
      expect((await sending).error?.message).toMatch(new RegExp(`^No connection to 127\\.0\\.0\\.1:${String(port)} within 30000ms: .*ECONNREFUSED`));
    });
  });

  it('gives each address\'s reason for a host with several, in the error and the log', async () => {
    const addresses = [{ address: '127.0.0.1', family: 4 }, { address: '127.0.0.2', family: 4 }];
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation(((_host: string, _options: unknown, done: (err: null, found: unknown) => void) => {
      done(null, addresses);
    }) as unknown as typeof dns.lookup);
    try {
      const port = await freePort();
      const { send, log, dispatcher: started } = await startAgainst(port, { host: 'partner.example', acquireTimeoutMs: 30_000 });
      const aborter = new AbortController();
      const sending = send(aborter.signal);
      await vi.waitFor(() => { expect(outages(log)).toBe(1); }, WAIT);
      aborter.abort();
      const refused = new RegExp(`127\\.0\\.0\\.1:${String(port)}.*; .*127\\.0\\.0\\.2:${String(port)}`);
      expect((await sending).error?.message).toMatch(refused);
      expect(log.errors[0]?.obj['errMsg']).toMatch(refused);
      // The aborted send keeps its place in the pool, so let it have a connection or the stop waits for it.
      await listenOn(port);
      expect((await started.onStop()).ok).toBe(true);
    } finally {
      lookup.mockRestore();
    }
  });

  it('gives the reason when the send is aborted before its acquire timeout, as a queued one is', async () => {
    const port = await freePort();
    const { send, log } = await startAgainst(port, { acquireTimeoutMs: 30_000 });
    const aborter = new AbortController();
    const sending = send(aborter.signal);
    await vi.waitFor(() => { expect(outages(log)).toBe(1); }, WAIT);
    aborter.abort();
    expect((await sending).error?.message).toMatch(new RegExp(`^Send aborted while 127\\.0\\.0\\.1:${String(port)} could not be reached: .*ECONNREFUSED`));
    await listenOn(port);
  });

  it('delivers a waiting message once the remote comes back, within seconds however long it may wait', async () => {
    const port = await freePort();
    const { send, log } = await startAgainst(port, { acquireTimeoutMs: 30_000 });
    const sending = send();
    await vi.waitFor(() => { expect(outages(log)).toBe(1); }, WAIT);
    await listenOn(port);
    const back = performance.now();
    const result = await sending;
    expect(result.ok && result.value.status).toBe('SENT');
    expect(performance.now() - back).toBeLessThan(6_000);
  });

  it('tries again for a send that comes during the pause, however short its wait', async () => {
    const port = await freePort();
    // With room for another connection the second send would not have to wait for the pause.
    const started = await startAgainst(port, { maxConnections: 1 });
    const { send, log } = started;
    const aborter = new AbortController();
    const first = send(aborter.signal);
    await vi.waitFor(() => { expect(outages(log)).toBe(1); }, WAIT);
    aborter.abort();
    expect((await first).ok).toBe(false);
    await listenOn(port);

    let attempts = 0;
    const count = (): void => { attempts += 1; };
    diagnostics.subscribe('net.client.socket', count);
    try {
      // Whether it connects in time is up to the machine; that it tries is not.
      await started.send();
      expect(attempts).toBeGreaterThanOrEqual(1);
    } finally {
      diagnostics.unsubscribe('net.client.socket', count);
    }
    await delivered(started);
  });

  it('logs an outage once, and the next outage again', async () => {
    const port = await freePort();
    const started = await startAgainst(port);
    await refused(started, 1);
    expect((await started.send()).ok).toBe(false);
    expect(outages(started.log)).toBe(1);

    const remote = await listenOn(port);
    await delivered(started);
    remote.stopListening();
    await remote.dropConnections();

    // A send may still be given the pooled connection that just closed.
    await refused(started, 2);
  });

  it('does not take a refused extra connection for an outage, and logs the outage that follows', async () => {
    const port = await freePort();
    const started = await startAgainst(port, { acquireTimeoutMs: 3_000 });
    const { send, log } = started;
    const remote = await listenOn(port);
    expect((await send()).ok).toBe(true);

    remote.stopListening();
    let attempts = 0;
    const count = (): void => { attempts += 1; };
    diagnostics.subscribe('net.client.socket', count);
    try {
      const both = await Promise.all([send(), send()]);
      expect(both.map((r) => r.ok)).toEqual([true, true]);
    } finally {
      diagnostics.unsubscribe('net.client.socket', count);
    }
    expect(attempts).toBeGreaterThanOrEqual(1);
    expect(outages(log)).toBe(0);

    await remote.dropConnections();
    await refused(started, 1);
  });

  it('says no connection was free when the remote is up and all are busy', async () => {
    const silent = net.createServer();
    await new Promise<void>((resolve) => { silent.listen(0, '127.0.0.1', resolve); });
    const { port } = silent.address() as net.AddressInfo;
    const sockets: net.Socket[] = [];
    let received = 0;
    silent.on('connection', (socket) => {
      sockets.push(socket);
      socket.on('data', (chunk: Buffer) => { received += chunk.length; });
    });
    const { send } = await startAgainst(port, { ...FAKED_WAIT, maxConnections: 1 });
    await onFakedClock(async () => {
      const first = send();
      // It has sent, so it holds the one connection.
      await vi.waitFor(() => { expect(received).toBeGreaterThan(0); }, WAIT);
      const second = send();
      await vi.advanceTimersByTimeAsync(FAKED_WAIT.acquireTimeoutMs);
      expect((await second).error?.message).toBe(`No free connection to 127.0.0.1:${String(port)} within 30000ms`);
      for (const socket of sockets) socket.destroy();
      expect((await first).ok).toBe(false);
    });
    await new Promise<void>((resolve) => { silent.close(() => { resolve(); }); });
  });

  it('keeps the pool\'s own error for a send during a stop', async () => {
    const { send, dispatcher: started } = await startAgainst(await freePort());
    const stopping = started.onStop();
    expect((await send()).error?.message).toContain('draining');
    expect((await stopping).ok).toBe(true);
  });

  it('takes a connection as reaching the remote, even when the send then fails', async () => {
    const port = await freePort();
    const started = await startAgainst(port);
    await refused(started, 1);

    const sockets: net.Socket[] = [];
    let dropped = 0;
    const server = net.createServer((socket) => {
      sockets.push(socket);
      socket.on('data', () => { dropped += 1; socket.destroy(); });
    });
    await new Promise<void>((resolve) => { server.listen(port, '127.0.0.1', resolve); });
    await vi.waitFor(async () => {
      expect((await started.send()).ok).toBe(false);
      expect(dropped).toBeGreaterThan(0);
    }, WAIT);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    expect(outages(started.log)).toBe(1);

    await refused(started, 2);
  });

  describe('and is halted', () => {
    /** What a halt took before: the longest a send may wait. */
    const LONG_WAIT = { acquireTimeoutMs: 20_000 };
    /** Well under that, so what ends in this time was not waited out. */
    const NOT_WAITED_OUT_MS = 10_000;

    /** With nothing to wait for it ends before any timer can fire, however busy the machine. */
    async function halt(started: TcpMllpDispatcher): Promise<void> {
      expect(await Promise.race([started.onHalt().then((result) => result.ok), delay(100, 'still waiting')])).toBe(true);
    }

    /** Takes connections and what is sent on them, and answers nothing. */
    async function silentRemote(): Promise<{ readonly port: number; readonly sockets: net.Socket[]; readonly received: () => number }> {
      const sockets: net.Socket[] = [];
      let bytes = 0;
      const server = net.createServer((socket) => {
        sockets.push(socket);
        socket.on('data', (chunk: Buffer) => { bytes += chunk.length; });
        socket.on('error', () => undefined);
      });
      await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
      mockServer = { server, close: () => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }) };
      return { port: (server.address() as net.AddressInfo).port, sockets, received: () => bytes };
    }

    it('ends at once, with every send that waits, whoever asked for it', async () => {
      const { send, log, dispatcher: started } = await startAgainst(await freePort(), { ...LONG_WAIT, maxConnections: 2 });
      const waiting = [send(), send(), send(), send()];
      await vi.waitFor(() => { expect(outages(log)).toBe(1); }, WAIT);

      await halt(started);

      expect((await Promise.all(waiting)).map((result) => result.ok)).toEqual([false, false, false, false]);
      expect((await send()).error?.message).toBe('Dispatcher not started');
    });

    it('makes no connection after it', async () => {
      const { send, log, dispatcher: started } = await startAgainst(await freePort());
      const waiting = send();
      await vi.waitFor(() => { expect(outages(log)).toBe(1); }, WAIT);
      await halt(started);
      let attempts = 0;
      const count = (): void => { attempts += 1; };
      diagnostics.subscribe('net.client.socket', count);
      try {
        // Two pauses between attempts, within the time the send had to wait.
        await delay(ACQUIRE_MS / 2);
      } finally {
        diagnostics.unsubscribe('net.client.socket', count);
      }
      expect((await waiting).ok).toBe(false);
      expect(attempts).toBe(0);
    });

    it('gives up a connect in progress, which is no outage', async () => {
      const port = await freePort();
      const connecting: net.Socket[] = [];
      const watch = (message: unknown): void => { connecting.push((message as { socket: net.Socket }).socket); };
      diagnostics.subscribe('net.client.socket', watch);
      const lookup = vi.spyOn(dns, 'lookup').mockImplementation((() => undefined) as unknown as typeof dns.lookup);
      try {
        const { send, log, dispatcher: started } = await startAgainst(port, { ...LONG_WAIT, host: 'partner.example' });
        const waiting = send();
        await vi.waitFor(() => { expect(lookup).toHaveBeenCalled(); }, WAIT);

        await halt(started);

        expect((await waiting).ok).toBe(false);
        expect(log.errors).toEqual([]);
        expect(connecting.map((socket) => socket.destroyed)).toEqual([true]);
      } finally {
        lookup.mockRestore();
        diagnostics.unsubscribe('net.client.socket', watch);
      }
    });

    it('leaves nothing on its signal for a connect that succeeded or failed', async () => {
      const added = vi.spyOn(EventTarget.prototype, 'addEventListener');
      try {
        const { port, sockets } = await silentRemote();
        const taken = await startAgainst(port, LONG_WAIT);
        const sending = taken.send();
        await vi.waitFor(() => { expect(sockets).toHaveLength(1); }, WAIT);
        sockets[0]?.write(wrapMllp(ackFrame('AA')));
        expect((await sending).ok).toBe(true);
        expect((await taken.dispatcher.onStop()).ok).toBe(true);
        const down = await startAgainst(await freePort());
        expect((await down.send()).ok).toBe(false);
        // Which also waits for a connect that is being tried now.
        expect((await down.dispatcher.onStop()).ok).toBe(true);

        const signals = added.mock.calls.flatMap(([, listener], i) =>
          (typeof listener === 'function' && listener.name === 'onHalt' ? [added.mock.contexts[i] as EventTarget] : []));
        expect(signals.length).toBeGreaterThanOrEqual(2);
        for (const signal of signals) expect(getEventListeners(signal, 'abort')).toEqual([]);
      } finally {
        added.mockRestore();
      }
    });

    it('ends a send that waits for its acknowledgement, and closes its connection', async () => {
      const { port, sockets, received } = await silentRemote();
      const { send, dispatcher: started } = await startAgainst(port, { ...LONG_WAIT, maxConnections: 1, responseTimeout: 20_000 });
      const sending = send();
      const behind = send();
      await vi.waitFor(() => { expect(received()).toBeGreaterThan(0); }, WAIT);
      const closed = new Promise<void>((resolve) => { sockets[0]?.once('close', () => { resolve(); }); });
      const once = received();

      await halt(started);

      expect((await Promise.all([sending, behind])).map((result) => result.ok)).toEqual([false, false]);
      await withTimeout(closed, NOT_WAITED_OUT_MS, 'Connection close');
      expect(received()).toBe(once);
      expect(sockets).toHaveLength(1);
    });

    it('closes a connection no send is using', async () => {
      const { port, sockets } = await silentRemote();
      const { send, dispatcher: started } = await startAgainst(port, LONG_WAIT);
      const sending = send();
      await vi.waitFor(() => { expect(sockets).toHaveLength(1); }, WAIT);
      sockets[0]?.write(wrapMllp(ackFrame('AA')));
      expect((await sending).ok).toBe(true);
      const closed = new Promise<void>((resolve) => { sockets[0]?.once('close', () => { resolve(); }); });

      await halt(started);

      await withTimeout(closed, NOT_WAITED_OUT_MS, 'Connection close');
    });

    it('sends nothing when it comes between the connection and the send', async () => {
      const { port, sockets, received } = await silentRemote();
      const { send, dispatcher: started } = await startAgainst(port, { ...LONG_WAIT, responseTimeout: 20_000 });
      const original = EventTarget.prototype.removeEventListener;
      const aborter = new AbortController();
      const spy = vi.spyOn(EventTarget.prototype, 'removeEventListener').mockImplementation(function (this: EventTarget, ...args: Parameters<EventTarget['removeEventListener']>): void {
        original.apply(this, args);
        // The send has its socket, and goes on a few microtasks from here.
        if (typeof args[1] === 'function' && args[1].name === 'onAbort') queueMicrotask(() => { aborter.abort(); });
      });
      try {
        const result = await withTimeout(send(aborter.signal), NOT_WAITED_OUT_MS, 'Send');
        expect(result.error?.message).toBe('Send aborted');
      } finally {
        spy.mockRestore();
      }
      await vi.waitFor(() => { expect(sockets[0]?.destroyed || sockets[0]?.readableEnded).toBe(true); }, WAIT);
      expect(received()).toBe(0);
      await halt(started);
    });

    it('ends a stop in progress, which leaves the next start alone', async () => {
      const port = await freePort();
      const { send, log, dispatcher: started } = await startAgainst(port, LONG_WAIT);
      const waiting = send();
      await vi.waitFor(() => { expect(outages(log)).toBe(1); }, WAIT);
      const stopped = started.onStop();
      const halted = started.onHalt();
      expect((await started.onStart()).ok).toBe(true);

      expect((await withTimeout(Promise.all([stopped, halted]), NOT_WAITED_OUT_MS, 'Stop and halt')).map((result) => result.ok)).toEqual([true, true]);
      expect((await waiting).ok).toBe(false);
      await listenOn(port);
      expect((await send()).ok).toBe(true);
    });
  });

  it('logs an outage again after a restart', async () => {
    const started = await startAgainst(await freePort());
    await refused(started, 1);
    expect((await started.dispatcher.onStop()).ok).toBe(true);
    expect((await started.dispatcher.onStart()).ok).toBe(true);
    await refused(started, 2);
  });
});

describe('CONN-DST-17: an answer in another charset than the destination is set to (#722)', () => {
  // No advice to change the charset: it is also what the destination sends in.
  const UNREAD = `The answer could not be read as it was sent: it is not valid in the connector's charset, ${makeConfig().charset}. Bytes that could not be read are U+FFFD.`;

  async function answering(code: string, text: string): Promise<{ readonly answers: () => Promise<Result<ConnectorResponse>>; readonly log: MockLogger }> {
    const server = net.createServer((socket) => {
      const parser = new MllpParser();
      socket.on('data', (chunk: Buffer) => {
        for (const _msg of parser.parse(chunk)) socket.write(wrapMllp(`${ackFrame(code)}|${text}`, 'latin1'));
      });
    });
    mockServer = { server, close: () => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }) };
    await new Promise<void>((resolve) => { server.listen(DEST_PORT, '127.0.0.1', resolve); });
    const log = makeMockLogger();
    const started = new TcpMllpDispatcher(makeConfig(), log.logger);
    dispatcher = started;
    await started.onStart();
    return { answers: () => started.send(makeMessage(), AbortSignal.timeout(5_000)), log };
  }

  it.each([
    ['AA', 'SENT'],
    ['AE', 'ERROR'],
  ])('%s still decides: %s, and the answer is flagged and logged without its content', async (code, status) => {
    const { answers, log } = await answering(code, 'Pati\u00ebnt');

    const result = await answers();

    expect(result.value).toMatchObject({ status, content: `${ackFrame(code)}|Pati\ufffdnt`, charsetError: UNREAD });
    expect(log.warnings).toEqual([{ obj: { channelId: makeMessage().channelId, messageId: 1, metaDataId: 1 }, msg: `${UNREAD} The answer is stored flagged with this (charsetError)` }]);
    expect(JSON.stringify(log.warnings)).not.toContain('Pati');
  });

  it('has no flag and no warning when every byte could be read', async () => {
    const { answers, log } = await answering('AA', 'Patient');

    expect((await answers()).value).toEqual({ status: 'SENT', content: `${ackFrame('AA')}|Patient` });
    expect(log.warnings).toEqual([]);
  });
});
