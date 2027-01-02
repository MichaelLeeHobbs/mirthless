import { createRequire } from 'node:module';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { UNIT_WAIT } from '../../../../test-limits.js';
import { CA_PEM } from '../../../../connectors/src/__fixtures__/named-certs.js';
import { startSmtpServer } from '../../../../connectors/src/__fixtures__/starttls-server.js';

// The database is faked, not SettingsService: a faked getByKey hid that it masks smtp.auth_pass.
const mockReadSettings = vi.fn<(keys: readonly string[]) => Promise<readonly unknown[]>>();

vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('drizzle-orm')>()),
  inArray: (_column: unknown, values: unknown) => values,
}));

vi.mock('../../lib/db.js', () => {
  const db = { select: () => ({ from: () => ({ where: (keys: readonly string[]) => mockReadSettings(keys) }) }) };
  return { db, default: db };
});

const mockCertificate = vi.fn<(id: string) => Promise<unknown>>();
vi.mock('../certificate.service.js', () => ({ CertificateService: { getMaterialById: (id: string) => mockCertificate(id) } }));

vi.mock('../../lib/event-emitter.js', () => ({ emitEvent: vi.fn() }));

vi.mock('../../lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const { isRefused } = await import('@galvanigraph/connectors');
const { ServiceError } = await import('../../lib/service-error.js');
const { EmailService, setTransportFactory, resetTransportFactory } = await import('../email.service.js');

const SENT = { messageId: 'test-msg-id', rejected: [] };
const mockSendMail = vi.fn().mockResolvedValue(SENT);
const mockClose = vi.fn();

function makeMockTransport(): { sendMail: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> } {
  return { sendMail: mockSendMail, close: mockClose };
}

const mockTransportFactory = vi.fn().mockReturnValue(makeMockTransport());

const CA_ID = '0b5c1d1e-7c43-4a55-9f0e-1a2b3c4d5e6f';

function mockSmtpSettings(overrides?: Partial<Record<string, string | null>>): void {
  const defaults: Record<string, string> = {
    'smtp.host': 'smtp.example.com',
    'smtp.port': '587',
    'smtp.secure': 'false',
    'smtp.from': 'alerts@example.com',
    'smtp.auth_user': 'user@example.com',
    'smtp.auth_pass': 'secret123',
  };

  const values = { ...defaults, ...overrides };

  mockReadSettings.mockImplementation(async (keys) => keys.filter((key) => values[key] !== undefined).map((key) => ({ key, value: values[key] })));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSendMail.mockResolvedValue(SENT);
  mockTransportFactory.mockReturnValue(makeMockTransport());
  setTransportFactory(mockTransportFactory);
});

afterEach(() => {
  resetTransportFactory();
});

