// The messages of each channel that were not sent (#650). They can be PHI: kept in memory only, and dropped at the sign-out.

import { useAuthStore } from '../stores/auth.store.js';
import { signInSignal } from './sign-in-signal.js';

export interface UnsentMessage {
  readonly content: string;
  /** Nobody answered, so sending it again can make a second one. */
  readonly mayHaveArrived: boolean;
}

const unsent = new Map<string, readonly UnsentMessage[]>();

useAuthStore.subscribe((state, previous) => {
  if (state.user?.id === previous.user?.id) return;
  unsent.clear();
});

/** The last one that failed; the ones before it are offered once it is gone. */
export function unsentMessage(channelId: string): UnsentMessage | undefined {
  return unsent.get(channelId)?.at(-1);
}

/** Without a text, forgets the message. */
export function changeUnsentMessage(channelId: string, message: UnsentMessage, content: string): void {
  const changed = content.trim() === '' ? [] : [{ ...message, content }];
  unsent.set(channelId, (unsent.get(channelId) ?? []).flatMap((m) => (m === message ? changed : [m])));
}

export type KeepUnsent = (message: UnsentMessage) => boolean;

/** Take it when the send starts: it keeps nothing once the person who sent has signed out, and says whether it kept the message. */
export function unsentMessageKeeper(channelId: string): KeepUnsent {
  const signIn = signInSignal();
  return (message) => {
    if (signIn.aborted) return false;
    unsent.set(channelId, [...(unsent.get(channelId) ?? []), message]);
    return true;
  };
}
