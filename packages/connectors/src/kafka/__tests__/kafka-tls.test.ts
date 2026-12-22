import type { AddressInfo } from 'node:net';
import { Admin } from '@platformatic/kafka';
import * as tls from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { allNamesAreLocal } from '../../__fixtures__/local-names.js';
import { CA_PEM, CERT_FOR, SERVER_KEY_PEM } from '../../__fixtures__/named-certs.js';
import { clientOptions, describeKafkaError } from '../kafka-client.js';

let server: tls.Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => {
    if (server === undefined) resolve();
    else server.close(() => { resolve(); });
  });
  server = undefined;
});

interface Met {
  readonly error: string;
  /** What each handshake that ended named; false when the client named none. */
  readonly named: ReadonlySet<string | false | null>;
}

/** What a broker with a certificate for db.example.test gets from a connection to it as `hosts`. It hangs up after the first request. */
async function connectTo(hosts: readonly string[], rejectUnauthorized = true): Promise<Met> {
  const named = new Set<string | false | null>();
  const broker = tls.createServer({ cert: CERT_FOR['db.example.test'], key: SERVER_KEY_PEM }, (socket) => {
    named.add(socket.servername);
    socket.on('error', () => undefined);
    socket.once('data', () => { socket.destroy(); });
  });
  server = broker;
  await new Promise<void>((resolve) => { broker.listen(0, '127.0.0.1', resolve); });
  const { port } = broker.address() as AddressInfo;
  const admin = new Admin({
    ...clientOptions({
      brokers: hosts.map((host) => `${host}:${String(port)}`).join(', '), clientId: 'test', tls: { ca: CA_PEM, rejectUnauthorized },
      saslMechanism: 'NONE', saslUsername: '', saslPassword: '',
    }),
    retries: 0,
  });
  const error = await admin.metadata({}).then(() => 'none', (err: unknown) => describeKafkaError(err).message);
  await admin.close();
  return { error, named };
}

// A broker on Java ends the handshake for a name with a dot at its end or a character that no host name has.
describe('the name a Kafka broker is given in the handshake (#601)', () => {
  it.each([
    ['its host name', ['db.example.test'], 'db.example.test', true],
    ['its host name when another broker is given by address', ['db.example.test', '127.0.0.1'], 'db.example.test', false],
    ['none when it has a dot at its end', ['db.example.test.'], false, true],
    ['none when it is no host name', ['lab_1.example.test'], false, false],
  ] as const)('is %s', async (_what, hosts, name, verify) => {
    using _names = allNamesAreLocal();
    expect([...(await connectTo(hosts, verify)).named]).toContain(name);
  });

  it('is left out for all when one of them cannot be named', async () => {
    using _names = allNamesAreLocal();
    expect([...(await connectTo(['db.example.test', 'lab_1.example.test'], false)).named]).toEqual([false]);
  });

  it('is left out, and the certificate is still checked against the host', async () => {
    using _names = allNamesAreLocal();
    expect((await connectTo(['lab_1.example.test'])).error).toContain("does not match certificate's altnames: Host: lab_1.example.test.");
  });
});
