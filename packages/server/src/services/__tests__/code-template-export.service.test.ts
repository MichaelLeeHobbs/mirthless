import { describe, it, expect, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const orderBy = vi.fn().mockResolvedValue([]);
  const tx = { select: vi.fn(() => ({ from: () => ({ where: () => ({ orderBy }) }) })) };
  return { tx, transaction: vi.fn((run: (reader: unknown) => unknown) => run(tx)), select: vi.fn() };
});
vi.mock('../../lib/db.js', () => ({ db: { transaction: mocks.transaction, select: mocks.select } }));

import { ALL_CHANNELS } from '@galvanigraph/core-models';
import { CodeTemplateExportService } from '../code-template-export.service.js';

// The links of a library and what is refused are covered against Postgres (export-files.itest.ts).
describe('the export of code template libraries as files', () => {
  it('reads them in one snapshot, or one deleted meanwhile would be exported without its templates', async () => {
    expect((await CodeTemplateExportService.exportFiles(ALL_CHANNELS)).ok).toBe(true);
    expect(mocks.transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { isolationLevel: 'repeatable read', accessMode: 'read only' });
    expect(mocks.tx.select).toHaveBeenCalledTimes(2);
    expect(mocks.select).not.toHaveBeenCalled();
  });
});
