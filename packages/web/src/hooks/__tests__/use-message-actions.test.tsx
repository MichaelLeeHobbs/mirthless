import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { useResendDestination } from '../use-message-actions.js';

const postMock = vi.fn();

vi.mock('../../api/client.js', () => ({
  api: {
    post: (path: string, body: unknown) => postMock(path, body),
  },
  apiFetch: vi.fn(),
}));

function wrapper({ children }: { children: ReactNode }): ReactNode {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return createElement(QueryClientProvider, { client }, children);
}

describe('useResendDestination', () => {
  beforeEach(() => { postMock.mockReset(); });

  it('POSTs to the per-connector resend endpoint', async () => {
    postMock.mockResolvedValue({ success: true, data: { messageId: 9, metaDataId: 2, status: 'QUEUED' } });
    const { result } = renderHook(() => useResendDestination(), { wrapper });

    const res = await result.current.mutateAsync({ channelId: 'c1', messageId: 9, metaDataId: 2 });

    expect(postMock).toHaveBeenCalledWith('/channels/c1/messages/9/connectors/2/resend', {});
    expect(res.status).toBe('QUEUED');
  });

  it('throws with the server message on failure', async () => {
    postMock.mockResolvedValue({ success: false, error: { code: 'CONFLICT', message: 'Not queue-enabled' } });
    const { result } = renderHook(() => useResendDestination(), { wrapper });
    await expect(result.current.mutateAsync({ channelId: 'c1', messageId: 1, metaDataId: 1 })).rejects.toThrow('Not queue-enabled');
  });
});
