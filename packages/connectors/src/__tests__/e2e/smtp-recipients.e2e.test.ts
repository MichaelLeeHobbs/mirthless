import * as net from 'node:net';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { CONTENT_TYPE } from '@galvanigraph/core-models';
import { ChannelReceiver, SmtpDispatcher, clearChannelRegistry, getChannelDispatcher } from '../../index.js';
import { deployChannel, teardownAll, type DeployedChannel } from './support/e2e-harness.js';

interface Taken { sender: string; readonly recipients: string[]; data: string }

/**
 * A mail server that refuses every recipient whose address starts with `gone`, as Postfix answers RCPT TO for a
 * mailbox that does not exist, quoting the address, and takes the email for the others. It offers PIPELINING, as
 * most servers do, so nodemailer sends the whole envelope at once. No library offers that without a download.
 * It refuses an email with `REFUSE` in it once it has all of it, as a content filter does.
 */
async function startRefusingSmtpServer(): Promise<{ readonly port: number; readonly taken: Taken[]; close(): void }> {
  const taken: Taken[] = [];
  const nothing = (): Taken => ({ sender: '', recipients: [], data: '' });
  const server = net.createServer((socket) => {
    let current = nothing();
    let inData = false;
    let buffer = '';
    socket.write('220 test ESMTP\r\n');
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      for (let end = buffer.indexOf('\r\n'); end !== -1; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (inData) {
          if (line === '.' && current.data.includes('REFUSE')) { inData = false; current = nothing(); socket.write('554 5.7.1 content refused\r\n'); }
          else if (line === '.') { inData = false; taken.push(current); current = nothing(); socket.write('250 2.0.0 queued\r\n'); } else current.data += `${line}\n`;
          continue;
        }
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO') socket.write('250-test\r\n250 PIPELINING\r\n');
        else if (verb === 'HELO') socket.write('250 test\r\n');
        else if (verb === 'MAIL') { current.sender = /<([^>]*)>/.exec(line)?.[1] ?? ''; socket.write('250 2.1.0 ok\r\n'); }
        else if (verb === 'RCPT') {
          const address = /<([^>]*)>/.exec(line)?.[1] ?? '';
          if (address.startsWith('gone')) socket.write(`550 5.1.1 <${address}>: Recipient address rejected: User unknown\r\n`);
          else { current.recipients.push(address); socket.write('250 2.1.5 ok\r\n'); }
        } else if (verb === 'DATA') {
          if (current.recipients.length === 0) socket.write('554 5.5.1 no valid recipients\r\n');
          else { inData = true; socket.write('354 go ahead\r\n'); }
        }
        else if (verb === 'QUIT') { socket.end('221 bye\r\n'); }
        else socket.write('250 ok\r\n');
      }
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as net.AddressInfo;
  return { port, taken, close: () => { server.close(); } };
}

let deployed: DeployedChannel[] = [];
let mailServer: Awaited<ReturnType<typeof startRefusingSmtpServer>> | null = null;

afterEach(async () => {
  await teardownAll(deployed);
  deployed = [];
  mailServer?.close();
  mailServer = null;
  clearChannelRegistry();
});

const mailTo = (to: string, bcc = '', from = 'engine@example.com'): SmtpDispatcher => new SmtpDispatcher({
  host: '127.0.0.1', port: mailServer?.port ?? 0, secure: false, requireTLS: false,
  from, to, cc: '', bcc,
  subject: 'Result', bodyTemplate: '${msg}', contentType: 'text/plain', attachContent: false,
});

async function deployMail(id: string, to: string, queueMode: 'NEVER' | 'ON_FAILURE' | 'ALWAYS', bcc?: string, from?: string, content = 'K+ 4.1'): Promise<DeployedChannel> {
  const CH = `00000000-0000-0000-0000-${id}`;
  const channel = await deployChannel({
    channelId: CH,
    dataType: 'RAW',
    source: new ChannelReceiver({ channelId: CH }),
    destinations: [{
      metaDataId: 1, name: 'Mail', queueMode, retryIntervalMs: 50,
      connector: mailTo(to, bcc, from),
    }],
  });
  deployed.push(channel);
  await getChannelDispatcher(CH)?.({ content, sourceMap: {} });
  return channel;
}

const statusOf = (channel: DeployedChannel): string | undefined => channel.store.connectorMessages.find((m) => m.metaDataId === 1)?.status;

describe('an SMTP destination whose mail server refuses one of two recipients (#414)', () => {
  it.each([
    ['sent at once, queuing on failure', 'smtppartly01', 'ON_FAILURE'],
    ['sent from the queue', 'smtppartly02', 'ALWAYS'],
  ] as const)('reads ERROR when %s, is not sent again, and keeps who got it', async (_how, id, queueMode) => {
    mailServer = await startRefusingSmtpServer();

    const channel = await deployMail(id, 'ward@example.com, gone@example.com', queueMode);
    await vi.waitFor(() => { expect(statusOf(channel)).toBe('ERROR'); }, { timeout: 10_000, interval: 10 });

    expect(channel.store.contentOf(1, 1, CONTENT_TYPE.RESPONSE)).toContain('accepted=ward@example.com, rejected=gone@example.com');
    const reason = channel.store.contentOf(1, 1, CONTENT_TYPE.ERROR) ?? '';
    expect(reason).toContain('refused 1 of 2 recipients');
    expect(reason).not.toContain('@');
    expect(mailServer.taken.map((mail) => mail.recipients)).toEqual([['ward@example.com']]);
  });

  it('names nobody in the error when the server refused every recipient, quoting the address in its reply', async () => {
    mailServer = await startRefusingSmtpServer();

    const channel = await deployMail('smtpnobody01', 'gone@example.com, gone2@example.com', 'NEVER');

    expect(statusOf(channel)).toBe('ERROR');
    expect(channel.store.contentOf(1, 1, CONTENT_TYPE.ERROR)).toBe('The mail server refused all 2 recipients; the response names each');
    expect(channel.store.contentOf(1, 1, CONTENT_TYPE.RESPONSE)).toContain('rejected=gone@example.com, gone2@example.com');
    expect(mailServer.taken).toEqual([]);
  });
});

describe('an SMTP destination with a recipient that cannot be read as an address (#822)', () => {
  const HOW = [
    ['sent at once, queuing on failure', 'smtpunread01', 'ON_FAILURE', 'ward@example.com, not-an-address'],
    ['sent from the queue', 'smtpunread02', 'ALWAYS', 'ward@example.com, not-an-address'],
    ['the next one has a name', 'smtpunread03', 'NEVER', 'not-an-address, Ward <ward@example.com>'],
  ] as const;

  it.each(HOW)('reads ERROR when %s, is not sent again, and keeps who got it', async (_how, id, queueMode, to) => {
    mailServer = await startRefusingSmtpServer();

    const channel = await deployMail(id, to, queueMode);
    await vi.waitFor(() => { expect(statusOf(channel)).toBe('ERROR'); }, { timeout: 10_000, interval: 10 });

    expect(channel.store.contentOf(1, 1, CONTENT_TYPE.RESPONSE)).toContain('accepted=ward@example.com, rejected=, unread=not-an-address');
    expect(channel.store.contentOf(1, 1, CONTENT_TYPE.ERROR)).toBe('1 of 2 recipients cannot be read as an address. The others got the email, so it is not sent again; the response names each');
    expect(mailServer.taken.map((mail) => mail.recipients)).toEqual([['ward@example.com']]);
  });

  it('sends nothing, and does not queue, when no recipient can be read', async () => {
    mailServer = await startRefusingSmtpServer();

    const channel = await deployMail('smtpunread04', 'ward at example.com', 'ON_FAILURE');

    expect(statusOf(channel)).toBe('ERROR');
    expect(channel.store.contentOf(1, 1, CONTENT_TYPE.ERROR)).toBe('No recipient can be read as an address, so nothing was sent; the response names each');
    expect(channel.store.contentOf(1, 1, CONTENT_TYPE.RESPONSE)).toContain('unread=ward at example.com');
    expect(mailServer.taken).toEqual([]);
  });

  it('does not read SENT when a second recipient stands beside the one it can read, with no comma', async () => {
    mailServer = await startRefusingSmtpServer();

    const channel = await deployMail('smtpunread05', 'ward@example.com, icu@example.com\nlab at example.com', 'NEVER');

    expect(statusOf(channel)).toBe('ERROR');
    expect(channel.store.contentOf(1, 1, CONTENT_TYPE.RESPONSE)).toContain('accepted=ward@example.com, rejected=, unread=icu@example.com\nlab at example.com');
    expect(mailServer.taken.map((mail) => mail.recipients)).toEqual([['ward@example.com']]);
  });

  it.each([
    ['names nobody else', 'smtpgroup001', '', 'The email has no recipient, so nothing was sent'],
    ['has a bcc that cannot be read', 'smtpgroup002', 'lab at example.com', 'No recipient can be read as an address, so nothing was sent; the response names each'],
  ])('sends nothing, and does not queue, when a group without members %s', async (_what, id, bcc, reason) => {
    mailServer = await startRefusingSmtpServer();

    const channel = await deployMail(id, 'undisclosed-recipients:;', 'ON_FAILURE', bcc);

    expect(statusOf(channel)).toBe('ERROR');
    expect(channel.store.contentOf(1, 1, CONTENT_TYPE.ERROR)).toBe(reason);
    expect(mailServer.taken).toEqual([]);
  });

  it('is SENT to a bcc beside a group without members, which stays in the header', async () => {
    mailServer = await startRefusingSmtpServer();

    const channel = await deployMail('smtpgroup003', 'undisclosed-recipients:;', 'NEVER', 'lab@example.com');

    expect(statusOf(channel)).toBe('SENT');
    expect(mailServer.taken.map((mail) => mail.recipients)).toEqual([['lab@example.com']]);
    expect(mailServer.taken[0]?.data).toMatch(/^To: "undisclosed-recipients":;$/m);
  });
});

describe('CONN-SMTP-02: the sender of an SMTP destination (#869)', () => {
  it.each([
    ['is no address', 'smtpsender01', 'lab at example.com'],
    ['is the empty sender of a bounce', 'smtpsender02', '<>'],
    ['has nothing before the @, as an empty variable leaves it', 'smtpsender05', '@example.com'],
    ['is two addresses', 'smtpsender03', 'lab@example.com, icu@example.com'],
  ])('sends nothing, and does not queue, when it %s', async (_what, id, from) => {
    mailServer = await startRefusingSmtpServer();

    const channel = await deployMail(id, 'ward@example.com', 'ON_FAILURE', '', from);

    expect(statusOf(channel)).toBe('ERROR');
    expect(channel.store.contentOf(1, 1, CONTENT_TYPE.ERROR)).toBe('The sender cannot be read as one address, so nothing was sent; the response names it');
    expect(channel.store.contentOf(1, 1, CONTENT_TYPE.RESPONSE)).toContain(`from=${from}`);
    expect(mailServer.taken).toEqual([]);
  });

  it('may have a name, which stays in the header', async () => {
    mailServer = await startRefusingSmtpServer();

    const channel = await deployMail('smtpsender04', 'ward@example.com', 'NEVER', '', 'The Lab <lab@example.com>');

    expect(statusOf(channel)).toBe('SENT');
    expect(mailServer.taken[0]?.sender).toBe('lab@example.com');
    expect(mailServer.taken[0]?.data).toMatch(/^From: The Lab <lab@example.com>$/m);
  });

  it('may have a name with an @ in it, which gets its quotes', async () => {
    mailServer = await startRefusingSmtpServer();

    const channel = await deployMail('smtpsender06', 'ward@example.com', 'NEVER', '', 'Lab @ Night <lab@example.com>');

    expect(statusOf(channel)).toBe('SENT');
    expect(mailServer.taken[0]?.sender).toBe('lab@example.com');
    expect(mailServer.taken[0]?.data).toMatch(/^From: "Lab @ Night" <lab@example.com>$/m);
  });
});

describe('CPI-DST-22: an SMTP destination whose mail server refuses the email itself (#768)', () => {
  const send = async (content: string): ReturnType<SmtpDispatcher['send']> => {
    const dispatcher = mailTo('ward@example.com');
    await dispatcher.onStart();
    return dispatcher.send({ channelId: 'c', messageId: 1, metaDataId: 1, content, dataType: 'RAW' }, AbortSignal.timeout(10_000));
  };

  it('gives the refusal of the content as its answer, with the words of the server only there (#978)', async () => {
    mailServer = await startRefusingSmtpServer();
    expect((await send('REFUSE')).value).toEqual({
      status: 'ERROR', content: '554 5.7.1 content refused', errorMessage: 'The mail server refused the email (554); the response has its answer',
    });
  });

  it.each([
    ['ward@example.com, gone@example.com', 'rejected=gone@example.com', 'The mail server refused 1 of 2 recipients'],
    [
      'ward@example.com, gone@example.com, gone2@example.com, not-an-address', 'rejected=gone@example.com, gone2@example.com, unread=not-an-address',
      '1 of 4 recipients cannot be read as an address, and the mail server refused 2',
    ],
  ])('says how many recipients it refused before the email, and names them only in the response (%s) (#978)', async (to, named, counted) => {
    mailServer = await startRefusingSmtpServer();
    const dispatcher = mailTo(to);
    await dispatcher.onStart();
    const sent = await dispatcher.send({ channelId: 'c', messageId: 1, metaDataId: 1, content: 'REFUSE', dataType: 'RAW' }, AbortSignal.timeout(10_000));
    expect(sent.value).toEqual({
      status: 'ERROR',
      content: `accepted=, ${named}, reply=554 5.7.1 content refused`,
      errorMessage: `${counted}. The server then refused the email itself (554), so nobody got it; the response names each`,
    });
    expect(mailServer.taken).toEqual([]);
  });

  it('is sent again from a queue after such a refusal, as after that of the email alone', async () => {
    mailServer = await startRefusingSmtpServer();
    const channel = await deployMail('smtprefuse01', 'ward@example.com, gone@example.com', 'ON_FAILURE', '', 'engine@example.com', 'REFUSE');
    expect(statusOf(channel)).toBe('QUEUED');
  });

  it('does not take a server that is not there for one that answered', async () => {
    mailServer = await startRefusingSmtpServer();
    mailServer.close();
    expect((await send('K+ 4.1')).ok).toBe(false);
  });
});
