// An SMTP destination and a mail server whose certificate a private CA signed, by the real nodemailer (#823).

import { describe, it, expect, afterEach } from 'vitest';
import { CA_PEM } from '../../__fixtures__/named-certs.js';
import { startSmtpServer, type StarttlsServer } from '../../__fixtures__/starttls-server.js';
import { createDestinationConnector } from '../../registry.js';
import type { ConnectorResponse } from '../../base.js';
import type { Result } from '@galvanigraph/core-util';

let server: StarttlsServer | null = null;

afterEach(async () => {
  await server?.close();
  server = null;
});

async function send(mailTls: Parameters<typeof startSmtpServer>[0], settings: Record<string, unknown>): Promise<Result<ConnectorResponse>> {
  server = await startSmtpServer(mailTls);
  const destination = createDestinationConnector('SMTP', {
    host: '127.0.0.1', port: server.port, authUser: 'lab', authPass: 'secret', from: 'lab@example.com', to: 'ward@example.com', ...settings,
  });
  await destination.onStart();
  return destination.send({ channelId: 'c', messageId: 1, metaDataId: 1, content: 'K+ 4.1', dataType: 'RAW' }, AbortSignal.timeout(20_000));
}

const saidIn = (encrypted: boolean): readonly string[] => (server?.heard ?? []).filter((said) => said.encrypted === encrypted).map(({ line }) => line);

describe('the connection of an SMTP destination', () => {
  it.each([
    ['STARTTLS', { offersStarttls: true }, { requireTLS: true }],
    ['TLS from the start', { implicitTls: true }, { secure: true }],
  ])('sends the password and the email inside %s when the CA is given', async (_how, mailTls, settings) => {
    const sent = await send(mailTls, { ...settings, tls: { ca: CA_PEM } });

    expect(sent.value).toMatchObject({ status: 'SENT' });
    expect(saidIn(true)).toEqual(expect.arrayContaining([expect.stringMatching(/^AUTH /), 'K+ 4.1']));
    expect(saidIn(false).filter((line) => /AUTH|K\+/.test(line))).toEqual([]);
  });

  it('sends neither the password nor the email when STARTTLS is required and the server does not offer it', async () => {
    const sent = await send({}, { requireTLS: true });

    expect(sent.error?.message).toMatch(/STARTTLS/);
    expect((server?.heard ?? []).filter(({ line }) => /AUTH|K\+/.test(line))).toEqual([]);
  });

  it('refuses a certificate of a CA it does not know, and never sends the password', async () => {
    const sent = await send({ offersStarttls: true }, {});

    expect(sent.error?.message).toMatch(/certificate/);
    expect((server?.heard ?? []).filter(({ line }) => /AUTH|K\+/.test(line))).toEqual([]);
  });
});
