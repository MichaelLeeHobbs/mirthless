import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { useChannels, useCloneChannel, useCreateChannel, useDeleteChannel, useUpdateChannel } from '../use-channels.js';
import { useChannelRevisions } from '../use-channel-revisions.js';
import { GROUP_KEYS, useGroupMemberships } from '../use-channel-groups.js';
import { STATS_KEYS } from '../use-statistics.js';

const deleteMock = vi.fn();
const getMock = vi.fn();
const postMock = vi.fn();
const putMock = vi.fn();

vi.mock('../../api/client.js', () => ({
  api: {
    delete: (path: string) => deleteMock(path),
    get: (path: string) => getMock(path),
    post: (path: string) => postMock(path),
    put: (path: string) => putMock(path),
  },
  apiFetch: vi.fn(),
}));

function setup(): { client: QueryClient; wrapper: (props: { children: ReactNode }) => ReactNode } {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }): ReactNode =>
    createElement(QueryClientProvider, { client }, children);
  return { client, wrapper };
}

describe('useChannels (#598)', () => {
  const page = (names: readonly string[], totalPages: number): unknown => ({
    success: true, data: { data: names.map((name) => ({ id: name, name })), pagination: { page: 1, pageSize: 100, total: 0, totalPages } },
  });
  beforeEach(() => { getMock.mockReset(); });

  it('reads every page, and gives a channel once that another one moved to the next page', async () => {
    const pages: Record<string, unknown> = {
      '/channels?page=1&pageSize=100': page(['a', 'b'], 3), '/channels?page=2&pageSize=100': page(['b', 'c'], 3), '/channels?page=3&pageSize=100': page(['d'], 3),
    };
    getMock.mockImplementation((path: string) => Promise.resolve(pages[path]));
    const { result } = renderHook(() => useChannels(), { wrapper: setup().wrapper });
    await waitFor(() => { expect(result.current.data?.map((c) => c.name)).toEqual(['a', 'b', 'c', 'd']); });
    expect(getMock).toHaveBeenCalledTimes(3);
  });

  it('asks once when there is no channel', async () => {
    getMock.mockResolvedValue(page([], 0));
    const { result } = renderHook(() => useChannels(), { wrapper: setup().wrapper });
    await waitFor(() => { expect(result.current.data).toEqual([]); });
    expect(getMock).toHaveBeenCalledTimes(1);
  });

  it('fails rather than give some of the channels when a page cannot be read', async () => {
    getMock.mockResolvedValueOnce(page(['a'], 2)).mockResolvedValueOnce({ success: false, error: { code: 'INTERNAL', message: 'down' } });
    const { result } = renderHook(() => useChannels(), { wrapper: setup().wrapper });
    await waitFor(() => { expect(result.current.error?.message).toBe('down'); });
    expect(result.current.data).toBeUndefined();
  });
});

it('reads the revisions of a channel again after a save, which keeps one', async () => {
  let revisions = [{ revision: 1 }];
  getMock.mockImplementation(() => Promise.resolve({ success: true, data: revisions }));
  putMock.mockResolvedValue({ success: true, data: { id: 'c1' } });
  const { result } = renderHook(() => ({ revisions: useChannelRevisions('c1'), save: useUpdateChannel() }), { wrapper: setup().wrapper });
  await waitFor(() => { expect(result.current.revisions.data).toHaveLength(1); });
  revisions = [{ revision: 2 }, { revision: 1 }];
  await act(async () => { await result.current.save.mutateAsync({ id: 'c1', input: { revision: 1 } }); });
  await waitFor(() => { expect(result.current.revisions.data).toHaveLength(2); });
});

// A person's rights on a channel follow its groups, so one the page has not read has no actions (#624).
describe('the groups of a channel that is new to the page', () => {
  beforeEach(() => { postMock.mockReset().mockResolvedValue({ success: true, data: { id: 'c2' } }); });
  afterEach(() => { vi.useRealTimers(); });

  it('are read after a clone', async () => {
    const { client, wrapper } = setup();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useCloneChannel(), { wrapper });
    await result.current.mutateAsync({ id: 'c1', name: 'Copy' });
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([['channels', 'list'], GROUP_KEYS.all]);
  });

  it('are read after a create', async () => {
    const { client, wrapper } = setup();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useCreateChannel(), { wrapper });
    await result.current.mutateAsync({} as Parameters<typeof result.current.mutateAsync>[0]);
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([['channels', 'list'], GROUP_KEYS.all]);
  });

  it('are read within a minute of a change that someone else made', async () => {
    vi.useFakeTimers();
    getMock.mockReset().mockResolvedValue({ success: true, data: [] });
    const { wrapper } = setup();
    const { result } = renderHook(() => useGroupMemberships(), { wrapper });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.data).toEqual([]);
    getMock.mockResolvedValue({ success: true, data: [{ channelGroupId: 'g1', channelId: 'c1' }] });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_001); });
    expect(result.current.data).toEqual([{ channelGroupId: 'g1', channelId: 'c1' }]);
  });
});

describe('useDeleteChannel', () => {
  beforeEach(() => { deleteMock.mockReset(); });

  it('refreshes the channel list, the dashboard statistics and the counts of the groups after deleting', async () => {
    deleteMock.mockResolvedValue({ success: true, data: undefined });
    const { client, wrapper } = setup();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useDeleteChannel(), { wrapper });

    await result.current.mutateAsync('c1');

    expect(deleteMock).toHaveBeenCalledWith('/channels/c1');
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['channels', 'list'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: STATS_KEYS.all });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: GROUP_KEYS.all });
  });

  it('throws with the server message and refreshes nothing on failure', async () => {
    deleteMock.mockResolvedValue({ success: false, error: { code: 'NOT_FOUND', message: 'gone' } });
    const { client, wrapper } = setup();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useDeleteChannel(), { wrapper });

    await expect(result.current.mutateAsync('c1')).rejects.toThrow('gone');
    expect(invalidate).not.toHaveBeenCalled();
  });
});
