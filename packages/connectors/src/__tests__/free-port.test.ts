import * as net from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.restoreAllMocks(); });

/** One that has given no port yet, and draws these first. */
async function fixtureThatDraws(...draws: readonly number[]): Promise<() => Promise<number>> {
  vi.resetModules();
  const { freePort } = await import('../__fixtures__/free-port.js');
  const random = vi.spyOn(Math, 'random');
  for (const draw of draws) random.mockReturnValueOnce(draw);
  return freePort;
}

it('gives no port that the system gives to other processes (#730)', async () => {
  const freePort = await fixtureThatDraws(1 - Number.EPSILON);

  // The lowest that Linux, Windows or macOS gives to a `listen(0)` or an outgoing connection.
  expect(await freePort()).toBeLessThan(32_768);
});

it('gives each port once', async () => {
  const freePort = await fixtureThatDraws(0.5, 0.5);

  expect(await freePort()).not.toBe(await freePort());
});

it.each(['127.0.0.1', '0.0.0.0', undefined])('gives another port when something listens on the one drawn, on host %s', async (host) => {
  const held = await (await fixtureThatDraws(0.25))();
  const taken = net.createServer();
  await new Promise<void>((resolve, reject) => { taken.once('error', reject); taken.listen({ port: held, host }, resolve); });
  try {
    const freePort = await fixtureThatDraws(0.25);

    expect(await freePort()).not.toBe(held);
  } finally {
    await new Promise((resolve) => { taken.close(resolve); });
  }
});

it('fails when it cannot listen for another reason than a port in use', async () => {
  const freePort = await fixtureThatDraws();
  vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server) {
    queueMicrotask(() => { this.emit('error', Object.assign(new Error('too many open files'), { code: 'EMFILE' })); });
    return this;
  });

  await expect(freePort()).rejects.toThrow('too many open files');
});
