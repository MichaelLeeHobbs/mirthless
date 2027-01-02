// Which address a test connects to, by a partner on loopback. DNS is mocked (external boundary), and the address policy is
// narrowed to 10.0.0.0/8, so that the partner can be reached. The policy itself is tested in the engine package.

import * as net from 'node:net';
import * as tls from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CA_PEM, CERT_FOR, SERVER_KEY_PEM } from '../../../../connectors/src/__fixtures__/named-certs.js';

const HOST = 'partner.example.test';
const LOCAL = { address: '127.0.0.1', family: 4 };
const LOCAL_V6 = { address: '::1', family: 6 };
const REFUSED = { address: '10.0.0.1', family: 4 };

/** What a name leads to when it is first asked, and what it leads to after that. */
const names = vi.hoisted(() => ({ first: [] as readonly unknown[], later: [] as readonly unknown[] }));

vi.mock('node:dns/promises', () => ({ lookup: () => Promise.resolve(names.first) }));
vi.mock('node:dns', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:dns')>()),
  lookup: (_host: string, _options: unknown, done: (error: null, addresses: readonly unknown[]) => void) => { done(null, names.later); },
}));
vi.mock('@galvanigraph/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@galvanigraph/engine')>()),
  isReservedAddress: (address: string) => address.startsWith('10.'),
  isReservedHostname: (host: string) => host.startsWith('10.'),
}));
vi.mock('../../lib/db.js', () => ({ db: {} }));
vi.mock('../certificate.service.js', () => ({
  CertificateService: { getMaterialById: () => Promise.resolve({ ok: true, value: { certificatePem: CA_PEM, privateKeyPem: null }, error: null }) },
}));

const { ConnectionTestService } = await import('../connection-test.service.js');
const { DataSourceService } = await import('../data-source.service.js');

let partner: net.Server;
let met: number;

beforeEach(async () => {
  met = 0;
  Object.assign(names, { first: [LOCAL], later: [LOCAL] });
  partner = net.createServer((socket) => {
    met += 1;
    socket.on('error', () => undefined);
    socket.destroy();
  });
  await new Promise<void>((resolve) => { partner.listen(0, '127.0.0.1', resolve); });
});
afterEach(async () => {
  await new Promise<void>((resolve) => { partner.close(() => { resolve(); }); });
});

const port = (): number => (partner.address() as net.AddressInfo).port;
const database = { database: 'lab', username: 'u', password: 'p', query: 'SELECT 1' };
const sftp = { username: 'u', password: 'p', strictHostKey: false, remoteDirectory: '/in' };

interface Tested {
  readonly type: string;
  readonly mode: 'SOURCE' | 'DESTINATION';
  readonly settings: (host: string) => Readonly<Record<string, unknown>>;
}

const TYPES: readonly (readonly [string, Tested])[] = [
  ['a PostgreSQL database', { type: 'DATABASE', mode: 'DESTINATION', settings: (host) => ({ ...database, vendor: 'postgresql', host, port: port() }) }],
  ['a MySQL database', { type: 'DATABASE', mode: 'DESTINATION', settings: (host) => ({ ...database, vendor: 'mysql', host, port: port() }) }],
  ['a SQL Server database', { type: 'DATABASE', mode: 'DESTINATION', settings: (host) => ({ ...database, vendor: 'sqlserver', host, port: port() }) }],
  ['a mail server that sends', { type: 'SMTP', mode: 'DESTINATION', settings: (host) => ({ host, port: port(), secure: false, from: 'a@example.test', to: 'b@example.test' }) }],
  ['a mailbox', { type: 'EMAIL', mode: 'SOURCE', settings: (host) => ({ host, port: port(), username: 'u', password: 'p' }) }],
  ['an SFTP server', { type: 'SFTP', mode: 'DESTINATION', settings: (host) => ({ ...sftp, host, port: port() }) }],
  ['a Kafka broker', { type: 'KAFKA', mode: 'DESTINATION', settings: (host) => ({ brokers: `${host}:${String(port())}`, topic: 'adt' }) }],
  ['an AMQP broker', { type: 'AMQP', mode: 'DESTINATION', settings: (host) => ({ host, port: port(), exchange: 'hl7' }) }],
];

