import { useAuthStore } from '../stores/auth.store.js';

let signIn = new AbortController();

useAuthStore.subscribe((state, previous) => {
  if (state.user?.id === previous.user?.id) return;
  signIn.abort(new Error('You were signed out before the server answered.'));
  signIn = new AbortController();
});

/**
 * Aborts when the sign-in of this moment ends (D-455). Take it when a request
 * starts: taken later, it is the next person's. A renewed session is the same sign-in.
 */
export function signInSignal(): AbortSignal {
  return signIn.signal;
}
