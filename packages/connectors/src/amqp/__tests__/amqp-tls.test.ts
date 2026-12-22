import { generateKeyPairSync } from 'node:crypto';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { allNamesAreLocal } from '../../__fixtures__/local-names.js';
import { freePort } from '../../__fixtures__/free-port.js';
import { CA_PEM, CERT_FOR, CERT_FOR_ANOTHER_ADDRESS, SERVER_KEY_PEM } from '../../__fixtures__/named-certs.js';
import { TEST_CERT_PEM } from '../../__fixtures__/tls-certs.js';
import { createAmqpPublisher } from '../amqp-client.js';

const ANOTHER_KEY_PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

let server: net.Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => {
    if (server === undefined) resolve();
    else server.close(() => { resolve(); });
  });
  server = undefined;
});

interface Met {
  readonly error: string;
  /** The protocol header, after which a client sends its login. */
  readonly header: string;
  /** Undefined when the handshake did not end; false when the client named none. */
  readonly named: string | false | null | undefined;
}

/** What a broker with this certificate gets from a connection to `host`. It hangs up after the header. */
async function connectTo(host: string, cert: string, rejectUnauthorized = true): Promise<Met> {
  let header = '';
  let named: Met['named'];
  const broker = tls.createServer({ cert, key: SERVER_KEY_PEM }, (socket) => {
    named = socket.servername;
    socket.on('error', () => undefined);
    socket.once('data', (data) => {
      header = data.subarray(0, 4).toString('latin1');
      socket.end();
    });
  });
  server = broker;
  await new Promise<void>((resolve) => { broker.listen(0, '127.0.0.1', resolve); });
  const { port } = broker.address() as net.AddressInfo;
  const opened = createAmqpPublisher({ host, port, vhost: '/', username: 'u', password: 'p', tls: { ca: `${CA_PEM}\n${CERT_FOR_ANOTHER_ADDRESS}`, rejectUnauthorized } });
  const error = await opened.then(() => 'none', (err: unknown) => (err as Error).message);
  return { error, header, named };
}

describe('the name in the certificate of an AMQP broker (#583)', () => {
  it.each([
    ['a host name, which the handshake gives', 'localhost', 'localhost', 'localhost'],
    ['an address, which the handshake cannot give', '127.0.0.1', '127.0.0.1', false],
  ] as const)('is what the connector connects to, %s: it goes on to log in', async (_what, host, name, named) => {
    expect(await connectTo(host, CERT_FOR[name])).toMatchObject({ header: 'AMQP', named });
  });

  it.each([
    ['another host', 'localhost', CERT_FOR['db.example.test']],
    ['an address, and the host is given by name', 'localhost', CERT_FOR['127.0.0.1']],
    ['another address', '127.0.0.1', CERT_FOR_ANOTHER_ADDRESS],
    ['a host, and the host is given by address', '127.0.0.1', CERT_FOR['db.example.test']],
    ['localhost, and the host is given by address', '127.0.0.1', CERT_FOR.localhost],
  ] as const)('is %s: it sends nothing and says so', async (_what, host, cert) => {
    const { error, header } = await connectTo(host, cert);

    expect(error).toContain("does not match certificate's altnames");
    expect(header).toBe('');
  });

  it('is not looked at with verification off', async () => {
    expect(await connectTo('127.0.0.1', CERT_FOR['db.example.test'], false)).toMatchObject({ header: 'AMQP' });
  });
});

// A broker on Java ends the handshake for a name with a dot at its end or a character that no host name has.
describe('the name an AMQP broker is given in the handshake (#601)', () => {
  it('has no dot at its end', async () => {
    using _names = allNamesAreLocal();
    expect(await connectTo('db.example.test.', CERT_FOR['db.example.test'])).toMatchObject({ header: 'AMQP', named: 'db.example.test' });
  });

  it('is left out when it is no host name', async () => {
    using _names = allNamesAreLocal();
    expect(await connectTo('lab_1.example.test', CERT_FOR['db.example.test'], false)).toMatchObject({ header: 'AMQP', named: false });
  });

  it('is left out, and the certificate is still checked against the host', async () => {
    using _names = allNamesAreLocal();
    const { error, header } = await connectTo('lab_1.example.test', CERT_FOR['db.example.test']);
    expect(error).toContain("does not match certificate's altnames: Host: lab_1.example.test.");
    expect(header).toBe('');
  });

  it('is left out, and a broker that is not there is reported as before', async () => {
    using _names = allNamesAreLocal();
    const port = await freePort();
    await expect(createAmqpPublisher({ host: 'lab_1.example.test', port, vhost: '/', username: 'u', password: 'p', tls: {} })).rejects.toThrow('ECONNREFUSED');
  });

  it('is left out, and the next address of the host is tried when the first refuses', async () => {
    using _names = allNamesAreLocal([{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }]);
    expect(await connectTo('lab_1.example.test', CERT_FOR['db.example.test'], false)).toMatchObject({ header: 'AMQP', named: false });
  });

  it('is left out, and a client key that is not for its certificate opens no connection', async () => {
    using _names = allNamesAreLocal();
    const met: string[] = [];
    const broker = net.createServer((socket) => { socket.once('data', (data) => { met.push(data.toString()); socket.end(); }).once('error', () => undefined); });
    broker.on('connection', () => { met.push('connection'); });
    server = broker;
    await new Promise<void>((resolve) => { broker.listen(0, '127.0.0.1', resolve); });
    const { port } = broker.address() as net.AddressInfo;

    await expect(createAmqpPublisher({ host: 'lab_1.example.test', port, vhost: '/', username: 'u', password: 'p', tls: { cert: TEST_CERT_PEM, key: ANOTHER_KEY_PEM } })).rejects.toThrow('key values mismatch');

    // A connection that the connector had opened would be met before this one.
    await new Promise<void>((resolve) => { net.connect(port, 'lab_1.example.test').on('close', () => { resolve(); }).end('after'); });
    expect(met).toEqual(['connection', 'after']);
  });
});