/** The message of the test, and of a refusal before it. */
async function test({ type, mode, settings }: Tested): Promise<string> {
  const { value, error } = await ConnectionTestService.testConnection(type, mode, settings(HOST));
  return value?.message ?? error?.message ?? '';
}

describe.each(TYPES)('a connection test of %s', (_what, tested) => {
  it('connects to the address that its name was checked for', async () => {
    await test(tested);

    expect(met).toBeGreaterThan(0);
  }, 15_000);

  it('connects to nothing when the name leads to a reserved address by then, and says why', async () => {
    names.later = [REFUSED];

    expect(await test(tested)).toContain(`${HOST} has a loopback or reserved address`);
    expect(met).toBe(0);
  }, 15_000);

  it('goes on to the next address of the name when the first does not answer', async () => {
    names.later = [LOCAL_V6, LOCAL];

    await test(tested);

    expect(met).toBeGreaterThan(0);
  }, 15_000);
});

describe.each(TYPES)('a connection test of %s with a name of which every address refuses', (_what, tested) => {
  it('says so', async () => {
    const settings = tested.settings(HOST);
    await new Promise<void>((resolve) => { partner.close(() => { resolve(); }); });
    Object.assign(names, { first: [LOCAL_V6, LOCAL], later: [LOCAL_V6, LOCAL] });

    expect(await test({ ...tested, settings: () => settings })).toContain('ECONNREFUSED');
  }, 15_000);
});

describe('a connection test of a mail server over TLS', () => {
  const settings = { secure: true, from: 'a@example.test', to: 'b@example.test', tls: { caCertId: '00000000-0000-4000-8000-0000000000ca' } };

  async function testWith(cert: string): Promise<{ readonly message: string; readonly named: unknown }> {
    let named: unknown;
    const server = tls.createServer({ cert, key: SERVER_KEY_PEM }, (socket) => {
      named = socket.servername;
      socket.on('error', () => undefined);
      socket.on('data', () => { socket.write('250 ok\r\n'); });
      socket.write('220 ready\r\n');
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const { value } = await ConnectionTestService.testConnection('SMTP', 'DESTINATION', { ...settings, host: 'db.example.test', port: (server.address() as net.AddressInfo).port });
    await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    return { message: value?.message ?? '', named };
  }

  it('gives the name of the server in the handshake', async () => {
    expect(await testWith(CERT_FOR['db.example.test'])).toMatchObject({ message: expect.stringContaining('SMTP server verified') as unknown, named: 'db.example.test' });
  });

  it('refuses a certificate for another server', async () => {
    expect((await testWith(CERT_FOR.localhost)).message).toContain("does not match certificate's altnames");
  });
});

describe.each(['postgres', 'mysql', 'sqlserver'] as const)('the test of a data source of type %s', (driver) => {
  const test = async (host = HOST): Promise<string> => {
    const { error } = await DataSourceService.testConnection({ driver, host, port: port(), database: 'lab', user: 'u', password: 'p', tls: false, serverPublicKey: '' });
    return error?.message ?? '';
  };

  it('connects to the address that its name was checked for', async () => {
    await test();

    expect(met).toBeGreaterThan(0);
  });

  it.each([
    ['is given as its address', '10.0.0.1', [LOCAL]],
    ['leads to one', HOST, [REFUSED]],
  ])('connects to nothing when a reserved server %s', async (_what, host, first) => {
    names.first = first;

    expect(await test(host)).toContain(`Connection to ${host} is blocked`);
    expect(met).toBe(0);
  });

  it('connects to nothing when the name leads to a reserved address by then', async () => {
    names.later = [REFUSED];

    expect(await test()).toContain(`${HOST} has a loopback or reserved address`);
    expect(met).toBe(0);
  });
});
