// A client that is given a lookup connects only to what it gives, and still checks the certificate against the host (D-701).

import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { Admin } from '@platformatic/kafka';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { freePort } from '../__fixtures__/free-port.js';
import { CA_PEM, CERT_FOR, SERVER_KEY_PEM } from '../__fixtures__/named-certs.js';
import { startSftpServer } from '../__fixtures__/sftp-server.js';
import { startSqlServerPartner } from '../__fixtures__/sqlserver-partner.js';
import { startTlsMysqlServer } from '../__fixtures__/tls-mysql-server.js';
import { testAmqpConnection } from '../amqp/amqp-client.js';
import { connectTo } from '../checked-socket.js';
import { createPool } from '../database/create-pool.js';
import type { PoolConfig } from '../database/connection-pool.js';
import type { DatabaseVendor } from '../database/database-vendor.js';
import { clientOptions, describeKafkaError } from '../kafka/kafka-client.js';
import { createSsh2SftpClient } from '../sftp/sftp-client.js';

const HOST = 'db.example.test';
const REFUSAL = 'is not for a test';

/** Every name is the local machine, on IPv6 first, where nothing listens. What `refused` names, a name or an address, is refused. */
const lookupBut = (...refused: readonly string[]): net.LookupFunction => (host, options, done) => {
  const found = net.isIP(host) === 0 ? [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }] : [{ address: host, family: net.isIP(host) }];
  setImmediate(() => {
    if (refused.includes(host)) done(new Error(`${host} ${REFUSAL}`), '', 0);
    else if (options.all) done(null, found);
    else done(null, found.at(-1)?.address ?? '', 4);
  });
};

const closes: (() => Promise<void>)[] = [];
const closedAfter = <T extends { readonly close: () => Promise<void> }>(server: T): T => {
  closes.push(() => server.close());
  return server;
};
const trusted = tls.getCACertificates();
beforeAll(() => { tls.setDefaultCACertificates([...trusted, CA_PEM]); });
afterAll(() => { tls.setDefaultCACertificates(trusted); });
afterEach(async () => { for (const close of closes.splice(0)) await close(); });

interface Listening {
  readonly port: number;
  readonly met: () => number;
  readonly named: () => string | false | null | undefined;
}

/** On loopback, with what it does with each socket. */
async function listen(server: net.Server): Promise<Listening> {
  const open = new Set<net.Socket>();
  let met = 0;
  let named: string | false | null | undefined;
  server.on('connection', (socket: net.Socket) => {
    met += 1;
    open.add(socket);
    socket.on('error', () => undefined);
  });
  server.on('secureConnection', (socket: tls.TLSSocket) => { named = socket.servername; });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  closes.push(() => new Promise((resolve) => {
    for (const socket of open) socket.destroy();
    server.close(() => { resolve(); });
  }));
  return { port: (server.address() as net.AddressInfo).port, met: () => met, named: () => named };
}

const textOf = (attempt: Promise<unknown>): Promise<string> => attempt.then(() => 'connected', (err: unknown) => (err as Error).message);

async function login(vendor: DatabaseVendor, config: Partial<PoolConfig> & Pick<PoolConfig, 'port' | 'lookup'>): Promise<string> {
  const pool = createPool(vendor);
  const created = await pool.create({
    host: HOST, database: 'lab', user: 'u', password: 'p', maxConnections: 1, idleTimeoutMs: 5_000, connectionTimeoutMs: 5_000, ...config,
  });
  await pool.destroy();
  return created.ok ? 'connected' : created.error.message;
}

/** A PostgreSQL server as far as its TLS, and no further. */
const postgresWith = (cert: string, named: (name: unknown) => void): net.Server => net.createServer((socket) => {
  socket.once('data', () => {
    socket.write('S');
    const secure = new tls.TLSSocket(socket, { isServer: true, cert, key: SERVER_KEY_PEM });
    secure.on('error', () => undefined);
    secure.once('data', () => {
      named(secure.servername);
      secure.destroy();
    });
  });
});

