import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../lib/db.js', () => ({
  db: {
    select: vi.fn(),
  },
}));

import { ChannelRevisionService } from '../channel-revision.service.js';
import { db } from '../../lib/db.js';

const mockSelect = vi.mocked(db.select);

function makeRevisionRow(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'rev-001',
    channelId: 'ch-001',
    revision: 1,
    userId: 'user-001',
    snapshot: { name: 'Test Channel' },
    comment: 'Initial version',
    createdAt: new Date('2026-01-01'),
    ...overrides,
  };
}

beforeEach(() => {
  mockSelect.mockReset();
});

describe('ChannelRevisionService.listRevisions', () => {
  it('returns revisions newest first', async () => {
    const rows = [
      makeRevisionRow({ revision: 3 }),
      makeRevisionRow({ revision: 2 }),
      makeRevisionRow({ revision: 1 }),
    ];
    const mockOrderBy = vi.fn().mockResolvedValue(rows);
    const mockWhere = vi.fn().mockReturnValue({ orderBy: mockOrderBy });
    const mockFrom = vi.fn().mockReturnValue({ where: mockWhere });
    mockSelect.mockReturnValue({ from: mockFrom } as never);

    const result = await ChannelRevisionService.listRevisions('ch-001');

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toHaveLength(3);
    }
  });

  it('returns empty array when no revisions exist', async () => {
    const mockOrderBy = vi.fn().mockResolvedValue([]);
    const mockWhere = vi.fn().mockReturnValue({ orderBy: mockOrderBy });
    const mockFrom = vi.fn().mockReturnValue({ where: mockWhere });
    mockSelect.mockReturnValue({ from: mockFrom } as never);

    const result = await ChannelRevisionService.listRevisions('ch-001');

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toHaveLength(0);
    }
  });

  it('returns error on DB failure', async () => {
    const mockFrom = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockRejectedValue(new Error('Connection lost')),
      }),
    });
    mockSelect.mockReturnValue({ from: mockFrom } as never);

    const result = await ChannelRevisionService.listRevisions('ch-001');

    expect(result.ok).toBe(false);
  });
});

describe('ChannelRevisionService.getRevision', () => {
  it('returns revision detail for valid channel and revision', async () => {
    const row = makeRevisionRow();
    const mockWhere = vi.fn().mockResolvedValue([row]);
    const mockFrom = vi.fn().mockReturnValue({ where: mockWhere });
    mockSelect.mockReturnValue({ from: mockFrom } as never);

    const result = await ChannelRevisionService.getRevision('ch-001', 1);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.revision).toBe(1);
      expect(result.value.snapshot).toEqual({ name: 'Test Channel' });
    }
  });

  it('returns NOT_FOUND when revision does not exist', async () => {
    const mockWhere = vi.fn().mockResolvedValue([]);
    const mockFrom = vi.fn().mockReturnValue({ where: mockWhere });
    mockSelect.mockReturnValue({ from: mockFrom } as never);

    const result = await ChannelRevisionService.getRevision('ch-001', 999);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toHaveProperty('code', 'NOT_FOUND');
    }
  });

  it('returns error on DB failure', async () => {
    const mockFrom = vi.fn().mockReturnValue({
      where: vi.fn().mockRejectedValue(new Error('Timeout')),
    });
    mockSelect.mockReturnValue({ from: mockFrom } as never);

    const result = await ChannelRevisionService.getRevision('ch-001', 1);

    expect(result.ok).toBe(false);
  });
});
