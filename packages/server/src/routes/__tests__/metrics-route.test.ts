// What GET /metrics answers, through the app (#417). No database is reached.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DeployedChannel, EngineManager } from '../../engine.js';
import { ROUTE_TREE_LOAD_MS } from '../../../test/time-budgets.js';

vi.mock('../../lib/principal.js', async (importOriginal) => {
  const { standingFor } = await import('../../../test/standing.js');
  return {
    ...await importOriginal<typeof import('../../lib/principal.js')>(),
    loadUserStanding: (): Promise<unknown> => Promise.resolve(standingFor({ id: 'u-1', username: 'kpatel', email: 'kpatel@example.test', role: 'viewer' })),
  };
});

vi.mock('../../lib/session-live.js', () => ({ isSessionLive: (): Promise<boolean> => Promise.resolve(true) }));

let server: Server;
let url: string;
let engine: EngineManager;
let pool: typeof import('../../lib/db.js').pool;

beforeAll(async () => {
  process.env['METRICS_PUBLIC'] = 'true';
  const app = (await import('../../app.js')).default;
  engine = (await import('../../engine.js')).getEngine();
  pool = (await import('../../lib/db.js')).pool;
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => { resolve(); }); });
  url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/metrics`;
}, ROUTE_TREE_LOAD_MS);

afterAll(async () => {
  const running = server as Server | undefined;
  if (running) await new Promise<void>((resolve) => { running.close(() => { resolve(); }); });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function channelsIn(...states: readonly string[]): void {
  vi.spyOn(engine, 'getAll').mockReturnValue(new Map(states.map((state, i) => [
    `channel-${String(i)}`, { runtime: { getState: () => state } } as unknown as DeployedChannel,
  ])));
}

async function valueOf(metric: string): Promise<number> {
  const res = await fetch(url, { headers: { connection: 'close' } });
  expect(res.status).toBe(200);
  const line = (await res.text()).split('\n').find((l) => l.startsWith(`${metric} `));
  return Number(line?.split(' ')[1]);
}

describe('GET /metrics', () => {
  it('gives the deployed channels and those of them that are started, as they are now', async () => {
    channelsIn('STARTED', 'STARTED', 'STOPPED', 'PAUSED');
    expect(await valueOf('galvanigraph_deployed_channels')).toBe(4);
    expect(await valueOf('galvanigraph_started_channels')).toBe(2);

    channelsIn('STOPPED');
    expect(await valueOf('galvanigraph_deployed_channels')).toBe(1);
    expect(await valueOf('galvanigraph_started_channels')).toBe(0);
  });

  it('gives the open and the idle connections of the database pool, as they are now', async () => {
    vi.spyOn(pool, 'totalCount', 'get').mockReturnValue(7);
    vi.spyOn(pool, 'idleCount', 'get').mockReturnValue(3);

    expect(await valueOf('galvanigraph_db_pool_total')).toBe(7);
    expect(await valueOf('galvanigraph_db_pool_idle')).toBe(3);
  });

  it('gives the messages that were counted', async () => {
    const { messagesProcessedTotal } = await import('../../lib/metrics.js');
    const before = await valueOf('galvanigraph_messages_processed_total');

    messagesProcessedTotal.inc();

    expect(await valueOf('galvanigraph_messages_processed_total')).toBe(before + 1);
  });

  it('puts nothing of a channel or a message on the metrics of the engine', async () => {
    const res = await fetch(url, { headers: { connection: 'close' } });
    const lines = (await res.text()).split('\n').filter((l) => l.startsWith('galvanigraph_'));

    expect(lines).toHaveLength(5);
    expect(lines.filter((l) => l.includes('{'))).toEqual([]);
  });
});

describe('the route label of the HTTP metrics', () => {
  const CHANNEL_ID = '5c000533-0000-4000-8000-000000000001';
  const routeOf = (line: string): string | undefined => /route="([^"]*)"/.exec(line)?.[1];

  async function signedIn(): Promise<{ readonly authorization: string }> {
    const { signAccessToken } = await import('../../lib/jwt.js');
    return { authorization: `Bearer ${signAccessToken({ userId: 'u-1', sessionId: 's-1' })}` };
  }

  async function requestLines(): Promise<readonly string[]> {
    const res = await fetch(url, { headers: { connection: 'close' } });
    return (await res.text()).split('\n').filter((l) => l.startsWith('http_requests_total{'));
  }

  async function request(path: string, init: RequestInit = {}): Promise<number> {
    const res = await fetch(url.replace('/metrics', path), { ...init, headers: { connection: 'close', ...init.headers } });
    await res.arrayBuffer();
    return res.status;
  }

  it('MON-MET-03: gives unknown and refused paths one series per status code, with nothing of the path', async () => {
    const headers = await signedIn();

    for (const n of [1, 2, 3]) {
      expect(await request(`/MRN-${String(n)}`)).toBe(404);
      expect(await request(`/api/v1/patients/MRN-${String(n)}`)).toBe(401);
      expect(await request(`/api/v1/patients/MRN-${String(n)}`, { headers })).toBe(404);
    }

    const lines = await requestLines();
    expect(lines.filter((l) => l.includes('MRN'))).toEqual([]);
    expect(lines.filter((l) => l.includes('route="unmatched"')).map((l) => l.replace(/^.*status_code="(\d+)".*$/, '$1'))).toEqual(['404', '401']);
  });

  it('gives a route one series however the caller wrote its case', async () => {
    const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };
    expect(await request('/api/v1/auth/login', init)).toBe(400);
    expect(await request('/API/V1/Auth/login', init)).toBe(400);

    const login = (await requestLines()).filter((l) => l.includes('/login'));
    expect(login).toHaveLength(1);
    expect(login[0]).toContain('route="/api/v1/auth/login"');
  });

  it('gives an answer of the error handler the whole pattern of its route (#533)', async () => {
    const { ChannelService } = await import('../../services/channel.service.js');
    vi.spyOn(ChannelService, 'getById').mockRejectedValue(new Error('unexpected'));

    expect(await request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })).toBe(400);
    expect(await request(`/api/v1/channels/${CHANNEL_ID}`, { headers: await signedIn() })).toBe(500);

    const lines = await requestLines();
    expect(lines.filter((l) => l.includes('status_code="500"')).map(routeOf)).toEqual(['/api/v1/channels/:id']);
    expect(lines.filter((l) => l.includes('status_code="400"')).map(routeOf)).toEqual(['/api/v1/auth/login']);
  });

  it('gives a HEAD the route that answers it, and none on a path that only has other methods (#533)', async () => {
    const { ChannelService } = await import('../../services/channel.service.js');
    vi.spyOn(ChannelService, 'getById').mockResolvedValue({ ok: true, value: {} as never, error: null });
    const init = { method: 'HEAD', headers: await signedIn() };

    expect(await request(`/api/v1/channels/${CHANNEL_ID}/deploy`, init)).toBe(404);
    expect(await request(`/api/v1/channels/${CHANNEL_ID}`, init)).toBe(200);

    const heads = (await requestLines()).filter((l) => l.includes('method="HEAD"'));
    expect(heads.map(routeOf)).toEqual(['unmatched', '/api/v1/channels/:id']);
  });
});
