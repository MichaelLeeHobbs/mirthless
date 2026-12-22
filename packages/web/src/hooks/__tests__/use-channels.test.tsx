import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { useChannels, useDeleteChannel } from '../use-channels.js';
import { GROUP_KEYS } from '../use-channel-groups.js';
import { STATS_KEYS } from '../use-statistics.js';

const deleteMock = vi.fn();
const getMock = vi.fn();

vi.mock('../../api/client.js', () => ({
  api: {
    delete: (path: string) => deleteMock(path),
    get: (path: string) => getMock(path),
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
