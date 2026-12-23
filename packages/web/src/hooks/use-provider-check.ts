import { useEffect, useRef, useState } from 'react';
import { IDENTITY_CHECK_OUTCOME, type IdentityCheckOutcome, type StartedIdentityCheck } from '@galvanigraph/core-models';
import { api } from '../api/client.js';
import { errorMessage } from '../lib/error-message.js';
import { onOutcome } from '../lib/identity-check-channel.js';

const WHY: Readonly<Record<Exclude<IdentityCheckOutcome, 'confirmed'>, string>> = {
  [IDENTITY_CHECK_OUTCOME.FAILED]: 'You were not confirmed: the sign-in was cancelled, took too long or could not be checked. Try again.',
  [IDENTITY_CHECK_OUTCOME.OTHER_PERSON]: 'You signed in there as somebody that your account is not linked to. Try again with your own account.',
  [IDENTITY_CHECK_OUTCOME.NOT_ASKED]: 'The provider did not say that it asked you just now, so this does not count. Ask an administrator to check that it sends the auth_time claim, and that its clock is right.',
  [IDENTITY_CHECK_OUTCOME.SESSION_ENDED]: 'Your session was renewed while you confirmed. Try again.',
  [IDENTITY_CHECK_OUTCOME.REFUSED]: 'Your account may not sign in this way any more. Ask an administrator.',
  [IDENTITY_CHECK_OUTCOME.UNAVAILABLE]: 'Single sign-on is not working right now. Try again shortly.',
};

export interface ProviderCheck {
  /** Opens the window. Only from a click: a browser blocks it otherwise. */
  readonly start: () => void;
  /** A window was opened, and nothing has come of it yet. It may be closed by now: a page cannot tell. */
  readonly waiting: boolean;
  readonly error: string | null;
}

export function useProviderCheck(onConfirmed: () => void): ProviderCheck {
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmed = useRef(onConfirmed);
  useEffect(() => { confirmed.current = onConfirmed; });

  const own = useRef<{ readonly window: Window; id: string | null } | null>(null);

  useEffect(() => onOutcome(({ check, outcome }) => {
    // Another tab may be at a check for something that this person has not agreed to here.
    if (own.current === null || check !== own.current.id) return;
    own.current = null;
    if (outcome === IDENTITY_CHECK_OUTCOME.CONFIRMED) { confirmed.current(); return; }
    setWaiting(false);
    setError(WHY[outcome]);
  }), []);

  const open = async (): Promise<void> => {
    setError(null);
    // The browser has one cookie for this, so an earlier window could not finish any more.
    own.current?.window.close();
    // Before the request: after it, the browser would no longer take it for the click's.
    const opened = window.open('', '_blank', 'popup,width=520,height=720');
    if (opened === null) { setError('The browser blocked the window of the provider. Allow windows of this site, and try again.'); return; }
    opened.opener = null;
    const mine: NonNullable<typeof own.current> = { window: opened, id: null };
    own.current = mine;
    setWaiting(true);
    const started = await api.post<StartedIdentityCheck>('/auth/oidc/check', {})
      .catch((err: unknown) => ({ success: false as const, error: { message: errorMessage(err, 'The server could not be reached.') } }));
    if (own.current !== mine) return;
    if (started.success) { mine.id = started.data.id; opened.location.href = started.data.url; return; }
    opened.close();
    own.current = null;
    setWaiting(false);
    setError(started.error.message);
  };

  return { start: () => { void open(); }, waiting, error };
}
