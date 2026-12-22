import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { internalCause } from '../../lib/controller-helpers.js';
import { QueryError } from '../../lib/query-error.js';
import { ServiceError } from '../../lib/service-error.js';

const importFromXml = vi.fn();
vi.mock('../../services/mirth-import.service.js', () => ({ MirthImportService: { importFromXml } }));
vi.mock('../../lib/logger.js', () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

const { MirthImportController } = await import('../mirth-import.controller.js');

beforeEach(() => { vi.clearAllMocks(); });

async function answerTo(error: Error): Promise<{ readonly status: unknown; readonly body: { readonly error: { readonly code: string; readonly message: string } } }> {
  importFromXml.mockResolvedValue({ ok: false, value: null, error });
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
  await MirthImportController.importFromXml({ body: { xml: '<channel/>' }, ip: '10.0.0.7' } as unknown as Request, res as unknown as Response);
  return { status: res.status.mock.calls[0]?.[0], body: res.json.mock.calls[0]?.[0] as never };
}

describe('MirthImportController.importFromXml', () => {
  it.each([
    ['a file it cannot read', new ServiceError('INVALID_INPUT', 'No channels found in XML')],
    ['a group the importer cannot use', new ServiceError('FORBIDDEN', 'No channels found in XML')],
  ])('answers 400 with the reason for %s', async (_what, refused) => {
    expect(await answerTo(refused)).toEqual({ status: 400, body: { success: false, error: { code: 'IMPORT_FAILED', message: 'No channels found in XML' } } });
  });

  it('answers 500 without its text for an import that the database failed (#688)', async () => {
    const failed = new QueryError('select "id" from "channels"', new Error('timeout'));

    const { status, body } = await answerTo(failed);

    expect(status).toBe(500);
    expect(body.error).toEqual({ code: 'INTERNAL', message: 'Internal server error' });
    expect(internalCause(body.error)?.cause).toBe(failed);
  });
});
