// How an EMAIL source protects its connection, by the real clients against a server with a certificate of a private CA (#823).

import { describe, it, expect, afterEach, vi } from 'vitest';
import { CA_PEM } from '../../__fixtures__/named-certs.js';
import { startImapServer, startPop3Server, type StarttlsServer } from '../../__fixtures__/starttls-server.js';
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

interface Protocol {
  readonly serve: (tls: Parameters<typeof startImapServer>[0]) => Promise<StarttlsServer>;
  readonly settings: Record<string, unknown>;
  /** A line with the password. */
  readonly login: RegExp;
}

const PROTOCOLS: Readonly<Record<string, Protocol>> = {
  IMAP: { serve: startImapServer, settings: {}, login: / (LOGIN|AUTHENTICATE) /i },
  POP3: { serve: (tls) => startPop3Server({ emails: [], ...tls }), settings: { protocol: 'POP3', postAction: 'DELETE' }, login: /^PASS / },
};

describe.each(Object.entries(PROTOCOLS))('the connection of an EMAIL source over %s', (_name, { serve, settings: ofProtocol, login }) => {
  /** Starts a source as the server builds it, with certificate ids swapped for PEM, and gives why it fails, if it does. */
  async function start(mailTls: Parameters<typeof startImapServer>[0], settings: Record<string, unknown>): Promise<{ readonly failure: () => string | undefined }> {
    server = await serve(mailTls);
    const created = createSourceConnector('EMAIL', { host: '127.0.0.1', port: server.port, secure: false, username: 'lab', password: 'secret', ...ofProtocol, ...settings });
    source = created;
    let failure: string | undefined;
    created.setHealthHandler?.((err) => { failure = err?.message; });
    created.setDispatcher(async () => { throw new Error('No email is on this server'); });
    await created.onDeploy();
    await created.onStart();
    return { failure: () => failure };
  }

  const logins = (): readonly boolean[] => (server?.heard ?? []).filter(({ line }) => login.test(line)).map(({ encrypted }) => encrypted);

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

describe('STARTTLS over POP3', () => {
  it('takes nothing for an answer that came before the handshake', async () => {
    const heard: string[] = [];
    server = await startPop3Server({
      emails: [],
      offersStarttls: true,
      instead: (line) => { heard.push(line); return line === 'STLS' ? '+OK begin\r\n+OK user\r\n+OK pass\r\n' : undefined; },
    });
    const created = createSourceConnector('EMAIL', { host: '127.0.0.1', port: server.port, secure: false, username: 'lab', password: 'secret', protocol: 'POP3', postAction: 'DELETE', tls: { ca: CA_PEM } });
    source = created;
    let failure: string | undefined;
    created.setHealthHandler?.((err) => { failure = err?.message; });
    created.setDispatcher(async () => { throw new Error('No email is on this server'); });
    await created.onStart();
    await vi.waitFor(() => { expect(failure).toMatch(/something it was not asked for/); }, UNIT_WAIT);
    expect(heard).toEqual(['CAPA', 'STLS']);
  });
});
