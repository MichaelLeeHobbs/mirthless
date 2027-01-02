import type { ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import Typography from '@mui/material/Typography';
import { SINGLE_SIGN_ON_REFUSAL } from '@galvanigraph/core-models';
import { useUnknownIdentity } from '../../hooks/use-single-sign-on.js';
import { CopyableText } from '../common/CopyableText.js';

const TEXT: Readonly<Record<string, string>> = {
  [SINGLE_SIGN_ON_REFUSAL.FAILED]: 'You were not signed in: the single sign-on was cancelled, took too long or could not be checked. Try again.',
  [SINGLE_SIGN_ON_REFUSAL.REFUSED]: 'You were not signed in: your account may not sign in here this way. Ask an administrator.',
  [SINGLE_SIGN_ON_REFUSAL.ENDED]: 'You were not signed in: your account was changed while you were signing in, which ended that sign-in. Sign in again.',
  [SINGLE_SIGN_ON_REFUSAL.UNAVAILABLE]: 'You were not signed in: single sign-on is not working right now. Try again shortly, or sign in with your password.',
};

function UnknownPerson(): ReactNode {
  const identity = useUnknownIdentity(true);
  return (
    <Alert severity="warning" sx={{ '& .MuiAlert-message': { minWidth: 0 } }}>
      <Typography variant="body2">You signed in at the provider, but no account here is linked to you. Ask an administrator to link it{identity.data ? ', and give them this ID:' : '.'}</Typography>
      {identity.data ? <CopyableText text={identity.data.subject} name="ID" /> : null}
    </Alert>
  );
}

/** `why`: from the address the provider's answer led back to, so any text can be in it. */
export function SingleSignOnNotice({ why }: { readonly why: string | null }): ReactNode {
  if (why === SINGLE_SIGN_ON_REFUSAL.UNKNOWN) return <UnknownPerson />;
  const text = why !== null && Object.hasOwn(TEXT, why) ? TEXT[why] : undefined;
  return text === undefined ? null : <Alert severity="error">{text}</Alert>;
}
