import net, { type AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { cfg } = vi.hoisted(() => ({
  cfg: { DATABASE_URL: '', DATABASE_SSL: false, DATABASE_CONNECT_TIMEOUT_MS: 5_000, DATABASE_STATEMENT_TIMEOUT_MS: 0 },
}));
vi.mock('../../config/index.js', () => ({ config: cfg }));
vi.mock('../logger.js', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

/** Ends every connection at once: a client sets its socket up before it says anything. */
const server = net.createServer((socket) => { socket.on('error', () => {}).destroy(); });
const setKeepAlive = vi.spyOn(net.Socket.prototype, 'setKeepAlive');

beforeAll(async () => {
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  cfg.DATABASE_URL = `postgresql://user@127.0.0.1:${String((server.address() as AddressInfo).port)}/test`;
});

beforeEach(() => { setKeepAlive.mockClear(); });

afterAll(async () => {
  await new Promise((resolve) => { server.close(resolve); });
});

// A network path that goes silent sends no error, so without it a connection keeps its place in the pool (#704).
describe('a connection to the database is probed while it says nothing', () => {
  it('in the pool of the server', async () => {
    const { pool } = await import('../db.js');

    await expect(pool.connect()).rejects.toThrow();
    expect(setKeepAlive).toHaveBeenCalledWith(true, 10_000);
    await pool.end();
  });

  it('in the pool of the job queue', async () => {
    const { startQueue } = await import('../queue.js');

    await expect(startQueue()).rejects.toThrow();
    expect(setKeepAlive).toHaveBeenCalledWith(true, 10_000);
  });
});
