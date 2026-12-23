import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { IdentityProofs, LinkIdentityInput, LinkedIdentities, LinkedIdentity, SingleSignOnView, UpdateSingleSignOnInput } from '@galvanigraph/core-models';
import { api } from '../api/client.js';
import { useAuthStore } from '../stores/auth.store.js';

const KEYS = {
  methods: ['sign-in-methods'] as const,
  settings: ['single-sign-on'] as const,
  links: (userId: string) => ['identities', userId] as const,
  unknown: ['unknown-identity'] as const,
  proofs: ['identity-proofs'] as const,
} as const;

export interface SignInMethods {
  /** Null while it is off. */
  readonly singleSignOn: { readonly label: string } | null;
}

async function read<T>(path: string): Promise<T> {
  const result = await api.get<T>(path);
  if (!result.success) throw new Error(result.error.message);
  return result.data;
}

/** Answered to anyone, signed in or not. */
export function useSignInMethods(): ReturnType<typeof useQuery<SignInMethods>> {
  return useQuery({ queryKey: KEYS.methods, queryFn: () => read<SignInMethods>('/auth/methods') });
}

/** Who the provider said the person at this browser is, when no account is linked to them. */
export function useUnknownIdentity(wanted: boolean): ReturnType<typeof useQuery<Pick<LinkedIdentity, 'issuer' | 'subject'> | null>> {
  return useQuery({
    queryKey: KEYS.unknown,
    queryFn: () => read<Pick<LinkedIdentity, 'issuer' | 'subject'> | null>('/auth/oidc/identity'),
    enabled: wanted,
    staleTime: 0,
  });
}

export function useSingleSignOn(): ReturnType<typeof useQuery<SingleSignOnView>> {
  return useQuery({ queryKey: KEYS.settings, queryFn: () => read<SingleSignOnView>('/single-sign-on') });
}

export function useSetSingleSignOn(): ReturnType<typeof useMutation<SingleSignOnView, Error, UpdateSingleSignOnInput>> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: UpdateSingleSignOnInput) => {
      const result = await api.put<SingleSignOnView>('/single-sign-on', input);
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
    onSuccess: async (saved) => {
      queryClient.setQueryData(KEYS.settings, saved);
      await queryClient.invalidateQueries({ queryKey: KEYS.methods });
    },
  });
}

export function useIdentities(userId: string): ReturnType<typeof useQuery<LinkedIdentities>> {
  return useQuery({ queryKey: KEYS.links(userId), queryFn: () => read<LinkedIdentities>(`/users/${userId}/identities`), staleTime: 0 });
}

/** Where a link of a new user is made: null while single sign-on is off, or while that is not known. */
export function useLinkIssuer(wanted: boolean): string | null {
  const myId = useAuthStore((state) => state.user?.id ?? '');
  // The answer for any user has it, and whoever makes users may read them.
  return useQuery({ queryKey: KEYS.links(myId), queryFn: () => read<LinkedIdentities>(`/users/${myId}/identities`), enabled: wanted && myId !== '', staleTime: 0 }).data?.issuer ?? null;
}

/** How the signed-in person can confirm who they are. */
export function useIdentityProofs(wanted = true): ReturnType<typeof useQuery<IdentityProofs>> {
  return useQuery({ queryKey: KEYS.proofs, queryFn: () => read<IdentityProofs>('/auth/reauthenticate'), enabled: wanted, staleTime: 0, gcTime: 0, retry: false });
}

export function useLinkIdentity(userId: string): ReturnType<typeof useMutation<void, Error, LinkIdentityInput>> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: LinkIdentityInput) => {
      const result = await api.post(`/users/${userId}/identities`, input);
      if (!result.success) throw new Error(result.error.message);
    },
    // Also after a failure: another administrator may have changed the list.
    onSettled: () => queryClient.invalidateQueries({ queryKey: KEYS.links(userId) }),
  });
}

export function useUnlinkIdentity(userId: string): ReturnType<typeof useMutation<void, Error, string>> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (identityId: string) => {
      const result = await api.delete(`/users/${userId}/identities/${identityId}`);
      if (!result.success) throw new Error(result.error.message);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: KEYS.links(userId) }),
  });
}
