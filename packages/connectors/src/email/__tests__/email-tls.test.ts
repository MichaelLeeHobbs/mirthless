// How an EMAIL source protects its connection, by the real imapflow against a server with a certificate of a private CA (#823).

import { describe, it, expect, afterEach, vi } from 'vitest';
import { CA_PEM } from '../../__fixtures__/named-certs.js';
import { startImapServer, type StarttlsServer } from '../../__fixtures__/starttls-server.js';
import { createSourceConnector } from '../../registry.js';
import type { SourceConnectorRuntime } from '../../base.js';
import { UNIT_WAIT } from '../../../../test-limits.js';

let server: StarttlsServer | null = null;
let source: SourceConnectorRuntime | null = null;

afterEach(async () => {
  await source?.onHalt();
  await server?.close();
  source = null;
  server = null;
});

/** Starts a source as the server builds it, with certificate ids swapped for PEM, and gives why it fails, if it does. */
async function start(mailTls: Parameters<typeof startImapServer>[0], settings: Record<string, unknown>): Promise<{ readonly failure: () => string | undefined }> {
  server = await startImapServer(mailTls);
  const created = createSourceConnector('EMAIL', { host: '127.0.0.1', port: server.port, secure: false, username: 'lab', password: 'secret', ...settings });
  source = created;
  let failure: string | undefined;
  created.setHealthHandler?.((err) => { failure = err?.message; });
  created.setDispatcher(async () => { throw new Error('No email is on this server'); });
  await created.onDeploy();
  await created.onStart();
  return { failure: () => failure };
}

const logins = (): readonly boolean[] => (server?.heard ?? []).filter(({ line }) => / (LOGIN|AUTHENTICATE) /i.test(line)).map(({ encrypted }) => encrypted);

describe('the connection of an EMAIL source', () => {
  it('signs in inside TLS when the server offers STARTTLS and its CA is given', async () => {
    await start({ offersStarttls: true }, { tls: { ca: CA_PEM } });
    await vi.waitFor(() => { expect(logins()).toEqual([true]); }, UNIT_WAIT);
  });

  it('refuses a certificate of a CA it does not know, and never sends the password', async () => {
    const { failure } = await start({ offersStarttls: true }, {});
    await vi.waitFor(() => { expect(failure()).toMatch(/certificate/); }, UNIT_WAIT);
    expect(logins()).toEqual([]);
  });

  it('never sends the password when STARTTLS is required and the server does not offer it', async () => {
    const { failure } = await start({}, { requireTLS: true });
    await vi.waitFor(() => { expect(failure()).toMatch(/STARTTLS/); }, UNIT_WAIT);
    expect(logins()).toEqual([]);
  });

  it.each([false, true])('signs in inside TLS from the start when secure is on and the CA is given (requireTLS %s)', async (requireTLS) => {
    await start({ implicitTls: true }, { secure: true, requireTLS, tls: { ca: CA_PEM } });
    await vi.waitFor(() => { expect(logins()).toEqual([true]); }, UNIT_WAIT);
  });

  it('signs in without TLS when the server does not offer STARTTLS and nothing requires it', async () => {
    await start({}, {});
    await vi.waitFor(() => { expect(logins()).toEqual([false]); }, UNIT_WAIT);
  });
});
