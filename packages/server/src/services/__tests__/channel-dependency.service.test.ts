import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mapErrorToStatus } from '../../lib/controller-helpers.js';

let selectCallIndex = 0;
let selectResponses: (() => unknown)[] = [];

function resetSelectState(): void {
  selectCallIndex = 0;
  selectResponses = [];
}

function pushResponse(value: unknown): void {
  selectResponses.push(() => value);
}

function pushJoinableResponse(value: unknown): void {
  selectResponses.push(() => ({
    _joinable: true,
    innerJoin: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(value),
    }),
  }));
}

const mockSelectWhere = vi.fn().mockImplementation(() => {
  const fn = selectResponses[selectCallIndex];
  selectCallIndex++;
  if (fn) return fn();
  return [];
});

const mockSelectFrom = vi.fn().mockImplementation(() => {
  const fn = selectResponses[selectCallIndex];

  if (fn) {
    const peeked = fn();
    if (peeked && typeof peeked === 'object' && '_joinable' in peeked) {
      selectCallIndex++;
      return peeked;
    }
  }

  // Awaited directly, this consumes the current response; after .where(),
  // mockSelectWhere consumes it instead.
  const fromResult = {
    then: (
      resolve: (val: unknown) => unknown,
      reject?: (err: unknown) => unknown,
    ) => {
      const responseFn = selectResponses[selectCallIndex];
      selectCallIndex++;
      const value = responseFn ? responseFn() : [];
      return Promise.resolve(value).then(resolve, reject);
    },
    where: mockSelectWhere,
    innerJoin: vi.fn().mockReturnValue({
      where: vi.fn().mockImplementation(() => {
        const joinFn = selectResponses[selectCallIndex];
        selectCallIndex++;
        if (joinFn) return joinFn();
        return [];
      }),
    }),
  };

  return fromResult;
});

const mockSelect = vi.fn().mockReturnValue({ from: mockSelectFrom });

const mockReturning = vi.fn();
const mockInsertValues = vi.fn().mockReturnValue({ returning: mockReturning });
const mockInsert = vi.fn().mockReturnValue({ values: mockInsertValues });

const mockDeleteWhere = vi.fn().mockResolvedValue(undefined);
const mockDelete = vi.fn().mockReturnValue({ where: mockDeleteWhere });

const mockDb = {
  select: mockSelect,
  insert: mockInsert,
  delete: mockDelete,
};

vi.mock('../../lib/db.js', () => ({
  db: mockDb,
  default: mockDb,
}));

vi.mock('drizzle-orm', () => ({
  sql: vi.fn(),
  eq: vi.fn((_col: unknown, val: unknown) => ({ type: 'eq', val })),
}));

vi.mock('../../lib/event-emitter.js', () => ({
  emitEvent: vi.fn(),
}));

const { ChannelDependencyService, orderByDependencies } = await import('../channel-dependency.service.js');

const CHANNEL_A = '00000000-0000-0000-0000-00000000000a';
const CHANNEL_B = '00000000-0000-0000-0000-00000000000b';
const CHANNEL_C = '00000000-0000-0000-0000-00000000000c';

beforeEach(() => {
  resetSelectState();
  vi.clearAllMocks();
});

