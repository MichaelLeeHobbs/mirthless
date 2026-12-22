import * as tls from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CA_PEM, CERT_FOR, SERVER_KEY_PEM } from '../../__fixtures__/named-certs.js';
import { TEST_CERT_PEM, TEST_KEY_PEM } from '../../__fixtures__/tls-certs.js';
import { startTlsMysqlServer, type TlsMysqlServer } from '../../__fixtures__/tls-mysql-server.js';
import { MysqlPool } from '../mysql-pool.js';

const trusted = tls.getCACertificates();
let server: TlsMysqlServer | undefined;

beforeAll(() => { tls.setDefaultCACertificates([...trusted, CA_PEM]); });
afterAll(() => { tls.setDefaultCACertificates(trusted); });
afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** The error of a login at `host`, at a server with this certificate, and how many logins that server saw. */
async function login(host: string, cert: string, key = SERVER_KEY_PEM): Promise<{ error: string | undefined; logins: number }> {
  server = await startTlsMysqlServer(cert, key);
  const pool = new MysqlPool();
  const result = await pool.create({
    host, port: server.port, database: 'partner', user: 'u', password: 'p', tls: true,
    maxConnections: 1, idleTimeoutMs: 5_000, connectionTimeoutMs: 5_000, statementTimeoutMs: 5_000,
  });
  await pool.destroy();
  return { error: result.ok ? undefined : result.error.message, logins: server.logins() };
}

describe('the name in the certificate of a MySQL server', () => {
  it.each([
    ['a host name', 'localhost', 'localhost'],
    ['an address', '127.0.0.1', '127.0.0.1'],
  ] as const)('is what the connector connects to, %s: it logs in', async (_what, host, name) => {
    expect(await login(host, CERT_FOR[name])).toEqual({ error: 'Access denied', logins: 1 });
  });

  it.each([
    ['another host', 'localhost', 'db.example.test'],
    ['an address, and the host is given by name', 'localhost', '127.0.0.1'],
    ['a host, and the host is given by address', '127.0.0.1', 'db.example.test'],
    ['localhost, and the host is given by address', '127.0.0.1', 'localhost'],
    ['no host at all', 'localhost', 'MySQL_Server_Generated'],
  ] as const)('is %s: it sends no login and says what to do', async (_what, host, name) => {
    const { error, logins } = await login(host, CERT_FOR[name]);

    expect(error).toContain(`The certificate of the MySQL server is not for ${host}`);
    expect(error).toContain(name);
    expect(error).toContain('Set host to a name the certificate has');
    expect(logins).toBe(0);
  });

  it('is not what the error is about when no trusted CA signed the certificate', async () => {
    expect(await login('127.0.0.1', TEST_CERT_PEM, TEST_KEY_PEM)).toEqual({ error: expect.stringContaining('self-signed certificate') as string, logins: 0 });
  });
});
