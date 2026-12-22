import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api, apiFetch } from '../api/client.js';
import { changeError } from '../lib/lost-answer.js';
import { deleteNotice } from '../lib/message-delete.js';
import { bulkReprocessFailure, reprocessFailure, reprocessNotice, resendFailure } from '../lib/message-reprocess.js';
import { useNotificationStore } from '../stores/notification.store.js';
import { SEARCH_KEYS } from './use-cross-channel-search.js';
import { MESSAGE_KEYS } from './use-messages.js';

interface ReprocessResult {
  readonly messageId: number;
  readonly newMessageId: number;
}

export interface BulkDeleteResult {
  readonly deletedCount: number;
  /** Still being processed or sent, so not deleted. */
  readonly refusedIds: readonly number[];
}

export interface BulkReprocessItemResult {
  readonly messageId: number;
  readonly newMessageId?: number;
  readonly error?: string;
  readonly code?: string;
}

export interface BulkReprocessResult {
  readonly requested: number;
  readonly reprocessed: number;
  readonly results: readonly BulkReprocessItemResult[];
}

export interface ResendDestinationResult {
  readonly messageId: number;
  readonly metaDataId: number;
  readonly status: 'QUEUED';
}

/** After a change that failed too: it can have been made all the same. */
async function readMessagesAgain(queryClient: QueryClient): Promise<void> {
  await Promise.all([MESSAGE_KEYS.all, SEARCH_KEYS.all].map((queryKey) => queryClient.invalidateQueries({ queryKey })));
}

export function useReprocessMessage(): ReturnType<typeof useMutation<ReprocessResult, Error, { channelId: string; messageId: number }>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ channelId, messageId }: { channelId: string; messageId: number }) => {
      const result = await api.post<ReprocessResult>(
        `/channels/${channelId}/messages/${String(messageId)}/reprocess`,
        {},
      );
      if (!result.success) throw changeError(result.error);
      return result.data;
    },
    // Said here, as for the others below, not at the call: its callbacks are dropped when the page is left or another message is reprocessed meanwhile.
    onSuccess: (_result, { messageId }) => {
      useNotificationStore.getState().notify(`Message ${String(messageId)} reprocessed`, 'success');
      return readMessagesAgain(queryClient);
    },
    onError: (error, { messageId }) => {
      useNotificationStore.getState().notify(reprocessFailure(error, messageId), 'error');
      void readMessagesAgain(queryClient);
    },
  });
}

export function useBulkDeleteMessages(): ReturnType<typeof useMutation<BulkDeleteResult, Error, { channelId: string; messageIds: readonly number[] }>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ channelId, messageIds }: { channelId: string; messageIds: readonly number[] }) => {
      const result = await apiFetch<BulkDeleteResult>(
        `/channels/${channelId}/messages/bulk`,
        { method: 'DELETE', body: { messageIds } },
      );
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
    onSuccess: (result) => {
      useNotificationStore.getState().notify(...deleteNotice(result));
      return readMessagesAgain(queryClient);
    },
    onError: (error) => {
      useNotificationStore.getState().notify(`Delete failed: ${error.message}`, 'error');
      void readMessagesAgain(queryClient);
    },
  });
}

export function useBulkReprocessMessages(): ReturnType<typeof useMutation<BulkReprocessResult, Error, { channelId: string; messageIds: readonly number[] }>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ channelId, messageIds }: { channelId: string; messageIds: readonly number[] }) => {
      const result = await api.post<BulkReprocessResult>(
        `/channels/${channelId}/messages/bulk-reprocess`,
        { messageIds: [...messageIds] },
      );
      if (!result.success) throw changeError(result.error);
      return result.data;
    },
    onSuccess: (result) => {
      useNotificationStore.getState().notify(...reprocessNotice(result));
      return readMessagesAgain(queryClient);
    },
    onError: (error, { messageIds }) => {
      useNotificationStore.getState().notify(bulkReprocessFailure(error, messageIds.length), 'error');
      void readMessagesAgain(queryClient);
    },
  });
}

export function useResendDestination(): ReturnType<typeof useMutation<ResendDestinationResult, Error, { channelId: string; messageId: number; metaDataId: number }>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ channelId, messageId, metaDataId }: { channelId: string; messageId: number; metaDataId: number }) => {
      const result = await api.post<ResendDestinationResult>(
        `/channels/${channelId}/messages/${String(messageId)}/connectors/${String(metaDataId)}/resend`,
        {},
      );
      if (!result.success) throw changeError(result.error);
      return result.data;
    },
    onSuccess: (_result, { messageId, metaDataId }) => {
      useNotificationStore.getState().notify(`Message ${String(messageId)} was queued again for destination ${String(metaDataId)}`, 'success');
      return readMessagesAgain(queryClient);
    },
    onError: (error, { messageId, metaDataId }) => {
      useNotificationStore.getState().notify(resendFailure(error, messageId, metaDataId), 'error');
      void readMessagesAgain(queryClient);
    },
  });
}
