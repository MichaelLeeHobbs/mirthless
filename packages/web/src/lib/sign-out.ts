import { api } from '../api/client.js';
import { SIGNED_OUT, useAuthStore } from '../stores/auth.store.js';

const SIGN_OUT_TIMEOUT_MS = 15_000;

/** The browser's other tabs hold the same session, and what they read with it. */
const signedOut = new BroadcastChannel('galvanigraph_signed_out');
signedOut.onmessage = (): void => {
  // Not clearAuth: the tab that signed out emptied the storage, and by the time
  // a suspended tab hears of it the next person may have signed in.
  useAuthStore.setState(SIGNED_OUT);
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
    const result = await api.post('/auth/logout', {}, AbortSignal.timeout(SIGN_OUT_TIMEOUT_MS));
    if (result.success) return null;
    // Refused a renewal too, or the account was disabled, which ends its sessions.
    if (!useAuthStore.getState().isAuthenticated || result.error.code === 'ACCOUNT_DEACTIVATED') return null;
    return result.error.message;
  } catch {
    return 'The server did not answer.';
  }
}
