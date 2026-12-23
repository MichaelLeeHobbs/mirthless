// POP3 (RFC 1939) with STLS (RFC 2595): one session, from the sign-in to QUIT.

import { constants } from 'node:buffer';
import { connect as connectTcp, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { serverName } from '../tls.js';
import type { MailServerOptions } from './mail-server.js';

/** The server answered -ERR, or sent an email without content. After any other error it is open what the server did, and the connection is of no more use. */
export class Pop3Refusal extends Error {}

export interface ListedEmail {
  /** Of this session only. */
  readonly number: number;
  /** The server's own id of the email (UIDL), the same in every session. Two copies of one email may share it. */
  readonly id: string;
}

export interface Pop3Client {
  /** Connects and signs in. The server keeps other clients out of the mailbox until the session ends. */
  connect(): Promise<void>;
  list(): Promise<readonly ListedEmail[]>;
  /** The header of an email, or the whole of it from a server that sends no header alone. */
  readHead(number: number): Promise<Buffer>;
  read(number: number): Promise<Buffer>;
  /** Removes nothing before {@link quit}: a session that ends without it leaves every email there. */
  markDeleted(number: number): Promise<void>;
  /** Removes what was marked. Rejects with a {@link Pop3Refusal} when the server did not remove all of it. */
  quit(): Promise<void>;
  /** Closes the connection without a word to the server. */
  destroy(): void;
}

const MAX_STATUS_BYTES = 8_192;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const DOT = 0x2e;
const END = Buffer.from('\r\n.\r\n');
const EMPTY_END = Buffer.from('.\r\n');

interface Waiting {
  readonly multiline: boolean;
  readonly resolve: (reply: Buffer) => void;
  readonly reject: (err: Error) => void;
  status: string | null;
  chunks: Buffer[];
  bytes: number;
  /** The last bytes that came, as many as {@link END} has. */
  tail: Buffer;
}

/** Without the end mark, and without the dot that the server puts before each line that begins with one. */
function unstuffed(chunks: readonly Buffer[], bytes: number): Buffer {
  const body = Buffer.concat(chunks, bytes).subarray(0, bytes - EMPTY_END.length);
  let to = 0;
  let lineStarts = true;
  let last = 0;
  // By the byte: a call for each line stops the server for seconds on an email of nothing but line ends.
  for (const byte of body) {
    if (!lineStarts || byte !== DOT) body[to++] = byte;
    lineStarts = byte === LINE_FEED && last === CARRIAGE_RETURN;
    last = byte;
  }
  return body.subarray(0, to);
}

/** One command at a time, and its answer. */
class Pop3Connection {
  private waiting: Waiting | null = null;
  private lost: Error | null = null;
  private readonly onData = (chunk: Buffer): void => { this.take(chunk); };

  constructor(private socket: Socket) {
    this.listen(socket);
  }

  greeting(): Promise<Buffer> {
    return this.answer(false, () => undefined);
  }

  command(line: string, multiline = false): Promise<Buffer> {
    // A line break in a setting would be a command of its own.
    if (/[\r\n]/.test(line)) return Promise.reject(new Error('The username and the password of a POP3 mailbox cannot have a line break'));
    return this.answer(multiline, () => { this.socket.write(`${line}\r\n`); });
  }

  async upgrade({ host, ca }: MailServerOptions): Promise<void> {
    const plain = this.socket;
    plain.off('data', this.onData);
    const secured = connectTls({ socket: plain, host, ...serverName(host), ...(ca ? { ca } : {}) });
    this.socket = secured;
    this.listen(secured);
    await new Promise<void>((resolve, reject) => {
      secured.once('secureConnect', resolve);
      secured.once('error', reject);
      secured.once('close', () => { reject(new Error('The POP3 server closed the connection during the TLS handshake')); });
    });
  }

  close(): void {
    this.lose(new Error('The POP3 connection was closed'));
  }

  private listen(socket: Socket): void {
    socket.on('data', this.onData);
    socket.on('error', (err) => { this.lose(err); });
    socket.on('close', () => { this.lose(new Error('The POP3 server closed the connection')); });
  }

  private answer(multiline: boolean, ask: () => void): Promise<Buffer> {
    if (this.lost !== null) return Promise.reject(this.lost);
    if (this.waiting !== null) return Promise.reject(new Error('A POP3 command was sent before the answer to the last one'));
    return new Promise((resolve, reject) => {
      this.waiting = { multiline, resolve, reject, status: null, chunks: [], bytes: 0, tail: Buffer.alloc(0) };
      ask();
    });
  }

  private lose(why: Error): void {
    this.lost ??= why;
    this.socket.destroy();
    const { waiting } = this;
    this.waiting = null;
    waiting?.reject(this.lost);
  }

  private take(chunk: Buffer): void {
    const { waiting } = this;
    if (waiting === null) {
      this.lose(new Error('The POP3 server sent something it was not asked for'));
      return;
    }
    const rest = waiting.status === null ? this.takeStatus(waiting, chunk) : chunk;
    if (rest !== null) this.takeBody(waiting, rest);
  }

  /** What came behind the first line, or null when that line is not whole yet, or ends the answer. */
  private takeStatus(waiting: Waiting, chunk: Buffer): Buffer | null {
    waiting.chunks.push(chunk);
    const came = Buffer.concat(waiting.chunks);
    const end = came.indexOf(LINE_FEED);
    if (end === -1 && came.length <= MAX_STATUS_BYTES) return null;
    const status = came.toString('utf8', 0, Math.min(end === -1 ? MAX_STATUS_BYTES : end, MAX_STATUS_BYTES)).trimEnd();
    if (end !== -1 && /^-ERR\b/i.test(status)) {
      this.waiting = null;
      waiting.reject(new Pop3Refusal(status.slice('-ERR'.length).trim() || 'no reason given'));
      return null;
    }
    if (end === -1 || !/^\+OK\b/i.test(status)) {
      this.lose(new Error('The server does not answer as a POP3 server'));
      return null;
    }
    waiting.status = status;
    waiting.chunks = [];
    return came.subarray(end + 1);
  }

  private takeBody(waiting: Waiting, chunk: Buffer): void {
    waiting.chunks.push(chunk);
    waiting.bytes += chunk.length;
    if (!waiting.multiline) {
      // After STLS too: what comes before the handshake would be read as if it had come inside TLS.
      if (waiting.bytes > 0) this.lose(new Error('The POP3 server sent something it was not asked for'));
      this.waiting = null;
      waiting.resolve(Buffer.alloc(0));
      return;
    }
    // The longest text there can be: a larger email could not become a message.
    if (waiting.bytes > constants.MAX_STRING_LENGTH) {
      this.lose(new Error('The email is larger than 512 MB'));
      return;
    }
    waiting.tail = Buffer.concat([waiting.tail, chunk.subarray(-END.length)]).subarray(-END.length);
    if (!waiting.tail.equals(END) && !(waiting.bytes === EMPTY_END.length && waiting.tail.equals(EMPTY_END))) return;
    this.waiting = null;
    waiting.resolve(unstuffed(waiting.chunks, waiting.bytes));
  }
}

const linesOf = (body: Buffer): readonly string[] => body.toString('utf8').split('\r\n').filter((line) => line !== '');

/** A refusal with what was asked for, never the command, and without the `secret` that a server may repeat. */
async function asked<T>(what: string, answer: Promise<T>, secret = ''): Promise<T> {
  try {
    return await answer;
  } catch (err) {
    if (!(err instanceof Pop3Refusal)) throw err;
    const said = secret === '' ? err.message : err.message.replaceAll(secret, '[password]');
    throw new Pop3Refusal(`The POP3 server refused ${what}: ${said}`);
  }
}

/** A server that does not know CAPA offers no STLS. */
async function offersStls(connection: Pop3Connection): Promise<boolean> {
  try {
    return linesOf(await connection.command('CAPA', true)).some((line) => line.trim().toUpperCase() === 'STLS');
  } catch (err) {
    if (err instanceof Pop3Refusal) return false;
    throw err;
  }
}

async function secureIfAsked(connection: Pop3Connection, options: MailServerOptions): Promise<void> {
  if (options.secure || !(options.requireTLS || await offersStls(connection))) return;
  await asked('STARTTLS (STLS)', connection.command('STLS'));
  await connection.upgrade(options);
}

function toListed(line: string): ListedEmail {
  const [, number, id] = /^(\d+)\s+(\S+)\s*$/.exec(line) ?? [];
  if (number === undefined || id === undefined) throw new Error('The POP3 server lists an email without its number or its id');
  return { number: Number(number), id };
}

function open({ host, port, secure, ca }: MailServerOptions): Socket {
  return secure ? connectTls({ host, port, ...serverName(host), ...(ca ? { ca } : {}) }) : connectTcp({ host, port });
}

export function createPop3Client(options: MailServerOptions): Pop3Client {
  let opened: Pop3Connection | null = null;
  const connection = (): Pop3Connection => {
    if (opened === null) throw new Error('The POP3 client is not connected');
    return opened;
  };
  const read = async (command: string, number: number): Promise<Buffer> => {
    const email = await asked(`email ${String(number)}`, connection().command(command, true));
    if (email.length === 0) throw new Pop3Refusal(`The POP3 server sent email ${String(number)} without content`);
    return email;
  };

  return {
    async connect(): Promise<void> {
      opened = new Pop3Connection(open(options));
      await asked('the connection', opened.greeting());
      await secureIfAsked(opened, options);
      await asked('the username', opened.command(`USER ${options.username}`));
      await asked('the sign-in', opened.command(`PASS ${options.password}`), options.password.trim());
    },
    async list(): Promise<readonly ListedEmail[]> {
      return linesOf(await asked('the ids of the emails (UIDL), without which it cannot be told which were read', connection().command('UIDL', true))).map(toListed);
    },
    async readHead(number: number): Promise<Buffer> {
      try {
        return await read(`TOP ${String(number)} 0`, number);
      } catch (err) {
        if (!(err instanceof Pop3Refusal)) throw err;
        return read(`RETR ${String(number)}`, number);
      }
    },
    read: (number) => read(`RETR ${String(number)}`, number),
    async markDeleted(number: number): Promise<void> {
      await asked(`to delete email ${String(number)}`, connection().command(`DELE ${String(number)}`));
    },
    async quit(): Promise<void> {
      await asked('to remove every email it was told to', connection().command('QUIT'));
      connection().close();
    },
    destroy(): void {
      opened?.close();
    },
  };
}
