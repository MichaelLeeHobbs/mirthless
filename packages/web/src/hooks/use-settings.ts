import { useQuery, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { UpsertSettingInput, BulkUpsertSettingsInput } from '@galvanigraph/core-models';
import { api, type SettingDetail } from '../api/client.js';

const SETTING_KEYS = {
  all: ['settings'] as const,
  list: (category?: string) => [...SETTING_KEYS.all, 'list', { category }] as const,
  detail: (key: string) => [...SETTING_KEYS.all, 'detail', key] as const,
} as const;

/** What was saved is shown until the settings are read again, which can fail. */
export function showSavedSettings(queryClient: QueryClient, saved: ReadonlyArray<Pick<SettingDetail, 'key' | 'value' | 'revision'>>): void {
  const byKey = new Map(saved.map((s) => [s.key, s]));
  queryClient.setQueriesData<readonly SettingDetail[]>({ queryKey: [...SETTING_KEYS.all, 'list'] }, (list) => (
    list?.map((s) => ({ ...s, ...byKey.get(s.key) }))
  ));
}

/** After a conflict the page shows the value that came between, beside what was typed. */
export function readSettingsAgain(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: SETTING_KEYS.all });
}

export function useSettings(
  category?: string,
): ReturnType<typeof useQuery<readonly SettingDetail[]>> {
  return useQuery({
    queryKey: SETTING_KEYS.list(category),
    queryFn: async () => {
      const qs = category ? `?category=${encodeURIComponent(category)}` : '';
      const result = await api.get<readonly SettingDetail[]>(`/settings${qs}`);
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
  });
}

export function useSetting(
  key: string | null,
): ReturnType<typeof useQuery<SettingDetail>> {
  return useQuery({
    queryKey: SETTING_KEYS.detail(key ?? ''),
    queryFn: async () => {
      const result = await api.get<SettingDetail>(`/settings/${encodeURIComponent(key!)}`);
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
    enabled: key !== null,
  });
}

export function useUpsertSetting(): ReturnType<typeof useMutation<SettingDetail, Error, UpsertSettingInput>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: UpsertSettingInput) => {
      const result = await api.put<SettingDetail>(`/settings/${encodeURIComponent(input.key)}`, input);
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: SETTING_KEYS.all });
    },
  });
}

export function useBulkUpsertSettings(): ReturnType<typeof useMutation<readonly SettingDetail[], Error, BulkUpsertSettingsInput>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: BulkUpsertSettingsInput) => {
      const result = await api.put<readonly SettingDetail[]>('/settings/bulk', input);
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
    onSuccess: async (saved) => {
      showSavedSettings(queryClient, saved);
      await queryClient.invalidateQueries({ queryKey: SETTING_KEYS.all });
    },
    onError: () => { readSettingsAgain(queryClient); },
  });
}

export function useDeleteSetting(): ReturnType<typeof useMutation<void, Error, string>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (key: string) => {
      const result = await api.delete<void>(`/settings/${encodeURIComponent(key)}`);
      if (!result.success) throw new Error(result.error.message);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: SETTING_KEYS.all });
    },
  });
}
