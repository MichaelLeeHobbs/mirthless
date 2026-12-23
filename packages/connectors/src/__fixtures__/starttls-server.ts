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

/** What a mail server answers to a line, with its line ends. A line it has no answer to is part of an email. */
type Answer = (line: string, offersStarttls: boolean) => string;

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
        if (reply !== '') socket.write(reply);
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
