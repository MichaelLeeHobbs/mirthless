import * as net from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { freePort } from '../__fixtures__/free-port.js';

afterEach(() => { vi.restoreAllMocks(); });

it('gives ports that the system gives to no other process, each once (#730)', async () => {
  const ports: number[] = [];
  for (let i = 0; i < 10; i++) ports.push(await freePort());

  expect(new Set(ports).size).toBe(10);
  // The lowest that Linux, Windows or macOS gives to a `listen(0)` or an outgoing connection.
  expect(Math.max(...ports)).toBeLessThan(32_768);
});

it('gives another port when something listens on the first', async () => {
  const taken = net.createServer();
  const held = await freePort();
  await new Promise<void>((resolve, reject) => { taken.once('error', reject); taken.listen(held, '127.0.0.1', resolve); });
  // The fixture leaves out a port it gave, so the port held is offered to a fresh copy of it.
  vi.resetModules();
  const fresh = await import('../__fixtures__/free-port.js');
  vi.spyOn(Math, 'random').mockReturnValueOnce((held - 10_000 + 0.5) / 22_768);

  const port = await fresh.freePort();
  await new Promise((resolve) => { taken.close(resolve); });

  expect(port).not.toBe(held);
});
