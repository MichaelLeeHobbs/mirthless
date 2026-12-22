import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client.js';
import { PRUNER_KEYS as PRUNER_SETTINGS } from '../lib/settings-catalog.js';
import { showSavedSettings } from './use-settings.js';

interface PrunerScheduleStatus {
  readonly enabled: boolean;
  readonly cronExpression: string;
  readonly lastRunAt: string | null;
  readonly lastRunResult: (PruneAllResult & {
    /** The run as a whole: nothing is known of what it did. */
    readonly failed: boolean;
    readonly completedAt: string;
  }) | null;
}

/** A field left out stays as the server has it. */
interface UpdatePrunerScheduleInput {
  readonly enabled?: boolean;
  readonly cronExpression?: string;
}

interface PruneAllResult {
  readonly channelsPruned: number;
  readonly totalDeleted: number;
  readonly expiredRecordsDeleted: number;
  /** False when the time was up first, or it failed. */
  readonly expiredRecordsComplete: boolean;
  readonly expiredRecordsFailed: boolean;
  /** Channels whose prune failed; the others were still pruned. */
  readonly failedChannelIds: readonly string[];
}

const PRUNER_KEYS = {
  all: ['pruner'] as const,
  status: () => [...PRUNER_KEYS.all, 'status'] as const,
} as const;

async function readPrunerStatus(): Promise<PrunerScheduleStatus> {
  const result = await api.get<PrunerScheduleStatus>('/admin/prune/schedule');
  if (!result.success) throw new Error(result.error.message);
  return result.data;
}

export function usePrunerStatus(enabled: boolean): ReturnType<typeof useQuery<PrunerScheduleStatus>> {
  return useQuery({
    queryKey: PRUNER_KEYS.status(),
    queryFn: readPrunerStatus,
    refetchInterval: 30_000,
    enabled,
  });
}

export function useUpdatePrunerSchedule(): ReturnType<typeof useMutation<PrunerScheduleStatus, Error, UpdatePrunerScheduleInput>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ enabled, cronExpression }: UpdatePrunerScheduleInput) => {
      // The server takes both, and what this page last read can be old: a save must not turn the pruner on again.
      const stored = enabled === undefined || cronExpression === undefined ? await readPrunerStatus() : undefined;
      const result = await api.put<PrunerScheduleStatus>('/admin/prune/schedule', {
        enabled: enabled ?? stored?.enabled, cronExpression: cronExpression ?? stored?.cronExpression,
      });
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
    onSuccess: (saved) => {
      const { enabled, cronExpression } = saved;
      queryClient.setQueryData(PRUNER_KEYS.status(), saved);
      showSavedSettings(queryClient, [
        { key: PRUNER_SETTINGS.enabled, value: String(enabled) },
        { key: PRUNER_SETTINGS.cron, value: cronExpression },
      ]);
      void queryClient.invalidateQueries({ queryKey: PRUNER_KEYS.all });
    },
  });
}

export function useRunPrunerNow(): ReturnType<typeof useMutation<PruneAllResult, Error>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async () => {
      const result = await api.post<PruneAllResult>('/admin/prune', {});
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: PRUNER_KEYS.all });
    },
  });
}
