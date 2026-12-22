import type { AddressInfo } from 'node:net';
import * as tls from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { CA_PEM, CERT_FOR, CERT_FOR_ANOTHER_ADDRESS, SERVER_KEY_PEM } from '../../__fixtures__/named-certs.js';
import { createAmqpPublisher } from '../amqp-client.js';

let server: tls.Server | undefined;

afterEach(async () => {
  await new Promise((resolve) => { server?.close(resolve); });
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
  const { port } = broker.address() as AddressInfo;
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
