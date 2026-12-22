import { EventEmitter } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
import { surviveConnectionLoss } from '../survive-connection-loss.js';

describe('surviveConnectionLoss', () => {
  it('logs a lost connection once, also when the client and then its pool report it, and throws none', () => {
    const [pool, client, warn] = [new EventEmitter(), new EventEmitter(), vi.fn()];
    surviveConnectionLoss(pool, { warn }, { host: 'lab.example' });
    pool.emit('connect', client);

    client.emit('error', new Error('terminating connection'));
    client.emit('error', new Error('write EPIPE'));
    pool.emit('error', new Error('terminating connection'));

    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errMsg: 'terminating connection', host: 'lab.example' }), expect.stringContaining('ended a connection'));
  });

  it('logs each connection that is lost', () => {
    const [pool, warn] = [new EventEmitter(), vi.fn()];
    surviveConnectionLoss(pool, { warn });

    for (const client of [new EventEmitter(), new EventEmitter()]) {
      pool.emit('connect', client);
      client.emit('error', new Error('terminating connection'));
    }

    expect(warn).toHaveBeenCalledTimes(2);
  });
});