describe('a database client with a lookup of its own', () => {
  it('logs in to PostgreSQL with the name of the host in the handshake', async () => {
    const names: unknown[] = [];
    const { port } = await listen(postgresWith(CERT_FOR[HOST], (name) => { names.push(name); }));

    await login('postgresql', { port, tls: true, lookup: lookupBut() });

    expect(names).toEqual([HOST]);
  });

  it('does not log in to PostgreSQL with a certificate for another host', async () => {
    const names: unknown[] = [];
    const { port } = await listen(postgresWith(CERT_FOR.localhost, (name) => { names.push(name); }));

    expect(await login('postgresql', { port, tls: true, lookup: lookupBut() })).toContain("does not match certificate's altnames");
    expect(names).toEqual([]);
  });

  it.each([
    ['a name', HOST, CERT_FOR[HOST]],
    ['an address', '127.0.0.1', CERT_FOR['127.0.0.1']],
  ])('logs in to MySQL over TLS when the host is %s', async (_what, host, cert) => {
    const { port } = closedAfter(await startTlsMysqlServer(cert, SERVER_KEY_PEM));

    expect(await login('mysql', { host, port, tls: true, lookup: lookupBut() })).toBe('Access denied');
  });

  it('does not log in to MySQL with a certificate for another host', async () => {
    const { port, logins } = closedAfter(await startTlsMysqlServer(CERT_FOR.localhost, SERVER_KEY_PEM));

    expect(await login('mysql', { port, tls: true, lookup: lookupBut() })).toContain(`The certificate of the MySQL server is not for ${HOST}`);
    expect(logins()).toBe(0);
  });

  it.each(['postgresql', 'mysql', 'sqlserver'] as const)('connects to no %s server that the lookup refuses, and gives its reason', async (vendor) => {
    const { port, met } = await listen(net.createServer());

    expect(await login(vendor, { port, lookup: lookupBut(HOST) })).toContain(`${HOST} ${REFUSAL}`);
    expect(met()).toBe(0);
  });
});

describe('a host of which every address refuses', () => {
  it.each(['postgresql', 'mysql', 'sqlserver'] as const)('is named with the reason of each by %s', async (vendor) => {
    const port = await freePort();

    const said = await login(vendor, { port, lookup: lookupBut() });

    expect(said).toContain(`ECONNREFUSED ::1:${String(port)}`);
    expect(said).toContain(`ECONNREFUSED 127.0.0.1:${String(port)}`);
  });

  it.each([undefined, { ca: CA_PEM }])('is named with the reason of each by RabbitMQ with TLS %o', async (tlsOptions) => {
    const port = await freePort();

    const said = await textOf(testAmqpConnection({ host: HOST, port, vhost: '/', username: 'u', password: 'p', tls: tlsOptions, lookup: lookupBut() }, { queue: 'adt' }));

    expect(said).toBe(`connect ECONNREFUSED ::1:${String(port)}; connect ECONNREFUSED 127.0.0.1:${String(port)}`);
  });
});

describe('a SQL Server that sends the client on to another', () => {
  it.each(['replica.example.test', '127.0.0.1'])('is followed to %s', async (host) => {
    const second = closedAfter(await startSqlServerPartner());
    const first = closedAfter(await startSqlServerPartner({ host, port: second.port }));

    expect(await login('sqlserver', { port: first.port, lookup: lookupBut() })).toBe('connected');
    expect([first.logins(), second.logins()]).toEqual([1, 1]);
  });

  it.each(['replica.example.test', '127.0.0.1'])('is not followed to %s when the lookup refuses it, and the error says so', async (host) => {
    const second = closedAfter(await startSqlServerPartner());
    const first = closedAfter(await startSqlServerPartner({ host, port: second.port }));

    expect(await login('sqlserver', { port: first.port, lookup: lookupBut(host) })).toContain(`${host} ${REFUSAL}`);
    expect([first.logins(), second.logins()]).toEqual([1, 0]);
  });
});

describe('an AMQP client with a lookup of its own', () => {
  const amqp = (port: number, lookup: net.LookupFunction, host = HOST): Promise<string> =>
    textOf(testAmqpConnection({ host, port, vhost: '/', username: 'u', password: 'p', tls: { ca: CA_PEM }, lookup }, { queue: 'adt' }));

  it('gives the name of the host in the handshake', async () => {
    const { port, named } = await listen(tls.createServer({ cert: CERT_FOR[HOST], key: SERVER_KEY_PEM }, (socket) => { socket.once('data', () => { socket.end(); }); }));

    await amqp(port, lookupBut());

    expect(named()).toBe(HOST);
  });

  it.each([HOST, 'lab_1.example.test'])('refuses a certificate that is not for %s', async (host) => {
    const { port } = await listen(tls.createServer({ cert: CERT_FOR.localhost, key: SERVER_KEY_PEM }));

    expect(await amqp(port, lookupBut(), host)).toContain("does not match certificate's altnames");
  });

  it.each([HOST, 'lab_1.example.test'])('connects to nothing when the lookup refuses %s', async (host) => {
    const { port, met } = await listen(net.createServer());

    expect(await amqp(port, lookupBut(host), host)).toContain(`${host} ${REFUSAL}`);
    expect(met()).toBe(0);
  });
});

