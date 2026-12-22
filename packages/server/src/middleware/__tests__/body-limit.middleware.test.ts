import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { postUnfinishedBody, UNFINISHED_BODY_TEST_MS } from '../../../test/unfinished-body.js';
import { jsonBody, largeJsonBody, isLargeBodyRoute } from '../body-limit.middleware.js';

let server: Server | null = null;

function start(signedIn: boolean): string {
  const app = express();
  app.use(jsonBody);
  // Stands in for the routers: authentication first, then the large parser.
  app.use((_req, res, next) => {
    if (!signedIn) { res.sendStatus(401); return; }
    next();
  });
  app.use(largeJsonBody);
  app.post(/.*/, (req, res) => { res.json({ size: JSON.stringify(req.body).length }); });
  server = app.listen(0);
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

async function post(path: string, bytes: number): Promise<number> {
  const response = await fetch(`${start(true)}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify({ content: 'x'.repeat(bytes) }),
  });
  return response.status;
}

afterEach(async () => {
  const running = server;
  if (running) await new Promise((resolve) => { running.close(resolve); });
  server = null;
});

describe('jsonBody', () => {
  const TWO_MB = 2 * 1024 * 1024;

  it.each([
    '/api/v1/system/backup',
    '/api/v1/channels/import',
    '/api/v1/channels/import/mirth',
    '/api/v1/channels/import/mirth/preview',
    '/api/v1/channels/00000000-0000-0000-0000-000000000001/send-message',
  ])('accepts a 2 MB body on %s', async (path) => {
    expect(await post(path, TWO_MB)).toBe(200);
  });

  it.each([
    '/api/v1/auth/login',
    '/api/v1/channels',
    '/api/v1/channels/00000000-0000-0000-0000-000000000001',
    '/api/v1/system/backup/extra',
  ])('rejects a 2 MB body on %s', async (path) => {
    expect(await post(path, TWO_MB)).toBe(413);
  });

  it('answers a caller who is not signed in before it has read the body of a large-body route', async () => {
    expect(await postUnfinishedBody(start(false), '/api/v1/system/backup')).toBe(401);
  }, UNFINISHED_BODY_TEST_MS);

  it('still accepts a small body everywhere', async () => {
    expect(await post('/api/v1/auth/login', 100)).toBe(200);
  });

  it('rejects a body over the large limit even on a large-body route', async () => {
    expect(await post('/api/v1/system/backup', 51 * 1024 * 1024)).toBe(413);
  });
});

describe('isLargeBodyRoute', () => {
  it('ignores a trailing slash and the query string is not part of the path', () => {
    expect(isLargeBodyRoute('/api/v1/channels/import/')).toBe(true);
    expect(isLargeBodyRoute('/api/v1/channels/importer')).toBe(false);
  });
});
