import { QueryClient, QueryClientProvider, MutationCache } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useNotificationStore } from '../stores/notification.store.js';
import { errorMessage } from '../lib/error-message.js';
import { useAuthStore } from '../stores/auth.store.js';

const MUTATION_ERROR_FALLBACK = 'An unexpected error occurred';

// A failed save, toggle or delete must never be silent, even where the call
// site forgot an onError handler.
const mutationCache = new MutationCache({
  onError: (error, _variables, _context, mutation) => {
    // Respect an explicit opt-out or a call site that already notifies.
    if (mutation.options.onError) return;
    useNotificationStore.getState().notify(errorMessage(error, MUTATION_ERROR_FALLBACK), 'error');
  },
});

export const queryClient = new QueryClient({
  mutationCache,
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: 1,
      refetchOnWindowFocus: false,
      // By default a read waits while the browser is offline, with neither an answer nor an error (#625).
      networkMode: 'always',
      // 'always' turns this off unless it is set.
      refetchOnReconnect: true,
    },
    mutations: {
      retry: 0,
      // By default a change waits too, and is sent at a moment nobody chose (#635).
      networkMode: 'always',
    },
  },
});

// What one user read is never shown to the next one in this tab. Also on a
// sign-in: an answer still on its way at the sign-out can have been stored since.
useAuthStore.subscribe((state, previous) => {
  if (state.user?.id !== previous.user?.id) queryClient.clear();
});

interface QueryProviderProps {
  readonly children: ReactNode;
}

export function QueryProvider({ children }: QueryProviderProps): ReactNode {
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}
