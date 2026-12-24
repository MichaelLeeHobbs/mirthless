import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceError } from '../../lib/service-error.js';

const service = { preview: vi.fn(), start: vi.fn(), latest: vi.fn(), items: vi.fn(), cancel: vi.fn() };
vi.mock('../../services/reprocess-job.service.js', () => ({ ReprocessJobService: service }));
const recordReadOrRefuse = vi.fn();
vi.mock('../../lib/audited-read.js', () => ({ recordReadOrRefuse }));
vi.mock('../../lib/logger.js', () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

const { ReprocessJobController } = await import('../reprocess-job.controller.js');

const ok = <T>(value: T): { readonly ok: true; readonly value: T; readonly error: null } => ({ ok: true, value, error: null });
const refused = { ok: false, value: null, error: new ServiceError('CONFLICT', 'A reprocess job runs on this channel already.') };
const caller = { userId: 'user-9', ipAddress: '10.0.0.9' };

type Handler = (req: Request, res: Response) => Promise<void>;
async function call(handler: Handler, request: Partial<Record<'params' | 'query' | 'body', unknown>>): Promise<{ readonly status: ReturnType<typeof vi.fn>; readonly json: ReturnType<typeof vi.fn> }> {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
  await handler({ params: { id: 'ch-1', jobId: 'job-1' }, query: {}, body: {}, ip: '10.0.0.9', user: { id: 'user-9' }, ...request } as unknown as Request, res as unknown as Response);
  return res;
}

beforeEach(() => { vi.clearAllMocks(); recordReadOrRefuse.mockResolvedValue(true); });

describe('a look at what a reprocess job would do', () => {
  const body = { filter: { contentSearch: 'DOE', status: ['ERROR'] }, again: false };

  it('is recorded as the search it is, before it is answered (D-312)', async () => {
    service.preview.mockResolvedValue(ok({ messages: 3 }));

    const res = await call(ReprocessJobController.preview, { body });

    expect(recordReadOrRefuse.mock.calls[0]![2]).toEqual({
      action: 'MESSAGE_SEARCHED', channelId: 'ch-1',
      attributes: { purpose: 'REPROCESS', term: 'DOE', filters: { status: ['ERROR'] }, destinations: null, again: false, total: 3 },
    });
    expect(res.json).toHaveBeenCalledExactlyOnceWith({ success: true, data: { messages: 3 } });
  });

  it('names the messages that were chosen by hand', async () => {
    service.preview.mockResolvedValue(ok({ messages: 1 }));
    await call(ReprocessJobController.preview, { body: { messageIds: [5], destinations: [1], again: true } });
    expect(recordReadOrRefuse.mock.calls[0]![2]).toMatchObject({ attributes: { messageIds: [5], destinations: [1], again: true, term: null } });
  });

  it.each(['preview', 'start'] as const)('is recorded when the %s is refused too, since the refusal can tell that messages with the text are there', async (name) => {
    service[name].mockResolvedValue(refused);
    await call(ReprocessJobController[name], { body });
    expect(recordReadOrRefuse.mock.calls[0]![2]).toMatchObject({ action: 'MESSAGE_SEARCHED', attributes: { purpose: 'REPROCESS', term: 'DOE', total: null, refused: 'CONFLICT' } });
  });

  it.each([['preview', ok({ messages: 3 })], ['preview', refused], ['start', refused]] as const)('is not answered when it cannot be recorded (%s)', async (name, result) => {
    service[name].mockResolvedValue(result);
    recordReadOrRefuse.mockResolvedValue(false);
    const res = await call(ReprocessJobController[name], { body });
    expect([res.status, res.json].flatMap((f) => f.mock.calls)).toEqual([]);
  });
});

describe('ReprocessJobController', () => {
  it('starts a job for the caller, and answers 201', async () => {
    service.start.mockResolvedValue(ok({ id: 'job-1', items: 2 }));
    const res = await call(ReprocessJobController.start, { body: { ratePerMinute: 60 } });
    expect(service.start).toHaveBeenCalledExactlyOnceWith('ch-1', { ratePerMinute: 60 }, caller);
    expect(res.status).toHaveBeenCalledWith(201);
    // The service records it with the job.
    expect(recordReadOrRefuse).not.toHaveBeenCalled();
  });

  it.each([['preview'], ['start'], ['latest'], ['items'], ['cancel']] as const)('says why a %s is refused', async (name) => {
    service[name].mockResolvedValue(refused);
    const res = await call(ReprocessJobController[name], {});
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ success: false, error: { code: 'CONFLICT', message: refused.error.message } });
  });

  it('answers null for a channel that never had a job', async () => {
    service.latest.mockResolvedValue(ok(null));
    expect((await call(ReprocessJobController.latest, {})).json).toHaveBeenCalledWith({ success: true, data: null });
  });

  it('gives a page of the items, and cancels, by channel and job', async () => {
    service.items.mockResolvedValue(ok({ items: [], total: 0 }));
    service.cancel.mockResolvedValue(ok(undefined));
    await call(ReprocessJobController.items, { query: { page: 2 } });
    const res = await call(ReprocessJobController.cancel, {});
    expect(service.items).toHaveBeenCalledExactlyOnceWith('ch-1', 'job-1', { page: 2 });
    expect(service.cancel).toHaveBeenCalledExactlyOnceWith('ch-1', 'job-1', caller);
    expect(res.json).toHaveBeenCalledWith({ success: true, data: null });
  });
});
