import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ConnectorMessage } from '../../base.js';
import {
  SmtpDispatcher,
  buildNodemailerOptions,
  type SmtpDispatcherConfig,
  type SmtpTransport,
  type SmtpMailOptions,
  type TransportFactory,
} from '../smtp-dispatcher.js';
import { substituteTemplate } from '../../message-template.js';

function makeConfig(overrides?: Partial<SmtpDispatcherConfig>): SmtpDispatcherConfig {
  return {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    requireTLS: false,
    auth: { user: 'test@example.com', pass: 'secret' },
    from: 'sender@example.com',
    to: 'recipient@example.com',
    cc: '',
    bcc: '',
    subject: 'Alert: ${channelId}',
    bodyTemplate: 'Message: ${msg}',
    contentType: 'text/plain',
    attachContent: false,
    ...overrides,
  };
}

function makeMessage(overrides?: Partial<ConnectorMessage>): ConnectorMessage {
  return {
    channelId: 'ch-1',
    messageId: 42,
    metaDataId: 1,
    content: 'HL7 message content',
    dataType: 'RAW',
    ...overrides,
  };
}

function makeSignal(aborted = false): AbortSignal {
  if (aborted) return AbortSignal.abort();
  return new AbortController().signal;
}

function makeMockTransport(overrides?: Partial<SmtpTransport>): SmtpTransport {
  return {
    sendMail: vi.fn(async () => ({
      messageId: '<test-id@example.com>',
      accepted: ['recipient@example.com'],
      rejected: [],
    })),
    close: vi.fn(),
    ...overrides,
  };
}

function makeFactory(transport: SmtpTransport): TransportFactory {
  return () => transport;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('substituteTemplate', () => {
  const msg = makeMessage();

  it('fills other ${name} references from the message variables, and never scans the content', () => {
    const withVars = { ...msg, variables: { subject: 'Report ACC1' } };
    expect(substituteTemplate('${subject}: ${msg}', 'body has ${subject} and $& in it', withVars))
      .toBe('Report ACC1: body has ${subject} and $& in it');
  });

  it('never expands a placeholder that arrives inside a variable value', () => {
    const withVars = { ...msg, variables: { note: 'see ${msg} and ${channelId}' } };
    expect(substituteTemplate('${note}', 'PHI body', withVars)).toBe('see ${msg} and ${channelId}');
  });

  it('refuses a variable with half of a surrogate pair, which would be sent as U+FFFD', () => {
    expect(() => substituteTemplate('Report ${name}', '', { ...msg, variables: { name: 'a\ud83d' } })).toThrow('half of a character (U+D83D)');
  });

  it('substitutes ${msg} with content', () => {
    expect(substituteTemplate('Body: ${msg}', 'hello', msg)).toBe('Body: hello');
  });

  it('substitutes ${messageId}', () => {
    expect(substituteTemplate('ID: ${messageId}', '', msg)).toBe('ID: 42');
  });

  it('substitutes ${channelId}', () => {
    expect(substituteTemplate('Ch: ${channelId}', '', msg)).toBe('Ch: ch-1');
  });

  it('substitutes ${metaDataId}', () => {
    expect(substituteTemplate('Meta: ${metaDataId}', '', msg)).toBe('Meta: 1');
  });

  it('handles multiple substitutions', () => {
    const tpl = '${channelId} - ${messageId}: ${msg}';
    expect(substituteTemplate(tpl, 'data', msg)).toBe('ch-1 - 42: data');
  });

  it('returns template unchanged when no placeholders', () => {
    expect(substituteTemplate('plain text', 'data', msg)).toBe('plain text');
  });
});

describe('SmtpDispatcher.onDeploy', () => {
  it('succeeds with valid config', async () => {
    const dispatcher = new SmtpDispatcher(makeConfig());
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(true);
  });

  it('fails when host is empty', async () => {
    const dispatcher = new SmtpDispatcher(makeConfig({ host: '' }));
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(false);
  });

  it('fails when from is empty', async () => {
    const dispatcher = new SmtpDispatcher(makeConfig({ from: '' }));
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(false);
  });

  it('fails when to is empty', async () => {
    const dispatcher = new SmtpDispatcher(makeConfig({ to: '' }));
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(false);
  });

  it('fails when port is out of range (0)', async () => {
    const dispatcher = new SmtpDispatcher(makeConfig({ port: 0 }));
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(false);
  });

  it('fails when port is out of range (70000)', async () => {
    const dispatcher = new SmtpDispatcher(makeConfig({ port: 70000 }));
    const result = await dispatcher.onDeploy();
    expect(result.ok).toBe(false);
  });
});

describe('SmtpDispatcher references to message variables', () => {
  it.each(['from', 'to', 'cc', 'bcc'])('sends nothing, now or later, when %s names a variable the message does not have', async (field) => {
    const transport = makeMockTransport();
    const dispatcher = new SmtpDispatcher(makeConfig({ [field]: 'a@example.com, ${doctor}' }), makeFactory(transport));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage({ variables: { doctor: null } }), makeSignal());

    expect(result.ok && result.value).toEqual({
      status: 'ERROR', content: '', final: true, errorMessage: 'The message has no value for ${doctor}, which decides where it goes; nothing was sent',
    });
    expect(transport.sendMail).not.toHaveBeenCalled();
  });

  it('fills addresses, and leaves a name it cannot fill in the subject and body as written', async () => {
    const transport = makeMockTransport();
    const dispatcher = new SmtpDispatcher(makeConfig({ to: '${doctor}', subject: 'For ${patient}', bodyTemplate: '${patient}: ${msg}' }), makeFactory(transport));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage({ variables: { doctor: 'd@example.com' } }), makeSignal());

    expect(result.ok && result.value.status).toBe('SENT');
    expect(transport.sendMail).toHaveBeenCalledWith(expect.objectContaining({
      to: ['d@example.com'], subject: 'For ${patient}', text: '${patient}: HL7 message content',
    }));
  });
});

