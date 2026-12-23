import { createServer, type AddressInfo, type Socket } from 'node:net';
import { TLSSocket } from 'node:tls';
import { CERT_FOR, SERVER_KEY_PEM } from './named-certs.js';

export interface StarttlsServer {
  readonly port: number;
  /** What the client said, and whether it said it inside TLS. */
  readonly heard: { readonly line: string; readonly encrypted: boolean }[];
  close(): Promise<void>;
}

interface MailTls {
  readonly offersStarttls?: boolean;
  readonly implicitTls?: boolean;
}

const inTls = (socket: Socket): TLSSocket => new TLSSocket(socket, { isServer: true, key: SERVER_KEY_PEM, cert: CERT_FOR['127.0.0.1'] });

/** What a mail server answers to a line, with its line ends, each character a byte. A line it has no answer to is part of an email. Null closes the connection. */
type Answer = (line: string, offersStarttls: boolean) => string | null;

/** A mail server on 127.0.0.1 whose certificate, for that address, the CA of `named-certs.ts` signed. */
async function startServer(greeting: string, starttls: RegExp, answer: Answer, { offersStarttls: offers = false, implicitTls = false }: MailTls): Promise<StarttlsServer> {
  const heard: { line: string; encrypted: boolean }[] = [];
  const open = new Set<Socket>();
  const serve = (socket: Socket, encrypted: boolean): void => {
    let rest = '';
    socket.on('error', () => undefined);
    socket.on('data', (data: Buffer) => {
      const lines = (rest + data.toString('latin1')).split('\r\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        heard.push({ line, encrypted });
        const upgrade = offers && !encrypted && starttls.test(line);
        const reply = answer(line, offers && !encrypted);
        if (reply === null) {
          socket.destroy();
          return;
        }
        if (reply !== '') socket.write(reply, 'latin1');
        if (!upgrade) continue;
        socket.removeAllListeners('data');
        serve(inTls(socket), true);
        return;
      }
    });
  };
  const server = createServer((socket) => {
    open.add(socket);
    socket.on('close', () => { open.delete(socket); });
    const talk = implicitTls ? inTls(socket) : socket;
    serve(talk, implicitTls);
    talk.write(greeting);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    port: (server.address() as AddressInfo).port,
    heard,
    close: async () => {
      for (const socket of open) socket.destroy();
      await new Promise((resolve) => { server.close(resolve); });
    },
  };
}

export function startImapServer(tls: MailTls): Promise<StarttlsServer> {
  return startServer('* OK ready\r\n', /^\S+ STARTTLS$/i, (line, offers) => {
    const [tag = '', name = ''] = line.split(' ');
    const capability = name.toUpperCase() === 'CAPABILITY' ? `* CAPABILITY IMAP4rev1 NAMESPACE${offers ? ' STARTTLS' : ''}\r\n` : '';
    return `${capability}${tag} OK done\r\n`;
  }, tls);
}

export function startSmtpServer(tls: MailTls): Promise<StarttlsServer> {
  return startServer('220 test ESMTP\r\n', /^STARTTLS$/i, (line, offers) => {
    if (/^EHLO /i.test(line)) return `250-test\r\n250${offers ? '-STARTTLS\r\n250' : ''} AUTH PLAIN\r\n`;
    if (/^STARTTLS$/i.test(line)) return offers ? '220 go ahead\r\n' : '502 not supported\r\n';
    if (/^AUTH /i.test(line)) return '235 ok\r\n';
    if (/^(MAIL|RCPT) /i.test(line) || line === '.') return '250 ok\r\n';
    if (line === 'DATA') return '354 go ahead\r\n';
    return line === 'QUIT' ? '221 bye\r\n' : '';
  }, tls);
}

export interface Pop3Server extends StarttlsServer {
  /** Ids of the emails that are in the mailbox. */
  left(): readonly string[];
  /** New emails, behind the others. */
  deliver(emails: Pop3Mailbox['emails']): void;
  /** As another client of the mailbox removes every email. */
  empty(): void;
  /** How many the session open now has asked to remove. */
  marked(): number;
  /** How many clients have signed in. */
  sessions(): number;
}

interface Pop3Mailbox extends MailTls {
  /** Id and content. Each character is a byte. */
  readonly emails: readonly (readonly [id: string, content: string])[];
  /** Another answer to a line than the server's own, null to close the connection, or undefined for its own. */
  readonly instead?: (line: string) => string | null | undefined;
}

/** For one client at a time, whose password is `secret`. As a real one does, it removes emails only at QUIT. */
export async function startPop3Server({ emails, instead, ...tls }: Pop3Mailbox): Promise<Pop3Server> {
  let mailbox = [...emails];
  let marked = new Set<number>();
  let sessions = 0;
  const lines = (body: string): string => `+OK\r\n${body.replace(/^\.|(?<=\r\n)\./g, '..')}.\r\n`;
  const own: Record<string, (argument: string, offers: boolean) => string> = {
    CAPA: (_argument, offers) => lines(`UIDL\r\nTOP\r\n${offers ? 'STLS\r\n' : ''}`),
    STLS: (_argument, offers) => (offers ? '+OK begin\r\n' : '-ERR not supported\r\n'),
    USER: () => '+OK\r\n',
    PASS: (password) => {
      if (password !== 'secret') return '-ERR [AUTH] invalid login\r\n';
      marked = new Set();
      sessions += 1;
      return '+OK\r\n';
    },
    UIDL: () => lines(mailbox.map(([id], i) => `${String(i + 1)} ${id}\r\n`).join('')),
    TOP: (argument) => lines(`${(mailbox[Number(argument.split(' ')[0]) - 1]?.[1] ?? '').split('\r\n\r\n')[0] ?? ''}\r\n\r\n`),
    RETR: (number) => lines(mailbox[Number(number) - 1]?.[1] ?? ''),
    DELE: (number) => { marked.add(Number(number)); return '+OK\r\n'; },
    QUIT: () => { mailbox = mailbox.filter((_email, i) => !marked.has(i + 1)); marked = new Set(); return '+OK\r\n'; },
  };
  const server = await startServer('+OK ready\r\n', /^STLS$/i, (line, offers) => {
    const other = instead?.(line);
    if (other !== undefined) return other;
    const [, name = '', argument = ''] = /^(\S+) ?(.*)$/.exec(line) ?? [];
    return own[name]?.(argument, offers) ?? '-ERR unknown command\r\n';
  }, tls);
  return { ...server, left: () => mailbox.map(([id]) => id), deliver: (more) => { mailbox.push(...more); }, empty: () => { mailbox = []; }, marked: () => marked.size, sessions: () => sessions };
}
