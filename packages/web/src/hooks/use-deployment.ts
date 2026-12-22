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

/** Codes under which the channel may have the message all the same: no answer, one that cannot be read, or an error along the way. */
const MAY_HAVE_ARRIVED: ReadonlySet<string> = new Set(['NETWORK_ERROR', 'PARSE_ERROR', 'INTERNAL']);

/** The server's answer that it did not take the message. */
class SendRefusedError extends Error {}

interface SendMessageResult {
  readonly messageId: number;
  readonly status: 'PROCESSED' | 'FILTERED' | 'ERROR';
  readonly destinationFailed?: boolean;
}

/** The channel must be deployed and started. */
export function useSendMessage(): ReturnType<typeof useMutation<SendMessageResult, Error, SendMessageInput, KeepUnsent>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ channelId, content }: SendMessageInput) => {
      const result = await api.post<SendMessageResult>(`/channels/${channelId}/send-message`, { content });
      if (!result.success) {
        throw MAY_HAVE_ARRIVED.has(result.error.code) ? new Error(result.error.message) : new SendRefusedError(result.error.message);
      }
      return result.data;
    },
    onMutate: ({ channelId }) => unsentMessageKeeper(channelId),
    // Here and not at the call, whose callbacks are dropped when the dialog is gone.
    onSuccess: async ({ messageId, status, destinationFailed }, { channelName }) => {
      const { notify } = useNotificationStore.getState();
      if (status === 'ERROR' || destinationFailed === true) notify(`${channelName} took the message, but it failed there. See message ${String(messageId)} of the channel.`, 'error');
      else notify('Message sent successfully', 'success');
      await queryClient.invalidateQueries({ queryKey: ['statistics'] });
    },
    onError: (error, { channelName, content }, keep) => {
      const mayHaveArrived = !(error instanceof SendRefusedError);
      const { notify } = useNotificationStore.getState();
      if (keep?.({ content, mayHaveArrived }) !== true) {
        // Someone else may be signed in by now, who need not know the channel.
        notify(`A message sent before the sign-in ${mayHaveArrived ? 'may not have arrived' : 'was not sent'}.`, 'error');
        return;
      }
      const outcome = mayHaveArrived ? `It is not known whether the message to ${channelName} arrived.` : `The message to ${channelName} was not sent.`;
      notify(`${outcome} Send Message still has its text. ${error.message}`, 'error');
    },
  });
}
