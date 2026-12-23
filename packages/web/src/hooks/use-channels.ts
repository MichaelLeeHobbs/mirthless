import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { CreateChannelInput, TextReplacement, UpdateChannelInput } from '@galvanigraph/core-models';
import { api } from '../api/client.js';
import { GROUP_KEYS } from './use-channel-groups.js';
import { REV_KEYS } from './use-channel-revisions.js';
import { STATS_KEYS } from './use-statistics.js';

// Mirror the server's ChannelSummary and ChannelDetail.

export interface ChannelSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly enabled: boolean;
  readonly revision: number;
  readonly inboundDataType: string;
  readonly outboundDataType: string;
  readonly sourceConnectorType: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ChannelDetail extends ChannelSummary {
  readonly responseMode: string;
  readonly responseConnectorName: string | null;
  readonly initialState: string;
  readonly messageStorageMode: string;
  readonly encryptData: boolean;
  readonly removeContentOnCompletion: boolean;
  readonly removeAttachmentsOnCompletion: boolean;
  readonly pruningEnabled: boolean;
  readonly pruningMaxAgeDays: number | null;
  readonly pruningArchiveEnabled: boolean;
  readonly scriptTimeoutSeconds: number;
  readonly sourceConnectorProperties: Record<string, unknown>;
  readonly scripts: ReadonlyArray<{
    readonly id: string;
    readonly scriptType: string;
    readonly script: string;
    /** JAVASCRIPT or TYPESCRIPT; absent reads as JavaScript. */
    readonly language?: string;
  }>;
  readonly destinations: ReadonlyArray<{
    readonly id: string;
    readonly metaDataId: number;
    readonly name: string;
    readonly enabled: boolean;
    readonly connectorType: string;
    readonly properties: Record<string, unknown>;
    readonly queueMode: string;
    readonly retryCount: number;
    readonly retryIntervalMs: number;
    readonly rotateQueue: boolean;
    readonly queueThreadCount: number;
    readonly waitForPrevious: boolean;
    // Per-destination response transformer script (CONTENT_TYPE.RESPONSE_TRANSFORMED).
    // Optional until the server projects it; read defensively.
    readonly responseTransformer?: string | null;
    readonly responseTransformerLanguage?: string;
  }>;
  readonly metadataColumns: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly dataType: string;
    readonly mappingExpression: string | null;
  }>;
  readonly tags: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly color: string | null;
  }>;
  readonly filters: ReadonlyArray<{
    readonly id: string;
    readonly connectorId: string | null;
    readonly rules: ReadonlyArray<{
      readonly id: string;
      readonly key: string;
      readonly sequenceNumber: number;
      readonly enabled: boolean;
      readonly name: string | null;
      readonly operator: string;
      readonly type: string;
      readonly script: string | null;
      readonly language?: string;
      readonly field: string | null;
      readonly condition: string | null;
      readonly values: ReadonlyArray<string> | null;
    }>;
  }>;
  readonly transformers: ReadonlyArray<{
    readonly id: string;
    readonly connectorId: string | null;
    readonly inboundDataType: string;
    readonly outboundDataType: string;
    readonly inboundProperties: Record<string, unknown>;
    readonly outboundProperties: Record<string, unknown>;
    readonly inboundTemplate: string | null;
    readonly outboundTemplate: string | null;
    readonly steps: ReadonlyArray<{
      readonly id: string;
      readonly key: string;
      readonly sequenceNumber: number;
      readonly enabled: boolean;
      readonly name: string | null;
      readonly type: string;
      readonly script: string | null;
      readonly language?: string;
      readonly sourceField: string | null;
      readonly targetField: string | null;
      readonly defaultValue: string | null;
      readonly targetMap: string | null;
      readonly replacements: readonly TextReplacement[] | null;
    }>;
  }>;
}

interface ChannelListResponse {
  readonly data: ReadonlyArray<ChannelSummary>;
  readonly pagination: {
    readonly page: number;
    readonly pageSize: number;
    readonly total: number;
    readonly totalPages: number;
  };
}

const CHANNEL_KEYS = {
  all: ['channels'] as const,
  lists: () => [...CHANNEL_KEYS.all, 'list'] as const,
  details: () => [...CHANNEL_KEYS.all, 'detail'] as const,
  detail: (id: string) => [...CHANNEL_KEYS.details(), id] as const,
} as const;

/** The most the server gives at once. */
const PAGE_SIZE = 100;

