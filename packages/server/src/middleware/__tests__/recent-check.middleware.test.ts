import type { Request, Response } from 'express';
import { expect, it, vi } from 'vitest';

vi.mock('../../lib/logger.js', () => ({ default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { requireRecentCheckWhen } = await import('../recent-check.middleware.js');

it('answers 503, and does not go on, when what it asks cannot be read', async () => {
  const answered: Array<{ readonly status: number; readonly body: unknown }> = [];
  const res = { status: (status: number) => ({ json: (body: unknown) => { answered.push({ status, body }); } }) } as unknown as Response;
  const next = vi.fn();

  await requireRecentCheckWhen(() => Promise.reject(new Error('the database is down')))({ id: 'r1', sessionId: 's1' } as unknown as Request, res, next);

  expect(answered).toEqual([{ status: 503, body: { success: false, error: { code: 'UNAVAILABLE', message: expect.any(String) as string } } }]);
  expect(next).not.toHaveBeenCalled();
});
