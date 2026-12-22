import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client.js';
import { unsentMessageKeeper, type KeepUnsent } from '../lib/unsent-messages.js';
import { useNotificationStore } from '../stores/notification.store.js';

export interface ChannelStatus {
  readonly channelId: string;
  readonly state: string;
}

export const DEPLOYMENT_KEYS = {
  all: ['deployment'] as const,
  statuses: () => [...DEPLOYMENT_KEYS.all, 'statuses'] as const,
  status: (id: string) => [...DEPLOYMENT_KEYS.all, 'status', id] as const,
} as const;

/** WebSocket events refresh it; the 60 s poll is the fallback. */
export function useAllDeploymentStatuses(): ReturnType<typeof useQuery<readonly ChannelStatus[]>> {
  return useQuery({
    queryKey: DEPLOYMENT_KEYS.statuses(),
    queryFn: async () => {
      const result = await api.get<readonly ChannelStatus[]>('/channels/status');
      if (!result.success) {
        throw new Error(result.error.message);
      }
      return result.data;
    },
    refetchInterval: 60_000,
  });
}

type DeploymentAction = 'deploy' | 'undeploy' | 'redeploy' | 'start' | 'stop' | 'halt' | 'pause' | 'resume';

interface DeploymentInput {
  readonly channelId: string;
  readonly action: DeploymentAction;
}

export function useDeploymentAction(): ReturnType<typeof useMutation<ChannelStatus, Error, DeploymentInput>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ channelId, action }: DeploymentInput) => {
      const result = await api.post<ChannelStatus>(`/channels/${channelId}/${action}`, {});
      if (!result.success) {
        throw new Error(result.error.message);
      }
      return result.data;
    },
    onSuccess: async (_data, { action }) => {
      const actionLabels: Record<DeploymentAction, string> = {
        deploy: 'deployed',
        undeploy: 'undeployed',
        redeploy: 'redeployed',
        start: 'started',
        stop: 'stopped',
        halt: 'halted',
        pause: 'paused',
        resume: 'resumed',
      };
      useNotificationStore.getState().notify(`Channel ${actionLabels[action]}`, 'success');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: DEPLOYMENT_KEYS.statuses() }),
        queryClient.invalidateQueries({ queryKey: ['statistics'] }),
      ]);
    },
    onError: (err: Error) => {
      useNotificationStore.getState().notify(err.message || 'Deployment action failed', 'error');
    },
  });
}

interface SendMessageInput {
  readonly channelId: string;
  readonly channelName: string;
  readonly content: string;
}

interface SendMessageResult {
  readonly messageId: number;
}

/** The channel must be deployed and started. */
export function useSendMessage(): ReturnType<typeof useMutation<SendMessageResult, Error, SendMessageInput, KeepUnsent>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ channelId, content }: SendMessageInput) => {
      const result = await api.post<SendMessageResult>(`/channels/${channelId}/send-message`, { content });
      if (!result.success) {
        throw new Error(result.error.message);
      }
      return result.data;
    },
    onMutate: ({ channelId }) => unsentMessageKeeper(channelId),
    // Here and not at the call, whose callbacks are dropped when the dialog is gone.
    onSuccess: async () => {
      useNotificationStore.getState().notify('Message sent successfully', 'success');
      await queryClient.invalidateQueries({ queryKey: ['statistics'] });
    },
    onError: (error, { channelName, content }, keep) => {
      const kept = keep?.(content) === true ? ' Send Message still has its text.' : '';
      useNotificationStore.getState().notify(`The message to ${channelName} was not sent.${kept} ${error.message}`, 'error');
    },
  });
}
