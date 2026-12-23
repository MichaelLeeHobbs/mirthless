import { keepPreviousData, useMutation, useQuery, useQueryClient, type UseMutationResult, type UseQueryResult } from '@tanstack/react-query';
import type { ReprocessItemPage, ReprocessItemState, ReprocessJobView, ReprocessPreview, ReprocessStartInput } from '@galvanigraph/core-models';
import { api } from '../api/client.js';
import { changeError, mayBeDone } from '../lib/lost-answer.js';
import type { ReprocessRequest } from '../lib/reprocess-job.js';
import { useNotificationStore } from '../stores/notification.store.js';

const RUNNING_MS = 2_000;
/** Somebody else can start one. */
const IDLE_MS = 30_000;

export const REPROCESS_KEYS = {
  job: (channelId: string) => ['reprocess-jobs', channelId] as const,
  latest: (channelId: string) => ['reprocess-jobs', channelId, 'latest'] as const,
  items: (channelId: string, jobId: string, page: number, state: ReprocessItemState | '') => ['reprocess-jobs', channelId, jobId, 'items', page, state] as const,
};

const pathOf = (channelId: string): string => `/channels/${channelId}/reprocess-jobs`;

/** Asked for by hand and never again by itself: the server records each look as a search of messages. */
export function useReprocessPreview(channelId: string): UseMutationResult<ReprocessPreview, Error, ReprocessRequest> {
  return useMutation({
    mutationFn: async (request: ReprocessRequest) => {
      const result = await api.post<ReprocessPreview>(`${pathOf(channelId)}/preview`, request);
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
  });
}

export function useStartReprocess(channelId: string): UseMutationResult<unknown, Error, ReprocessRequest & Pick<ReprocessStartInput, 'ratePerMinute' | 'confirmed'>> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input) => {
      const result = await api.post(pathOf(channelId), input);
      if (!result.success) {
        const error = changeError(result.error);
        throw mayBeDone(error) ? new Error('It is not known whether the job was started. The message list shows a job that runs: look there first.') : error;
      }
      return result.data;
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: REPROCESS_KEYS.job(channelId) }),
  });
}

export function useLatestReprocessJob(channelId: string, enabled: boolean): UseQueryResult<ReprocessJobView | null> {
  return useQuery({
    queryKey: REPROCESS_KEYS.latest(channelId),
    queryFn: async () => {
      const result = await api.get<ReprocessJobView | null>(`${pathOf(channelId)}/latest`);
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
    enabled,
    refetchInterval: (query) => (query.state.data?.state === 'RUNNING' ? RUNNING_MS : IDLE_MS),
  });
}

export function useReprocessItems(channelId: string, job: ReprocessJobView, page: number, state: ReprocessItemState | ''): UseQueryResult<ReprocessItemPage> {
  return useQuery({
    queryKey: REPROCESS_KEYS.items(channelId, job.id, page, state),
    queryFn: async () => {
      const result = await api.get<ReprocessItemPage>(`${pathOf(channelId)}/${job.id}/items?page=${String(page + 1)}${state === '' ? '' : `&state=${state}`}`);
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
    placeholderData: keepPreviousData,
    // A page that was read before is of another moment of the job.
    staleTime: 0,
    refetchInterval: job.state === 'RUNNING' ? RUNNING_MS : false,
  });
}

export function useCancelReprocess(channelId: string): UseMutationResult<void, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (jobId: string) => {
      const result = await api.post(`${pathOf(channelId)}/${jobId}/cancel`, {});
      if (!result.success) throw changeError(result.error);
    },
    onError: (error) => {
      useNotificationStore.getState().notify(mayBeDone(error) ? 'It is not known whether the job was cancelled. Look at it again.' : `The job was not cancelled: ${error.message}`, 'error');
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: REPROCESS_KEYS.job(channelId) }),
  });
}