describe('SmtpDispatcher lifecycle', () => {
  it('starts successfully', async () => {
    const dispatcher = new SmtpDispatcher(makeConfig());
    const result = await dispatcher.onStart();
    expect(result.ok).toBe(true);
  });

  it('stops successfully', async () => {
    const dispatcher = new SmtpDispatcher(makeConfig());
    await dispatcher.onStart();
    const result = await dispatcher.onStop();
    expect(result.ok).toBe(true);
  });

  it('halts successfully', async () => {
    const dispatcher = new SmtpDispatcher(makeConfig());
    await dispatcher.onStart();
    const result = await dispatcher.onHalt();
    expect(result.ok).toBe(true);
  });

  it('undeploys successfully', async () => {
    const dispatcher = new SmtpDispatcher(makeConfig());
    const result = await dispatcher.onUndeploy();
    expect(result.ok).toBe(true);
  });
});

describe('SmtpDispatcher.send', () => {
  it('sends email and returns SENT', async () => {
    const transport = makeMockTransport();
    const dispatcher = new SmtpDispatcher(makeConfig(), makeFactory(transport));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('SENT');
      expect(result.value.content).toContain('accepted=1');
    }
  });

  it('returns ERROR when every recipient is rejected (no silent loss)', async () => {
    const transport = makeMockTransport({
      sendMail: vi.fn(async () => ({
        messageId: '<test-id@example.com>',
        accepted: [],
        rejected: ['recipient@example.com'],
      })),
    });
    const dispatcher = new SmtpDispatcher(makeConfig(), makeFactory(transport));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('ERROR');
      expect(result.value.content).toContain('rejected');
    }
  });

  it('returns a final ERROR when some recipients are refused, naming them only in the response (#414)', async () => {
    const transport = makeMockTransport({
      sendMail: vi.fn(async () => ({
        messageId: '<test-id@example.com>',
        accepted: ['ward@example.com', 'lab@example.com'],
        rejected: ['gone@example.com'],
      })),
    });
    const dispatcher = new SmtpDispatcher(makeConfig(), makeFactory(transport));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());

    expect(result.ok && result.value).toEqual({
      status: 'ERROR',
      content: 'messageId=<test-id@example.com>, accepted=ward@example.com, lab@example.com, rejected=gone@example.com',
      errorMessage: 'The mail server refused 1 of 3 recipients. The others got the email, so it is not sent again; the response names each',
      final: true,
    });
  });

  it('leaves an email refused for every recipient open to a retry: nobody got it', async () => {
    const transport = makeMockTransport({
      sendMail: vi.fn(async () => ({ messageId: '<id>', accepted: [], rejected: ['a@example.com', 'b@example.com'] })),
    });
    const dispatcher = new SmtpDispatcher(makeConfig(), makeFactory(transport));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());

    expect(result.ok && result.value).toMatchObject({ status: 'ERROR', errorMessage: 'All recipients rejected' });
    expect(result.ok && result.value.final).toBeUndefined();
  });

  it('names nobody in the error when the mail server refused every recipient, as nodemailer reports it', async () => {
    const refused = Object.assign(new Error("Can't send mail - all recipients were rejected: 550 5.1.1 <gone@example.com>: User unknown"), {
      code: 'EENVELOPE', rejected: ['gone@example.com', 'left@example.com'],
    });
    const transport = makeMockTransport({ sendMail: vi.fn(async () => { throw refused; }) });
    const dispatcher = new SmtpDispatcher(makeConfig(), makeFactory(transport));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());

    expect(result.ok && result.value).toEqual({
      status: 'ERROR',
      content: 'accepted=, rejected=gone@example.com, left@example.com',
      errorMessage: 'The mail server refused all 2 recipients; the response names each',
    });
  });

  // With the real nodemailer, which refuses these before it connects.
  it.each([
    ['sender', { from: 'jos\u00e9@xn--.%.com' }],
    ['only recipient', { to: 'jos\u00e9@xn--.%.com' }],
  ])('does not try again with a %s that nodemailer never sends with', async (_what, address) => {
    const dispatcher = new SmtpDispatcher(makeConfig({ host: '127.0.0.1', port: 1, ...address }));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());

    expect(result.ok && result.value).toMatchObject({ status: 'ERROR', errorMessage: expect.stringContaining('nothing was sent'), final: true });
  });

  it('passes on another failure of the mail server as it came', async () => {
    const transport = makeMockTransport({ sendMail: vi.fn(async () => { throw Object.assign(new Error('Greeting never received'), { code: 'ETIMEDOUT' }); }) });
    const dispatcher = new SmtpDispatcher(makeConfig(), makeFactory(transport));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toContain('Greeting never received');
  });

  async function failingWith(props: Record<string, unknown>): Promise<Awaited<ReturnType<SmtpDispatcher['send']>>> {
    const transport = makeMockTransport({ sendMail: vi.fn(async () => { throw Object.assign(new Error('Message failed: 554 5.7.1 Refused'), props); }) });
    const dispatcher = new SmtpDispatcher(makeConfig(), makeFactory(transport));
    await dispatcher.onStart();
    return dispatcher.send(makeMessage(), makeSignal());
  }

  it.each([
    ['the email', { code: 'EMESSAGE', responseCode: 554, command: 'DATA', response: '554 no <ward@example.com>' }],
    ['the sender', { code: 'EENVELOPE', responseCode: 553, command: 'MAIL FROM', response: '553 no <ward@example.com>' }],
  ])('CPI-DST-22: gives a refusal of %s as the answer of the mail server, and its code only in the error (#768, #978)', async (what, props) => {
    const result = await failingWith(props);
    expect(result.ok && result.value).toEqual({
      status: 'ERROR', content: props.response, errorMessage: `The mail server refused ${what} (${String(props.responseCode)}); the response has its answer`,
    });
  });

  it.each([
    ['a failed login', { code: 'EAUTH', responseCode: 535, command: 'AUTH PLAIN' }],
    ['a login that the server wants first', { code: 'EENVELOPE', responseCode: 530, command: 'MAIL FROM' }],
    ['a server that is closing', { code: 'ECONNECTION', responseCode: 421, command: 'CONN' }],
    ['a server whose disk is full', { code: 'EMESSAGE', responseCode: 452, command: 'DATA' }],
    ['a refused greeting', { code: 'EPROTOCOL', responseCode: 554, command: 'CONN' }],
    ['a connection lost during the content', { code: 'ECONNECTION', command: 'DATA' }],
  ])('CPI-DST-22: does not take %s for an answer to the message (#768)', async (_what, props) => {
    expect((await failingWith(props)).ok).toBe(false);
  });

  it('calls sendMail with correct options for text/plain', async () => {
    const transport = makeMockTransport();
    const dispatcher = new SmtpDispatcher(makeConfig(), makeFactory(transport));
    await dispatcher.onStart();

    await dispatcher.send(makeMessage(), makeSignal());

    const sendMail = transport.sendMail as ReturnType<typeof vi.fn>;
    expect(sendMail).toHaveBeenCalledTimes(1);
    const opts = sendMail.mock.calls[0]?.[0] as SmtpMailOptions;
    expect(opts.from).toBe('sender@example.com');
    expect(opts.to).toEqual(['recipient@example.com']);
    expect(opts.subject).toBe('Alert: ch-1');
    expect(opts.text).toBe('Message: HL7 message content');
    expect(opts.html).toBeUndefined();
  });

  it('sends html email when contentType is text/html', async () => {
    const transport = makeMockTransport();
    const config = makeConfig({ contentType: 'text/html' });
    const dispatcher = new SmtpDispatcher(config, makeFactory(transport));
    await dispatcher.onStart();

    await dispatcher.send(makeMessage(), makeSignal());

    const sendMail = transport.sendMail as ReturnType<typeof vi.fn>;
    const opts = sendMail.mock.calls[0]?.[0] as SmtpMailOptions;
    expect(opts.html).toBe('Message: HL7 message content');
    expect(opts.text).toBeUndefined();
  });

  it('includes attachment when attachContent is true', async () => {
    const transport = makeMockTransport();
    const config = makeConfig({ attachContent: true });
    const dispatcher = new SmtpDispatcher(config, makeFactory(transport));
    await dispatcher.onStart();

    await dispatcher.send(makeMessage({ content: 'file data' }), makeSignal());

    const sendMail = transport.sendMail as ReturnType<typeof vi.fn>;
    const opts = sendMail.mock.calls[0]?.[0] as SmtpMailOptions;
    expect(opts.attachments).toHaveLength(1);
    expect(opts.attachments?.[0]?.content).toBe('file data');
  });

  it('omits the attachments key entirely when nothing is configured', async () => {
    const transport = makeMockTransport();
    const dispatcher = new SmtpDispatcher(makeConfig(), makeFactory(transport));
    await dispatcher.onStart();

    await dispatcher.send(makeMessage(), makeSignal());

    const sendMail = transport.sendMail as ReturnType<typeof vi.fn>;
    const opts = sendMail.mock.calls[0]?.[0] as SmtpMailOptions;
    expect(opts.attachments).toBeUndefined();
    expect('attachments' in opts).toBe(false);
  });

  it('sends a single configured attachment with substituted filename/content', async () => {
    const transport = makeMockTransport();
    const config = makeConfig({
      attachments: [{ filename: 'result-${messageId}.txt', content: 'body: ${msg}', mimeType: 'text/csv' }],
    });
    const dispatcher = new SmtpDispatcher(config, makeFactory(transport));
    await dispatcher.onStart();

    await dispatcher.send(makeMessage({ content: 'DATA', messageId: 7 }), makeSignal());

    const sendMail = transport.sendMail as ReturnType<typeof vi.fn>;
    const opts = sendMail.mock.calls[0]?.[0] as SmtpMailOptions;
    expect(opts.attachments).toHaveLength(1);
    expect(opts.attachments?.[0]).toEqual({
      filename: 'result-7.txt',
      content: 'body: DATA',
      contentType: 'text/csv',
    });
  });

  it('sends N configured attachments in order', async () => {
    const transport = makeMockTransport();
    const config = makeConfig({
      attachments: [
        { filename: 'a.txt', content: 'first' },
        { filename: 'b.txt', content: 'second', mimeType: 'application/json' },
        { filename: 'c-${channelId}.txt', content: 'third' },
      ],
    });
    const dispatcher = new SmtpDispatcher(config, makeFactory(transport));
    await dispatcher.onStart();

    await dispatcher.send(makeMessage(), makeSignal());

    const sendMail = transport.sendMail as ReturnType<typeof vi.fn>;
    const opts = sendMail.mock.calls[0]?.[0] as SmtpMailOptions;
    expect(opts.attachments).toHaveLength(3);
    expect(opts.attachments?.map((a) => a.filename)).toEqual(['a.txt', 'b.txt', 'c-ch-1.txt']);
    expect(opts.attachments?.[0]?.contentType).toBeUndefined();
    expect(opts.attachments?.[1]?.contentType).toBe('application/json');
  });

  it('prepends message.txt then appends configured attachments when attachContent is true', async () => {
    const transport = makeMockTransport();
    const config = makeConfig({
      attachContent: true,
      attachments: [{ filename: 'extra.txt', content: 'x' }],
    });
    const dispatcher = new SmtpDispatcher(config, makeFactory(transport));
    await dispatcher.onStart();

    await dispatcher.send(makeMessage({ content: 'PAYLOAD' }), makeSignal());

    const sendMail = transport.sendMail as ReturnType<typeof vi.fn>;
    const opts = sendMail.mock.calls[0]?.[0] as SmtpMailOptions;
    expect(opts.attachments).toHaveLength(2);
    expect(opts.attachments?.[0]).toEqual({ filename: 'message.txt', content: 'PAYLOAD' });
    expect(opts.attachments?.[1]?.filename).toBe('extra.txt');
  });

  it.each(['cc', 'bcc'] as const)('names a recipient in %s that cannot be read as an address, and one the server refused (#822)', async (field) => {
    const transport = makeMockTransport({
      sendMail: vi.fn(async () => ({ messageId: '<id>', accepted: ['recipient@example.com'], rejected: ['gone@example.com'] })),
    });
    const dispatcher = new SmtpDispatcher(makeConfig({ [field]: 'lab at example.com, gone@example.com' }), makeFactory(transport));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());

    expect(transport.sendMail).toHaveBeenCalledWith(expect.objectContaining({ [field]: ['gone@example.com'] }));
    expect(result.value).toEqual({
      status: 'ERROR',
      final: true,
      content: 'messageId=<id>, accepted=recipient@example.com, rejected=gone@example.com, unread=lab at example.com',
      errorMessage: '1 of 3 recipients cannot be read as an address, and the mail server refused 1. The others got the email, so it is not sent again; the response names each',
    });
  });

  it('is tried again when the server refused every recipient it was given, and names the one nobody could read (#822)', async () => {
    const refused = Object.assign(new Error('all recipients were rejected'), { code: 'EENVELOPE', rejected: ['gone@example.com'] });
    const transport = makeMockTransport({ sendMail: vi.fn(async () => { throw refused; }) });
    const dispatcher = new SmtpDispatcher(makeConfig({ to: 'gone@example.com, lab at example.com' }), makeFactory(transport));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());

    expect(result.value).toEqual({
      status: 'ERROR',
      content: 'accepted=, rejected=gone@example.com, unread=lab at example.com',
      errorMessage: 'The mail server refused all 1 recipients, and 1 more cannot be read as an address; the response names each',
    });
  });

  it('sends nothing and does not queue an email whose recipients are filled with nothing (#822)', async () => {
    const transport = makeMockTransport();
    const dispatcher = new SmtpDispatcher(makeConfig({ to: '${ward}' }), makeFactory(transport));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage({ variables: { ward: '' } }), makeSignal());

    expect(result.value).toMatchObject({ status: 'ERROR', final: true, errorMessage: 'The email has no recipient, so nothing was sent' });
    expect(transport.sendMail).not.toHaveBeenCalled();
  });

  it('includes cc and bcc when provided', async () => {
    const transport = makeMockTransport();
    const config = makeConfig({ cc: 'cc@test.com', bcc: 'bcc@test.com' });
    const dispatcher = new SmtpDispatcher(config, makeFactory(transport));
    await dispatcher.onStart();

    await dispatcher.send(makeMessage(), makeSignal());

    const sendMail = transport.sendMail as ReturnType<typeof vi.fn>;
    const opts = sendMail.mock.calls[0]?.[0] as SmtpMailOptions;
    expect(opts.cc).toEqual(['cc@test.com']);
    expect(opts.bcc).toEqual(['bcc@test.com']);
  });

  it('closes transport after send', async () => {
    const transport = makeMockTransport();
    const dispatcher = new SmtpDispatcher(makeConfig(), makeFactory(transport));
    await dispatcher.onStart();

    await dispatcher.send(makeMessage(), makeSignal());

    expect(transport.close).toHaveBeenCalledTimes(1);
  });

  it('closes transport even on send failure', async () => {
    const transport = makeMockTransport({
      sendMail: vi.fn(async () => { throw new Error('SMTP error'); }),
      close: vi.fn(),
    });
    const dispatcher = new SmtpDispatcher(makeConfig(), makeFactory(transport));
    await dispatcher.onStart();

    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(false);
    expect(transport.close).toHaveBeenCalledTimes(1);
  });

  it('fails when not started', async () => {
    const transport = makeMockTransport();
    const dispatcher = new SmtpDispatcher(makeConfig(), makeFactory(transport));
    const result = await dispatcher.send(makeMessage(), makeSignal());
    expect(result.ok).toBe(false);
  });

  it('returns an error (does not hang) when sendMail exceeds the timeout', async () => {
    vi.useFakeTimers();
    try {
      const transport = makeMockTransport({
        sendMail: vi.fn(() => new Promise<never>(() => { /* never resolves */ })),
        close: vi.fn(),
      });
      const dispatcher = new SmtpDispatcher(makeConfig(), makeFactory(transport));
      await dispatcher.onStart();

      const pending = dispatcher.send(makeMessage(), makeSignal());
      await vi.advanceTimersByTimeAsync(30_000);
      const result = await pending;

      expect(result.ok).toBe(false);
      expect(transport.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails when signal is aborted', async () => {
    const transport = makeMockTransport();
    const dispatcher = new SmtpDispatcher(makeConfig(), makeFactory(transport));
    await dispatcher.onStart();
    const result = await dispatcher.send(makeMessage(), makeSignal(true));
    expect(result.ok).toBe(false);
  });
});

describe('buildNodemailerOptions', () => {
  it('omits auth entirely when no credentials are configured', () => {
    const opts = buildNodemailerOptions(makeConfig({ requireTLS: true, auth: undefined }));
    expect(opts['auth']).toBeUndefined();
    expect(opts['requireTLS']).toBe(true);
  });

  it('omits auth when the username is empty (no empty auth object)', () => {
    const opts = buildNodemailerOptions(makeConfig({ auth: { user: '', pass: '' } }));
    expect(opts['auth']).toBeUndefined();
  });

  it('includes auth and forwards requireTLS when credentials are present', () => {
    const opts = buildNodemailerOptions(makeConfig({ requireTLS: true }));
    expect(opts['auth']).toEqual({ user: 'test@example.com', pass: 'secret' });
    expect(opts['requireTLS']).toBe(true);
  });
});
