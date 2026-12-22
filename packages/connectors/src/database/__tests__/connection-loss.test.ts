// A partner PostgreSQL that ends connections, as a restart does. The itest does it on a real server.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as net from 'node:net';
import type { ConnectorLogger } from '../../logger.js';
import { ConnectionPool } from '../connection-pool.js';

/** One backend message: its type, its length, its body. */
function message(type: string, body: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeInt32BE(body.length + 4);
  return Buffer.concat([Buffer.from(type), length, body]);
}
const AUTHENTICATED = message('R', Buffer.alloc(4));
const READY = message('Z', Buffer.from('I'));
const COMPLETE = message('C', Buffer.from('SELECT 0\0'));
const SHUTTING_DOWN = message('E', Buffer.from('SFATAL\0VFATAL\0C57P01\0Mterminating connection due to administrator command\0\0'));

let partner: net.Server;
let sockets: net.Socket[];
let warnings: Readonly<Record<string, unknown>>[];
let pool: ConnectionPool;

const logger: ConnectorLogger = {
  error: () => undefined,
  warn: (obj) => { warnings.push(obj); },
  info: () => undefined,
  debug: () => undefined,
};

async function endConnections(): Promise<void> {
  const closed = sockets.map((socket) => new Promise<void>((resolve) => { socket.once('close', () => { resolve(); }); }));
  for (const socket of sockets) socket.end(SHUTTING_DOWN);
  await Promise.all(closed);
}

beforeEach(async () => {
  sockets = [];
  warnings = [];
  partner = net.createServer((socket) => {
    sockets.push(socket);
    let started = false;
    socket.on('error', () => undefined);
    socket.on('data', (data) => {
      if (!started) socket.write(Buffer.concat([AUTHENTICATED, READY]));
      else if (data.toString('latin1', 0, 1) === 'Q') socket.write(Buffer.concat([COMPLETE, READY]));
      started = true;
    });
  });
  await new Promise<void>((resolve) => { partner.listen(0, '127.0.0.1', resolve); });
  pool = new ConnectionPool(logger);
  const created = await pool.create({
    host: '127.0.0.1',
    port: (partner.address() as net.AddressInfo).port,
    database: 'partner',
    user: 'reader',
    password: 'unused',
    maxConnections: 2,
    idleTimeoutMs: 30_000,
    connectionTimeoutMs: 5_000,
  });
  if (!created.ok) throw created.error;
});

afterEach(async () => {
  await pool.destroy();
  await new Promise<void>((resolve) => { partner.close(() => { resolve(); }); });
});

describe('a partner that ends its connections', () => {
  it('costs an idle pool one log line, and the next query opens a connection', async () => {
    await endConnections();
    await expect.poll(() => warnings.length).toBe(1);

    expect((await pool.query('SELECT 1', [])).ok).toBe(true);
    expect(sockets).toHaveLength(2);
    expect(warnings).toEqual([expect.objectContaining({ errMsg: 'terminating connection due to administrator command', host: '127.0.0.1' })]);
  });

  it('fails the transaction that held the connection, and not the one after it', async () => {
    const lost = await pool.transaction(async () => {
      await endConnections();
      await expect.poll(() => warnings.length).toBe(1);
    });

    expect(lost.ok).toBe(false);
    expect((await pool.transaction((tx) => tx.query('SELECT 1', []))).ok).toBe(true);
    expect(warnings).toHaveLength(1);
  });
});
