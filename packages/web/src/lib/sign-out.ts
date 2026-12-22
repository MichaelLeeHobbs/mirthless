import { api, endSessionOf, SESSION_REQUEST_TIMEOUT_MS } from '../api/client.js';
import { SIGNED_OUT, useAuthStore } from '../stores/auth.store.js';

/** The browser's other tabs show what the user could read, and may have renewed the session just now. */
const signedOut = new BroadcastChannel('galvanigraph_signed_out');
signedOut.onmessage = (): void => {
  // Not clearAuth: the tab that signed out emptied the storage, and by the time
  // a suspended tab hears of it the next person may have signed in.
  const { accessToken } = useAuthStore.getState();
  useAuthStore.setState(SIGNED_OUT);
  if (accessToken !== null) void endSessionOf(accessToken);
};

/**
 * Null once the server has ended the session; otherwise why it may still be
 * open, and the user stays signed in to try again.
 */
export async function signOut(): Promise<string | null> {
  const failure = await endSession();
  if (failure !== null) return failure;
  useAuthStore.getState().clearAuth();
  signedOut.postMessage(null);
  return null;
}

async function endSession(): Promise<string | null> {
  try {
    const result = await api.post('/auth/logout', {}, AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS));
    if (result.success) return null;
    // Refused a renewal too, or the account was disabled, which ends its sessions.
    if (!useAuthStore.getState().isAuthenticated || result.error.code === 'ACCOUNT_DEACTIVATED') return null;
    return result.error.message;
  } catch {
    // Another tab's sign-out ends this request with the sign-in.
    return useAuthStore.getState().isAuthenticated ? 'The server did not answer.' : null;
  }
}
