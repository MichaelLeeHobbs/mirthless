import * as net from 'node:net';
import type { AddressInfo } from 'node:net';

const HEADER_BYTES = 8;
const PRELOGIN = 0x12;
const LOGIN = 0x10;

const utf16 = (text: string): Buffer => Buffer.from(text, 'utf16le');
const u16 = (value: number): Buffer => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
};

/** Of the server's only packet type for an answer. */
function answer(payload: Buffer): Buffer {
  const header = Buffer.from([0x04, 0x01, 0, 0, 0, 0, 1, 0]);
  header.writeUInt16BE(HEADER_BYTES + payload.length, 2);
  return Buffer.concat([header, payload]);
}

/** A version, and that the server does not encrypt. */
const PRELOGIN_ANSWER = answer(Buffer.from([0x00, 0, 11, 0, 6, 0x01, 0, 17, 0, 1, 0xff, 16, 0, 0, 0, 0, 0, 2]));
const DONE = Buffer.from([0xfd, ...Array.from({ length: 12 }, () => 0)]);
/** TDS 7.4. */
const LOGIN_ACK_BODY = Buffer.concat([Buffer.from([1, 0x74, 0, 0, 4, 4]), utf16('test'), Buffer.from([16, 0, 0, 0])]);
const LOGIN_ACK = Buffer.concat([Buffer.from([0xad]), u16(LOGIN_ACK_BODY.length), LOGIN_ACK_BODY]);

interface Target {
  readonly host: string;
  readonly port: number;
}

/** What tells a client to go on to another server. */
function routing({ host, port }: Target): Buffer {
  const route = Buffer.concat([Buffer.from([0]), u16(port), u16(host.length), utf16(host)]);
  const body = Buffer.concat([Buffer.from([20]), u16(route.length), route, u16(0)]);
  return Buffer.concat([Buffer.from([0xe3]), u16(body.length), body]);
}

export interface SqlServerPartner {
  readonly port: number;
  readonly logins: () => number;
  readonly close: () => Promise<void>;
}

/** The part of a SQL Server that a login without TLS meets. It takes every login, or sends each on to `sendsTo`. */
export async function startSqlServerPartner(sendsTo?: Target): Promise<SqlServerPartner> {
  let logins = 0;
  const open = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    open.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => { open.delete(socket); });
    socket.on('data', (data) => {
      if (data[0] === PRELOGIN) socket.write(PRELOGIN_ANSWER);
      else if (data[0] !== LOGIN) socket.write(answer(DONE));
      else {
        logins += 1;
        socket.write(answer(Buffer.concat([LOGIN_ACK, ...(sendsTo === undefined ? [] : [routing(sendsTo)]), DONE])));
      }
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    port: (server.address() as AddressInfo).port,
    logins: () => logins,
    close: () => new Promise((resolve) => {
      for (const socket of open) socket.destroy();
      server.close(() => { resolve(); });
    }),
  };
}
