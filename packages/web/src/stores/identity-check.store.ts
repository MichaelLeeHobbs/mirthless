import { create } from 'zustand';

interface IdentityCheckState {
  /** Set while someone is asked to confirm who they are; the dialog calls it with the outcome. */
  readonly answer: ((confirmed: boolean) => void) | null;
}

export const useIdentityCheckStore = create<IdentityCheckState>(() => ({ answer: null }));

let asked: Promise<boolean> | null = null;

/**
 * Whether the person at the screen proved who they are, for a change the server
 * refused until then (D-631). Several refused at once ask once. Not when they
 * cancel, or when `signIn`, the sign-in the change was started under, ends.
 */
export function confirmIdentity(signIn: AbortSignal): Promise<boolean> {
  if (signIn.aborted) return Promise.resolve(false);
  asked ??= new Promise<boolean>((resolve) => {
    const settle = (confirmed: boolean): void => {
      signIn.removeEventListener('abort', end);
      asked = null;
      useIdentityCheckStore.setState({ answer: null });
      resolve(confirmed);
    };
    const end = (): void => { settle(false); };
    signIn.addEventListener('abort', end);
    useIdentityCheckStore.setState({ answer: settle });
  });
  return asked;
}