describe('ChannelDependencyService', () => {
  describe('getDependencies', () => {
    it('returns dependency list', async () => {
      pushResponse([{ id: CHANNEL_A }]);
      pushJoinableResponse([{ channelId: CHANNEL_B, channelName: 'Channel B' }]);

      const result = await ChannelDependencyService.getDependencies(CHANNEL_A);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value).toHaveLength(1);
      expect(result.value[0]!.channelName).toBe('Channel B');
    });

    it('returns empty array for no dependencies', async () => {
      pushResponse([{ id: CHANNEL_A }]);
      pushJoinableResponse([]);

      const result = await ChannelDependencyService.getDependencies(CHANNEL_A);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value).toHaveLength(0);
    });

    it('returns NOT_FOUND for missing channel', async () => {
      pushResponse([]);

      const result = await ChannelDependencyService.getDependencies(CHANNEL_A);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toHaveProperty('message', expect.stringContaining('not found'));
    });
  });

  describe('setDependencies', () => {
    it('replaces all dependencies', async () => {
      // Channel, dependency B, every edge for the DAG check (direct from() await), then the new list.
      pushResponse([{ id: CHANNEL_A }]);
      pushResponse([{ id: CHANNEL_B }]);
      pushResponse([]);
      pushJoinableResponse([{ channelId: CHANNEL_B, channelName: 'Channel B' }]);

      const result = await ChannelDependencyService.setDependencies(CHANNEL_A, {
        dependsOnChannelIds: [CHANNEL_B],
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value).toHaveLength(1);
    });

    it('with empty array clears dependencies', async () => {
      pushResponse([{ id: CHANNEL_A }]);
      pushJoinableResponse([]);

      const result = await ChannelDependencyService.setDependencies(CHANNEL_A, {
        dependsOnChannelIds: [],
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value).toHaveLength(0);
      expect(mockDelete).toHaveBeenCalled();
    });

    it('returns NOT_FOUND for missing channel', async () => {
      pushResponse([]);

      const result = await ChannelDependencyService.setDependencies(CHANNEL_A, {
        dependsOnChannelIds: [CHANNEL_B],
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toHaveProperty('message', expect.stringContaining('not found'));
    });

    it('returns NOT_FOUND for missing dependency channel', async () => {
      pushResponse([{ id: CHANNEL_A }]);
      pushResponse([]);

      const result = await ChannelDependencyService.setDependencies(CHANNEL_A, {
        dependsOnChannelIds: [CHANNEL_B],
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toHaveProperty('message', expect.stringContaining('Dependency channel'));
    });

    it('rejects self-dependency', async () => {
      pushResponse([{ id: CHANNEL_A }]);

      const result = await ChannelDependencyService.setDependencies(CHANNEL_A, {
        dependsOnChannelIds: [CHANNEL_A],
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toHaveProperty('message', expect.stringContaining('itself'));
    });

    it('rejects circular dependency (A->B->A)', async () => {
      pushResponse([{ id: CHANNEL_A }]);
      pushResponse([{ id: CHANNEL_B }]);
      // Existing deps: B depends on A (direct from() await)
      pushResponse([{ from: CHANNEL_B, to: CHANNEL_A }]);

      const result = await ChannelDependencyService.setDependencies(CHANNEL_A, {
        dependsOnChannelIds: [CHANNEL_B],
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toHaveProperty('message', expect.stringContaining('Circular dependency'));
    });

    it('fails as the database did, not as a wrong request, when the dependencies cannot be read (#688)', async () => {
      const down = new Error('Failed query (57P01)');
      const unread = Promise.reject(down);
      unread.catch(() => undefined);
      pushResponse([{ id: 'ch-a' }]);
      pushResponse([{ id: 'ch-b' }]);
      pushResponse(unread);

      const result = await ChannelDependencyService.setDependencies('ch-a', { dependsOnChannelIds: ['ch-b'] });

      expect(result.error?.message).toBe('Failed query (57P01)');
      expect(mapErrorToStatus(result.error)).toBe(500);
      expect(mockDelete).not.toHaveBeenCalled();
    });

    it('rejects transitive circular dependency (A->B->C->A)', async () => {
      pushResponse([{ id: CHANNEL_A }]);
      pushResponse([{ id: CHANNEL_B }]);
      // Existing deps: B->C, C->A (direct from() await)
      pushResponse([
        { from: CHANNEL_B, to: CHANNEL_C },
        { from: CHANNEL_C, to: CHANNEL_A },
      ]);

      const result = await ChannelDependencyService.setDependencies(CHANNEL_A, {
        dependsOnChannelIds: [CHANNEL_B],
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toHaveProperty('message', expect.stringContaining('Circular dependency'));
    });

    it('allows valid DAG (A->B, A->C, B->C)', async () => {
      pushResponse([{ id: CHANNEL_A }]);
      pushResponse([{ id: CHANNEL_B }]);
      pushResponse([{ id: CHANNEL_C }]);
      // Existing deps: B->C (direct from() await)
      pushResponse([{ from: CHANNEL_B, to: CHANNEL_C }]);
      pushJoinableResponse([
        { channelId: CHANNEL_B, channelName: 'Channel B' },
        { channelId: CHANNEL_C, channelName: 'Channel C' },
      ]);

      const result = await ChannelDependencyService.setDependencies(CHANNEL_A, {
        dependsOnChannelIds: [CHANNEL_B, CHANNEL_C],
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value).toHaveLength(2);
    });
  });

  describe('getDependents', () => {
    it('returns channels depending on this one', async () => {
      pushResponse([{ id: CHANNEL_B }]);
      pushJoinableResponse([{ channelId: CHANNEL_A, channelName: 'Channel A' }]);

      const result = await ChannelDependencyService.getDependents(CHANNEL_B);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value).toHaveLength(1);
      expect(result.value[0]!.channelName).toBe('Channel A');
    });

    it('returns empty array for no dependents', async () => {
      pushResponse([{ id: CHANNEL_A }]);
      pushJoinableResponse([]);

      const result = await ChannelDependencyService.getDependents(CHANNEL_A);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value).toHaveLength(0);
    });
  });

  describe('validateDAG', () => {
    it('detects direct cycle', async () => {
      // Existing deps: B->A (direct from() await in validateDAG)
      pushResponse([{ from: CHANNEL_B, to: CHANNEL_A }]);

      const result = await ChannelDependencyService.validateDAG(CHANNEL_A, [CHANNEL_B]);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toHaveProperty('message', expect.stringContaining('Circular dependency'));
    });

    it('detects multi-hop cycle', async () => {
      // Existing deps: B->C, C->A (direct from() await in validateDAG)
      pushResponse([
        { from: CHANNEL_B, to: CHANNEL_C },
        { from: CHANNEL_C, to: CHANNEL_A },
      ]);

      const result = await ChannelDependencyService.validateDAG(CHANNEL_A, [CHANNEL_B]);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toHaveProperty('message', expect.stringContaining('Circular dependency'));
    });
  });
});

describe('orderByDependencies', () => {
  const edge = (channelId: string, dependsOnChannelId: string): { channelId: string; dependsOnChannelId: string } =>
    ({ channelId, dependsOnChannelId });

  it('keeps input order when there are no dependencies', () => {
    expect(orderByDependencies(['a', 'b', 'c'], [])).toEqual(['a', 'b', 'c']);
  });

  it('puts a dependency before the channel that needs it', () => {
    expect(orderByDependencies(['a', 'b'], [edge('a', 'b')])).toEqual(['b', 'a']);
  });

  it('orders a chain transitively', () => {
    expect(orderByDependencies(['a', 'b', 'c'], [edge('a', 'b'), edge('b', 'c')])).toEqual(['c', 'b', 'a']);
  });

  it('places a channel after all of its dependencies', () => {
    const order = orderByDependencies(['d', 'a', 'b', 'c'], [edge('d', 'b'), edge('d', 'c'), edge('b', 'a')]);
    expect(order.indexOf('d')).toBeGreaterThan(order.indexOf('b'));
    expect(order.indexOf('d')).toBeGreaterThan(order.indexOf('c'));
    expect(order.indexOf('b')).toBeGreaterThan(order.indexOf('a'));
    expect([...order].sort()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('ignores edges to channels not being deployed', () => {
    expect(orderByDependencies(['a', 'b'], [edge('a', 'disabled'), edge('other', 'b')])).toEqual(['a', 'b']);
  });

  it('keeps every channel when the edges contain a cycle', () => {
    expect(orderByDependencies(['x', 'a', 'b'], [edge('a', 'b'), edge('b', 'a')])).toEqual(['x', 'a', 'b']);
  });
});