async function readEveryChannel(): Promise<readonly ChannelSummary[]> {
  // By id: a channel created between two pages moves one it already read to the next.
  const channels = new Map<string, ChannelSummary>();
  let totalPages = 1;
  for (let page = 1; page <= totalPages; page++) {
    const result = await api.get<ChannelListResponse>(`/channels?page=${String(page)}&pageSize=${String(PAGE_SIZE)}`);
    if (!result.success) {
      throw new Error(result.error.message);
    }
    for (const channel of result.data.data) channels.set(channel.id, channel);
    totalPages = result.data.pagination.totalPages;
  }
  return [...channels.values()];
}

/** Every channel the reader may see, by name. */
export function useChannels(): ReturnType<typeof useQuery<readonly ChannelSummary[]>> {
  return useQuery({ queryKey: CHANNEL_KEYS.lists(), queryFn: readEveryChannel });
}

export function useChannel(id: string | null): ReturnType<typeof useQuery<ChannelDetail>> {
  return useQuery({
    queryKey: CHANNEL_KEYS.detail(id ?? ''),
    queryFn: async () => {
      const result = await api.get<ChannelDetail>(`/channels/${id!}`);
      if (!result.success) {
        throw new Error(result.error.message);
      }
      return result.data;
    },
    enabled: id !== null,
  });
}

export function useCreateChannel(): ReturnType<typeof useMutation<ChannelDetail, Error, CreateChannelInput>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: CreateChannelInput) => {
      const result = await api.post<ChannelDetail>('/channels', input);
      if (!result.success) {
        throw new Error(result.error.message);
      }
      return result.data;
    },
    onSuccess: async () => {
      // The server puts a new channel in a group, which decides what the dashboard offers on it.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: CHANNEL_KEYS.lists() }),
        queryClient.invalidateQueries({ queryKey: GROUP_KEYS.all }),
      ]);
    },
  });
}

export function useUpdateChannel(): ReturnType<typeof useMutation<ChannelDetail, Error, { id: string; input: UpdateChannelInput }>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, input }: { id: string; input: UpdateChannelInput }) => {
      const result = await api.put<ChannelDetail>(`/channels/${id}`, input);
      if (!result.success) {
        throw new Error(result.error.message);
      }
      return result.data;
    },
    onSuccess: async (_data, variables) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: CHANNEL_KEYS.lists() }),
        queryClient.invalidateQueries({ queryKey: CHANNEL_KEYS.detail(variables.id) }),
        queryClient.invalidateQueries({ queryKey: REV_KEYS.list(variables.id) }),
      ]);
    },
  });
}

/** The server soft-deletes. */
export function useDeleteChannel(): ReturnType<typeof useMutation<void, Error, string>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      const result = await api.delete<void>(`/channels/${id}`);
      if (!result.success) {
        throw new Error(result.error.message);
      }
    },
    onSuccess: async () => {
      // The dashboard lists channels from the statistics query and counts them in the groups' one.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: CHANNEL_KEYS.lists() }),
        queryClient.invalidateQueries({ queryKey: STATS_KEYS.all }),
        queryClient.invalidateQueries({ queryKey: GROUP_KEYS.all }),
      ]);
    },
  });
}

export function useCloneChannel(): ReturnType<typeof useMutation<ChannelDetail, Error, { id: string; name: string; groupId?: string }>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, name, groupId }: { id: string; name: string; groupId?: string }) => {
      const result = await api.post<ChannelDetail>(`/channels/${id}/clone`, { name, ...(groupId === undefined ? {} : { groupId }) });
      if (!result.success) {
        throw new Error(result.error.message);
      }
      return result.data;
    },
    onSuccess: async () => {
      // The server puts a new channel in a group, which decides what the dashboard offers on it.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: CHANNEL_KEYS.lists() }),
        queryClient.invalidateQueries({ queryKey: GROUP_KEYS.all }),
      ]);
    },
  });
}

export function useToggleChannelEnabled(): ReturnType<typeof useMutation<ChannelDetail, Error, { id: string; enabled: boolean }>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, enabled }: { id: string; enabled: boolean }) => {
      const result = await api.patch<ChannelDetail>(`/channels/${id}/enabled`, { enabled });
      if (!result.success) {
        throw new Error(result.error.message);
      }
      return result.data;
    },
    onSuccess: async (_data, variables) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: CHANNEL_KEYS.lists() }),
        queryClient.invalidateQueries({ queryKey: CHANNEL_KEYS.detail(variables.id) }),
      ]);
    },
  });
}
