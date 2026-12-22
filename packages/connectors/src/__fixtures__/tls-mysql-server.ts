import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import * as tls from 'node:tls';

/** PROTOCOL_41, SSL, SECURE_CONNECTION, PLUGIN_AUTH, CONNECT_WITH_DB and TRANSACTIONS. */
const CAPABILITIES = 0x0008_aa08;
const SSL_REQUEST_BYTES = 36;

function packet(sequence: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUIntLE(payload.length, 0, 3);
  header.writeUInt8(sequence, 3);
  return Buffer.concat([header, payload]);
}

function greeting(): Buffer {
  const fixed = Buffer.alloc(31);
  fixed.writeUInt32LE(1, 0);
  fixed.fill('a', 4, 12);
  fixed.writeUInt16LE(CAPABILITIES & 0xffff, 13);
  fixed.writeUInt8(0xff, 15);
  fixed.writeUInt16LE(2, 16);
  fixed.writeUInt16LE(CAPABILITIES >>> 16, 18);
  fixed.writeUInt8(21, 20);
  return packet(0, Buffer.concat([Buffer.from('\u000a8.4.0\0', 'latin1'), fixed, Buffer.from('bbbbbbbbbbbb\0mysql_native_password\0', 'latin1')]));
}

const REFUSAL = packet(3, Buffer.concat([Buffer.from([0xff, 0x15, 0x04]), Buffer.from('#28000Access denied', 'latin1')]));

export interface TlsMysqlServer {
  readonly port: number;
  /** How many logins it was sent. It refuses each. */
  readonly logins: () => number;
  readonly close: () => Promise<void>;
}

/** The part of a MySQL server that a login over TLS meets, with this certificate. */
export async function startTlsMysqlServer(cert: string, key: string): Promise<TlsMysqlServer> {
  let logins = 0;
  const open = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    open.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => { open.delete(socket); });
    const onReadable = (): void => {
      if (socket.read(SSL_REQUEST_BYTES) === null) return;
      socket.off('readable', onReadable);
      const secure = new tls.TLSSocket(socket, { isServer: true, cert, key });
      secure.on('error', () => undefined);
      secure.once('data', () => {
        logins += 1;
        secure.end(REFUSAL);
      });
    };
    socket.on('readable', onReadable);
    socket.write(greeting());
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
