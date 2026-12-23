import * as net from 'node:net';

/** Below the ports a system gives to a `listen(0)` or an outgoing connection: from 32768 on Linux, 49152 on Windows and macOS. */
const FIRST = 10_000;
const LAST = 32_767;

const given = new Set<number>();

async function isFree(port: number): Promise<boolean> {
  const server = net.createServer();
  const listens = await new Promise<boolean>((resolve) => {
    server.once('error', () => { resolve(false); });
    server.listen(port, '127.0.0.1', () => { resolve(true); });
  });
  if (listens) await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  return listens;
}

/**
 * A port nothing listens on, for a config that needs one before it listens, and a different
 * one each time within a test file. A fixed one fails when another checkout runs the same test
 * at the same time (#376), and one that the system gave can go to any other process before the
 * test listens on it (#730).
 */
export async function freePort(): Promise<number> {
  for (;;) {
    const port = FIRST + Math.floor(Math.random() * (LAST - FIRST + 1));
    if (given.has(port)) continue;
    given.add(port);
    if (await isFree(port)) return port;
  }
}
