// The message of each channel that could not be sent (#650). It can be PHI: kept in memory only, and dropped at the sign-out.

import { useAuthStore } from '../stores/auth.store.js';

const unsent = new Map<string, string>();
let signIns = 0;

useAuthStore.subscribe((state, previous) => {
  if (state.user?.id === previous.user?.id) return;
  signIns += 1;
  unsent.clear();
});

export function unsentMessage(channelId: string): string | undefined {
  return unsent.get(channelId);
}

/** Without a text, forgets the one it has. */
export function setUnsentMessage(channelId: string, content: string): void {
  if (content.trim() === '') unsent.delete(channelId);
  else unsent.set(channelId, content);
}

export type KeepUnsent = (content: string) => boolean;

/** Take it when the send starts: it keeps nothing once the person who sent has signed out, and says whether it kept the text. */
export function unsentMessageKeeper(channelId: string): KeepUnsent {
  const signIn = signIns;
  return (content) => {
    if (signIn !== signIns) return false;
    setUnsentMessage(channelId, content);
    return true;
  };
}
