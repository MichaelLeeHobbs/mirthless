import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client.js';

export interface ExtensionInfo {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly type: string;
  readonly description: string;
  readonly capabilities: readonly string[];
}

const EXT_KEYS = {
  all: ['extensions'] as const,
  list: () => [...EXT_KEYS.all, 'list'] as const,
} as const;

export function useExtensions(): ReturnType<typeof useQuery<readonly ExtensionInfo[]>> {
  return useQuery({
    queryKey: EXT_KEYS.list(),
    queryFn: async () => {
      const result = await api.get<readonly ExtensionInfo[]>('/extensions');
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
  });
}