describe('EmailService', () => {
  describe('getSmtpConfig', () => {
    it('reads all its settings in one query, so a host and the password of another host never mix', async () => {
      mockSmtpSettings();

      const result = await EmailService.getSmtpConfig();

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.host).toBe('smtp.example.com');
      expect(result.value.port).toBe(587);
      expect(result.value.secure).toBe(false);
      expect(result.value.from).toBe('alerts@example.com');
      expect(result.value.authUser).toBe('user@example.com');
      expect(result.value.authPass).toBe('secret123');
      expect(result.value.requireTls).toBe(false);
      expect(mockReadSettings).toHaveBeenCalledTimes(1);
    });

    it('returns error when SMTP host is empty', async () => {
      mockSmtpSettings({ 'smtp.host': '' });

      const result = await EmailService.getSmtpConfig();

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toContain('SMTP host is not configured');
    });

    it('has the CA certificate that the setting names (#870)', async () => {
      mockCertificate.mockResolvedValue({ ok: true, value: { certificatePem: 'CA PEM', privateKeyPem: null }, error: null });
      mockSmtpSettings({ 'smtp.ca_cert_id': CA_ID });

      expect((await EmailService.getSmtpConfig()).value?.ca).toBe('CA PEM');
      expect(mockCertificate).toHaveBeenCalledExactlyOnceWith(CA_ID);
    });

    it.each([
      ['is gone', CA_ID, `Certificate ${CA_ID} not found`],
      ['is no certificate id', 'our-ca', 'this is not a certificate id'],
    ])('fails when the CA certificate %s, instead of trusting the public CAs (#870)', async (_what, id, reason) => {
      mockCertificate.mockResolvedValue({ ok: false, value: null, error: new ServiceError('NOT_FOUND', 'gone') });
      mockSmtpSettings({ 'smtp.ca_cert_id': id });

      const result = await EmailService.getSmtpConfig();

      expect(result.error?.message).toContain('The CA certificate in the email settings (smtp.ca_cert_id): ');
      expect(result.error?.message).toContain(reason);
    });

    it('returns error when host setting is missing', async () => {
      mockReadSettings.mockResolvedValue([]);

      const result = await EmailService.getSmtpConfig();

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toContain('SMTP host is not configured');
    });

    it('returns the read error when the settings cannot be read, instead of treating them as unset', async () => {
      mockReadSettings.mockRejectedValue(new Error('connection refused'));

      const result = await EmailService.getSmtpConfig();

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toBe('Failed to read the SMTP settings: connection refused');
    });

    it('defaults port to 587 when not set', async () => {
      mockSmtpSettings({ 'smtp.port': '' });

      const result = await EmailService.getSmtpConfig();

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.port).toBe(587);
    });

    it('parses require_tls as true', async () => {
      mockSmtpSettings({ 'smtp.require_tls': 'true' });

      const result = await EmailService.getSmtpConfig();

      expect(result).toMatchObject({ ok: true, value: { requireTls: true } });
    });

    it.each(['smtp.secure', 'smtp.require_tls'])('refuses a %s that is neither true nor false, instead of sending without TLS', async (key) => {
      mockSmtpSettings({ [key]: 'TRUE' });

      const result = await EmailService.getSmtpConfig();

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toBe(`${key} must be true or false`);
    });

    it('parses secure as true', async () => {
      mockSmtpSettings({ 'smtp.secure': 'true' });

      const result = await EmailService.getSmtpConfig();

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.secure).toBe(true);
    });
  });

  describe('sendMail', () => {
    it('returns success when SMTP is configured', async () => {
      mockSmtpSettings();

      const result = await EmailService.sendMail(
        ['admin@example.com'],
        'Test Alert',
        'Something went wrong.',
      );

      expect(result.ok).toBe(true);
    });

    it('passes correct options to transport', async () => {
      mockSmtpSettings();

      await EmailService.sendMail(
        ['admin@example.com', 'ops@example.com'],
        'Alert: Channel Down',
        'The channel has stopped processing.',
      );

      expect(mockSendMail).toHaveBeenCalledWith({
        from: 'alerts@example.com',
        to: ['admin@example.com', 'ops@example.com'],
        subject: 'Alert: Channel Down',
        text: 'The channel has stopped processing.',
      });
    });

    it('returns error when SMTP host is empty', async () => {
      mockSmtpSettings({ 'smtp.host': '' });

      const result = await EmailService.sendMail(
        ['admin@example.com'],
        'Test',
        'Body',
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toContain('SMTP config error');
    });

    it('returns error when settings are missing', async () => {
      mockReadSettings.mockResolvedValue([]);

      const result = await EmailService.sendMail(
        ['admin@example.com'],
        'Test',
        'Body',
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toContain('SMTP config error');
    });

    it('returns error when transport fails', async () => {
      mockSmtpSettings();
      mockSendMail.mockRejectedValueOnce(new Error('Connection refused'));

      const result = await EmailService.sendMail(
        ['admin@example.com'],
        'Test',
        'Body',
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toContain('Connection refused');
    });

    it.each([
      ['the mail server refuses the message for good', () => mockSendMail.mockRejectedValueOnce(Object.assign(new Error('554 refused as spam'), { responseCode: 554, command: 'DATA' })), true, '554 refused as spam'],
      ['the mail server is busy', () => mockSendMail.mockRejectedValueOnce(Object.assign(new Error('451 try again'), { responseCode: 451, command: 'DATA' })), false, '451'],
      ['some of the recipients were refused, since the others got it', () => mockSendMail.mockResolvedValueOnce({ messageId: 'x', rejected: ['left@example.com'] }), true, 'left@example.com'],
    ])('tells whether another try can help when %s (#336)', async (_when, answer, refused, text) => {
      mockSmtpSettings();
      answer();

      const result = await EmailService.sendMail(['admin@example.com', 'left@example.com'], 'Test', 'Body');

      expect(result.ok).toBe(false);
      expect(isRefused(result.error)).toBe(refused);
      expect(result.error?.message).toContain(text);
    });

    it('fails when a recipient cannot be read as an address, and sends to the others (#822)', async () => {
      mockSmtpSettings();

      const result = await EmailService.sendMail(['lab at example.com', 'Ops <ops@example.com>'], 'Test', 'Body');

      expect(mockSendMail.mock.calls[0]?.[0]).toMatchObject({ to: ['Ops <ops@example.com>'] });
      expect(isRefused(result.error)).toBe(true);
      expect(result.error?.message).toBe('These recipients cannot be read as an address: lab at example.com. The other recipients got the email, so it is not sent again');
    });

    it.each(['', 'alerts at example.com', 'a@example.com, b@example.com'])('sends nothing with the sender %j, and is tried again, as the setting may be fixed by then (#869)', async (from) => {
      mockSmtpSettings({ 'smtp.from': from });

      const result = await EmailService.sendMail(['ops@example.com'], 'Test', 'Body');

      expect(mockSendMail).not.toHaveBeenCalled();
      expect(isRefused(result.error)).toBe(false);
      expect(result.error?.message).toBe('SMTP config error: The From address in the email settings (smtp.from) must be one email address');
    });

    it('reads each recipient by itself, so a quote without its end does not take the next one with it (#822)', async () => {
      mockSmtpSettings();

      const result = await EmailService.sendMail(['"Lab <lab@example.com>', 'ops@example.com'], 'Test', 'Body');

      expect(mockSendMail.mock.calls[0]?.[0]).toMatchObject({ to: ['ops@example.com'] });
      expect(result.error?.message).toContain('cannot be read as an address: "Lab <lab@example.com>. The other');
    });

    it.each([
      ['no recipient can be read', ['lab at example.com'], 'These recipients cannot be read as an address: lab at example.com. Nothing was sent'],
      ['there is none', [], 'The email has no recipient. Nothing was sent'],
      ['one entry holds two recipients', ['ops@example.com lab@example.com'], 'These recipients cannot be read as an address: ops@example.com lab@example.com. Nothing was sent'],
    ])('sends nothing and is not tried again when %s (#822)', async (_when, to, reason) => {
      mockSmtpSettings();

      const result = await EmailService.sendMail(to, 'Test', 'Body');

      expect(mockSendMail).not.toHaveBeenCalled();
      expect(isRefused(result.error)).toBe(true);
      expect(result.error?.message).toBe(reason);
    });

    it('closes transport on success', async () => {
      mockSmtpSettings();

      await EmailService.sendMail(
        ['admin@example.com'],
        'Test',
        'Body',
      );

      expect(mockClose).toHaveBeenCalledTimes(1);
    });

    // A subject template can hold ${errorMessage}, which can hold PHI (#417).
    it('logs who an email went to, not its subject or its text', async () => {
      const logger = (await import('../../lib/logger.js')).default;
      mockSmtpSettings();

      await EmailService.sendMail(['admin@example.com'], 'MRN-8675309 was refused', 'PID|1||MRN-8675309');

      expect(vi.mocked(logger.info).mock.calls).toEqual([[{ to: ['admin@example.com'] }, 'Alert email sent']]);
    });

    it('closes transport on failure', async () => {
      mockSmtpSettings();
      mockSendMail.mockRejectedValueOnce(new Error('SMTP error'));

      await EmailService.sendMail(
        ['admin@example.com'],
        'Test',
        'Body',
      );

      expect(mockClose).toHaveBeenCalledTimes(1);
    });

    it('creates transport with correct config', async () => {
      mockSmtpSettings({ 'smtp.secure': 'true', 'smtp.port': '465' });

      await EmailService.sendMail(
        ['admin@example.com'],
        'Test',
        'Body',
      );

      expect(mockTransportFactory).toHaveBeenCalledWith({
        host: 'smtp.example.com',
        port: 465,
        secure: true,
        requireTls: false,
        from: 'alerts@example.com',
        authUser: 'user@example.com',
        authPass: 'secret123',
      });
    });
  });

  describe('default transport factory', () => {
    type CreateTransport = (opts: Record<string, unknown>) => unknown;
    const nodemailer = createRequire(import.meta.url)('nodemailer') as { createTransport: CreateTransport };
    const realSendMail = vi.fn().mockResolvedValue(SENT);
    const realClose = vi.fn();

    beforeEach(() => {
      resetTransportFactory();
      vi.spyOn(nodemailer, 'createTransport').mockReturnValue({ sendMail: realSendMail, close: realClose });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    /** What the transport hears of the recipients from, for any email. */
    const RECIPIENT_LOG = { logger: expect.any(Object) as unknown, transactionLog: true };

    function transportOptions(): Record<string, unknown> {
      const spy = vi.mocked(nodemailer.createTransport);
      expect(spy).toHaveBeenCalledTimes(1);
      return spy.mock.calls[0]![0];
    }

    it('hands nodemailer host, port, secure and auth when a user is set', async () => {
      mockSmtpSettings({ 'smtp.secure': 'true', 'smtp.port': '465' });

      const result = await EmailService.sendMail(['admin@example.com'], 'Subj', 'Body');

      expect(result.ok).toBe(true);
      expect(transportOptions()).toEqual({
        ...RECIPIENT_LOG,
        host: 'smtp.example.com',
        port: 465,
        secure: true,
        requireTLS: false,
        auth: { user: 'user@example.com', pass: 'secret123' },
      });
      expect(realSendMail).toHaveBeenCalledWith({
        from: 'alerts@example.com',
        to: ['admin@example.com'],
        subject: 'Subj',
        text: 'Body',
      });
      expect(realClose).toHaveBeenCalledTimes(1);
    });

    it('sends no auth to nodemailer when no user is set', async () => {
      mockSmtpSettings({ 'smtp.auth_user': '', 'smtp.auth_pass': 'ignored' });

      const result = await EmailService.sendMail(['admin@example.com'], 'Subj', 'Body');

      expect(result.ok).toBe(true);
      expect(transportOptions()).toEqual({
        ...RECIPIENT_LOG, host: 'smtp.example.com', port: 587, secure: false, requireTLS: false });
    });
  });

  describe('a mail server with a certificate of a private CA (#870)', () => {
    let server: Awaited<ReturnType<typeof startSmtpServer>>;

    beforeEach(async () => {
      resetTransportFactory();
      server = await startSmtpServer({ offersStarttls: true });
    });

    afterEach(() => server.close());

    const send = async (caCertId: string): ReturnType<typeof EmailService.sendMail> => {
      mockCertificate.mockResolvedValue({ ok: true, value: { certificatePem: CA_PEM, privateKeyPem: null }, error: null });
      mockSmtpSettings({ 'smtp.host': '127.0.0.1', 'smtp.port': String(server.port), 'smtp.ca_cert_id': caCertId });
      return EmailService.sendMail(['admin@example.com'], 'Subj', 'Queue is full');
    };

    it('gets the email, inside TLS, when the settings name that CA', async () => {
      expect(await send(CA_ID)).toMatchObject({ ok: true });
      expect(server.heard).toContainEqual({ line: 'Queue is full', encrypted: true });
    });

    it('gets neither the password nor the email when they do not', async () => {
      expect((await send('')).error?.message).toMatch(/certificate/);
      expect(server.heard.filter(({ line }) => /^(AUTH|MAIL|DATA)/.test(line))).toEqual([]);
    });
  });

  // A mail server that offers no STARTTLS, as one whose offer an attacker strips looks.
  describe('a server without STARTTLS', () => {
    let server: Server;
    const sockets = new Set<Socket>();
    let seen: string[];
    let silentAfter: string | null;

    function answer(socket: Socket, line: string): void {
      if (silentAfter !== null && seen.includes(silentAfter)) { seen.push(line); return; }
      seen.push(line);
      if (line.startsWith('EHLO')) socket.write('250-plain\r\n250 AUTH PLAIN LOGIN\r\n');
      else if (line.startsWith('AUTH')) socket.write('235 ok\r\n');
      else if (line === 'STARTTLS') socket.write('502 not supported\r\n');
      else if (line === 'DATA') socket.write('354 go\r\n');
      else if (line === 'QUIT') socket.end('221 bye\r\n');
      else if (/^(MAIL|RCPT|\.$)/.test(line)) socket.write('250 ok\r\n');
    }

    beforeEach(async () => {
      resetTransportFactory();
      seen = [];
      silentAfter = null;
      server = createServer((socket) => {
        sockets.add(socket);
        socket.on('error', () => { sockets.delete(socket); });
        socket.write('220 plain ESMTP\r\n');
        socket.on('data', (data) => {
          for (const line of data.toString('utf8').split('\r\n')) if (line !== '') answer(socket, line);
        });
      });
      await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    });

    afterEach(async () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    });

    function settings(requireTls: string): Record<string, string> {
      return { 'smtp.host': '127.0.0.1', 'smtp.port': String((server.address() as AddressInfo).port), 'smtp.require_tls': requireTls };
    }

    it('never gets the password or the message when require_tls is on', async () => {
      mockSmtpSettings(settings('true'));

      const result = await EmailService.sendMail(['admin@example.com'], 'Subj', 'Body');

      expect(result.ok).toBe(false);
      expect(seen[0]).toMatch(/^EHLO/);
      expect(seen.filter((line) => /^(AUTH|MAIL|DATA)/.test(line))).toEqual([]);
    });

    it('never gets the password, or the message, when the email signs in, even with require_tls off', async () => {
      mockSmtpSettings(settings('false'));

      const result = await EmailService.sendMail(['admin@example.com'], 'Subj', 'Body');

      expect(result.ok).toBe(false);
      expect(seen[0]).toMatch(/^EHLO/);
      expect(seen.filter((line) => /^(AUTH|MAIL|DATA)/.test(line))).toEqual([]);
    });

    it('is left when the caller ends the send, although it has the message and does not answer (#336)', async () => {
      mockSmtpSettings({ ...settings('false'), 'smtp.auth_user': '' });
      silentAfter = 'DATA';
      const end = new AbortController();
      const closed = new Promise<void>((resolve) => { server.once('connection', (socket) => { socket.once('close', () => { resolve(); }); }); });

      const sending = EmailService.sendMail(['admin@example.com'], 'Subj', 'Body', end.signal);
      await vi.waitFor(() => { expect(seen).toContain('.'); }, UNIT_WAIT);
      end.abort();

      expect((await sending).ok).toBe(false);
      await closed;
    });

    it('gets an email that does not sign in when require_tls is off', async () => {
      mockSmtpSettings({ ...settings('false'), 'smtp.auth_user': '' });

      const result = await EmailService.sendMail(['admin@example.com'], 'Subj', 'Body');

      expect(result.ok).toBe(true);
      expect(seen.some((line) => line.startsWith('AUTH'))).toBe(false);
      expect(seen).toContain('DATA');
    });
  });
});