describe('a Kafka client with a lookup of its own', () => {
  /** Without the retries that Test Connection leaves to the client, 15 seconds of them for a broker that hangs up. */
  async function kafka(port: number, lookup: net.LookupFunction): Promise<string> {
    const admin = new Admin({
      ...clientOptions({ brokers: `${HOST}:${String(port)}`, clientId: 'test', tls: { ca: CA_PEM }, saslMechanism: 'NONE', saslUsername: '', saslPassword: '', lookup }),
      retries: 0,
    });
    const error = await admin.metadata({}).then(() => 'connected', (err: unknown) => describeKafkaError(err).message);
    await admin.close();
    return error;
  }

  it('gives the name of the broker in the handshake', async () => {
    const { port, named } = await listen(tls.createServer({ cert: CERT_FOR[HOST], key: SERVER_KEY_PEM }, (socket) => { socket.once('data', () => { socket.destroy(); }); }));

    await kafka(port, lookupBut());

    expect(named()).toBe(HOST);
  });

  it('refuses a certificate for another host', async () => {
    const { port } = await listen(tls.createServer({ cert: CERT_FOR.localhost, key: SERVER_KEY_PEM }));

    expect(await kafka(port, lookupBut())).toContain("does not match certificate's altnames");
  });

  it('connects to no broker that the lookup refuses, and gives its reason', async () => {
    const { port, met } = await listen(net.createServer());

    expect(await kafka(port, lookupBut(HOST))).toContain(`${HOST} ${REFUSAL}`);
    expect(met()).toBe(0);
  });
});

describe('an SFTP client with a lookup of its own', () => {
  it('says why of each address when all refuse', async () => {
    const port = await freePort();
    const client = createSsh2SftpClient({ host: HOST, port, username: 'u', password: 'p', strictHostKey: false, lookup: lookupBut() });

    expect(await textOf(client.connect())).toBe(`connect ECONNREFUSED ::1:${String(port)}; connect ECONNREFUSED 127.0.0.1:${String(port)}`);
    await client.end();
  });

  it('opens a session at an address of the host', async () => {
    const { options, close } = await startSftpServer('/in');
    closes.push(close);
    const client = createSsh2SftpClient({ ...options, host: HOST, lookup: lookupBut() });

    expect(await textOf(client.connect())).toBe('connected');
    await client.end();
  });
});

describe('a socket for a library that connects where a server sends it', () => {
  it('asks the lookup about an address too', async () => {
    const { port, met } = await listen(net.createServer());

    expect(await textOf(connectTo({ host: '127.0.0.1', port }, lookupBut('127.0.0.1'), { signal: new AbortController().signal }))).toBe(`127.0.0.1 ${REFUSAL}`);
    expect(met()).toBe(0);
  });

  it('says why of each address when all refuse, and keeps the code', async () => {
    const port = await freePort();

    await expect(connectTo({ host: HOST, port }, lookupBut(), { signal: new AbortController().signal })).rejects.toMatchObject({
      message: `connect ECONNREFUSED ::1:${String(port)}; connect ECONNREFUSED 127.0.0.1:${String(port)}`,
      code: 'ECONNREFUSED',
    });
  });

  it('waits for an address that is slower than Node would, when the next one refuses', async () => {
    const { port } = await listen(net.createServer());
    const slowFirst: net.LookupFunction = (_host, _options, done) => { done(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]); };
    // Node sees that the time of an attempt is up before it sees that the attempt has succeeded.
    const wait = (): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2 * net.getDefaultAutoSelectFamilyAttemptTimeout()); };
    const slowDown = (made: unknown): void => { (made as { readonly socket: net.Socket }).socket.once('connectionAttempt', () => { process.nextTick(wait); }); };
    subscribe('net.client.socket', slowDown);
    try {
      expect(await textOf(connectTo({ host: HOST, port }, slowFirst, { signal: new AbortController().signal, timeoutMs: 10_000 }).then((socket) => { socket.destroy(); }))).toBe('connected');
    } finally {
      unsubscribe('net.client.socket', slowDown);
    }
  });

  it('is given up when nobody waits for it any more', async () => {
    const never: net.LookupFunction = () => undefined;

    expect(await textOf(connectTo({ host: HOST, port: 9 }, never, { signal: AbortSignal.timeout(20) }))).toContain('timeout');
  });

  it('is not made when it was given up before', async () => {
    const { port, met } = await listen(net.createServer());

    expect(await textOf(connectTo({ host: HOST, port }, lookupBut(), { signal: AbortSignal.abort(new Error('left')) }))).toBe('left');
    expect(met()).toBe(0);
  });
});
