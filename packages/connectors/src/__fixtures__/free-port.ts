import * as net from 'node:net';

/** Below the ports a system gives to a `listen(0)` or an outgoing connection: from 32768 on Linux, 49152 on Windows and macOS. */
const FIRST = 10_000;
const LAST = 32_767;

/** EACCES: Windows keeps some ranges for itself. */
const TAKEN: ReadonlySet<string | undefined> = new Set(['EADDRINUSE', 'EACCES']);

const given = new Set<number>();

/** Windows lets a server have a port on one of these while another has it on the next. Without a host it is every IPv6 address, where there are any. */
const HOSTS = ['127.0.0.1', '0.0.0.0', undefined] as const;

async function canListen(port: number, host: string | undefined): Promise<boolean> {
  const server = net.createServer();
  const listens = await new Promise<boolean>((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (TAKEN.has(err.code)) resolve(false);
      else reject(err);
    });
    server.listen({ port, host }, () => { resolve(true); });
  });
  if (listens) await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  return listens;
}

async function isFree(port: number): Promise<boolean> {
  for (const host of HOSTS) {
    if (!await canListen(port, host)) return false;
  }
  return true;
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
