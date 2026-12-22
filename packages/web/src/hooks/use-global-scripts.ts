import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { UpdateGlobalScriptsInput } from '@galvanigraph/core-models';
import { api, type GlobalScriptsData } from '../api/client.js';

const GS_KEYS = {
  all: ['global-scripts'] as const,
} as const;

export function useGlobalScripts(): ReturnType<typeof useQuery<GlobalScriptsData>> {
  return useQuery({
    queryKey: GS_KEYS.all,
    queryFn: async () => {
      const result = await api.get<GlobalScriptsData>('/global-scripts');
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
  });
}

export function useUpdateGlobalScripts(): ReturnType<typeof useMutation<GlobalScriptsData, Error, UpdateGlobalScriptsInput>> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: UpdateGlobalScriptsInput) => {
      const result = await api.put<GlobalScriptsData>('/global-scripts', input);
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
    onSuccess: (saved) => {
      // The page shows this until the scripts are read again, which can fail.
      queryClient.setQueryData(GS_KEYS.all, saved);
    },
    // After a conflict too: the page opened again then shows the version that came between.
    onSettled: () => queryClient.invalidateQueries({ queryKey: GS_KEYS.all }),
  });
}
