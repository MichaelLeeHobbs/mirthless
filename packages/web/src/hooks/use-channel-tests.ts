// A case that is tried, and any result, can be PHI: `gcTime: 0` keeps them out of the caches once nothing shows them.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CreateTestCaseInput, RunTestCasesInput, TestCaseDetail, TestCasesRun, TestCaseSummary, TriedTestCase, TryTestCaseInput,
} from '@galvanigraph/core-models';
import { api } from '../api/client.js';

const CASE_KEYS = {
  list: (channelId: string) => ['channel-test-cases', channelId] as const,
  detail: (channelId: string, caseId: string) => ['channel-test-case', channelId, caseId] as const,
} as const;

const pathOf = (channelId: string, rest = ''): string => `/channels/${channelId}/test-cases${rest}`;

export function useTestCases(channelId: string): ReturnType<typeof useQuery<readonly TestCaseSummary[]>> {
  return useQuery({
    queryKey: CASE_KEYS.list(channelId),
    queryFn: async () => {
      const result = await api.get<readonly TestCaseSummary[]>(pathOf(channelId));
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
  });
}

/** Read again each time it is opened: a form filled from an older copy could not be saved. */
export function useTestCase(channelId: string, caseId: string): ReturnType<typeof useQuery<TestCaseDetail>> {
  return useQuery({
    queryKey: CASE_KEYS.detail(channelId, caseId),
    queryFn: async () => {
      const result = await api.get<TestCaseDetail>(pathOf(channelId, `/${caseId}`));
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
    gcTime: 0,
  });
}

interface SaveTestCase {
  readonly input: CreateTestCaseInput;
  /** What it replaces; null for a new one. */
  readonly saved: Pick<TestCaseDetail, 'id' | 'revision'> | null;
}

export function useSaveTestCase(channelId: string): ReturnType<typeof useMutation<TestCaseDetail, Error, SaveTestCase>> {
  const queryClient = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: async ({ input, saved }: SaveTestCase) => {
      const result = saved === null
        ? await api.post<TestCaseDetail>(pathOf(channelId), input)
        : await api.put<TestCaseDetail>(pathOf(channelId, `/${saved.id}`), { ...input, revision: saved.revision });
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
    // Also after a failure: the save may have been made and its answer lost.
    onSettled: () => { void queryClient.invalidateQueries({ queryKey: CASE_KEYS.list(channelId) }); },
  });
}

export function useDeleteTestCase(channelId: string): ReturnType<typeof useMutation<void, Error, string>> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (caseId: string) => {
      const result = await api.delete<null>(pathOf(channelId, `/${caseId}`));
      if (!result.success) throw new Error(result.error.message);
    },
    onSettled: () => { void queryClient.invalidateQueries({ queryKey: CASE_KEYS.list(channelId) }); },
  });
}

export function useTryTestCase(channelId: string): ReturnType<typeof useMutation<TriedTestCase, Error, TryTestCaseInput>> {
  return useMutation({
    gcTime: 0,
    mutationFn: async (input: TryTestCaseInput) => {
      const result = await api.post<TriedTestCase>(pathOf(channelId, '/try'), input);
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
  });
}

export function useRunTestCases(channelId: string): ReturnType<typeof useMutation<TestCasesRun, Error, RunTestCasesInput>> {
  const queryClient = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: async (input: RunTestCasesInput) => {
      const result = await api.post<TestCasesRun>(pathOf(channelId, '/run'), input);
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
    // It ran the cases as they are now, which the list may not show yet.
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: CASE_KEYS.list(channelId) }); },
  });
}
