import { useState, type FormEvent, type ReactNode } from 'react';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogActions from '@mui/material/DialogActions';
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import Alert from '@mui/material/Alert';
import Stack from '@mui/material/Stack';
import type { IdentityProofs } from '@galvanigraph/core-models';
import { api } from '../../api/client.js';
import { useIdentityProofs } from '../../hooks/use-single-sign-on.js';
import { useProviderCheck } from '../../hooks/use-provider-check.js';
import { errorMessage } from '../../lib/error-message.js';
import { useAuthStore } from '../../stores/auth.store.js';
import { useIdentityCheckStore } from '../../stores/identity-check.store.js';
import { LoadingBlock } from '../common/states/LoadingState.js';

const FAILED = 'Your password could not be checked.';

interface PromptProps {
  readonly onAnswer: (confirmed: boolean) => void;
}

/** Mounted once, in the layout; `apiFetch` opens it. */
export function ConfirmIdentityDialog(): ReactNode {
  const answer = useIdentityCheckStore((state) => state.answer);
  return answer ? <Prompt onAnswer={answer} /> : null;
}

function Prompt({ onAnswer }: PromptProps): ReactNode {
  const proofs = useIdentityProofs();
  const [checking, setChecking] = useState(false);
  // The password is what nearly everyone has, so it is asked for when the ways could not be read.
  const ways = proofs.data ?? (proofs.isError ? { password: true, singleSignOn: null } : null);
  return (
    <Dialog open onClose={() => { if (!checking) onAnswer(false); }} maxWidth="xs" fullWidth aria-labelledby="confirm-identity-title">
      <DialogTitle id="confirm-identity-title">Confirm that it is you</DialogTitle>
      {ways === null
        ? <DialogContent><LoadingBlock label="Loading" py={2} /></DialogContent>
        : <Ways ways={ways} checking={checking} onChecking={setChecking} onAnswer={onAnswer} />}
    </Dialog>
  );
}

function WhatToDo({ ways, username }: { readonly ways: IdentityProofs; readonly username: string }): ReactNode {
  const { password, singleSignOn } = ways;
  if (!password && singleSignOn === null) return 'You have no password, and single sign-on is off or not linked to your account, so you cannot confirm that it is you. Ask another administrator.';
  const who = <strong>{username}</strong>;
  return (
    <>
      {password ? <>Enter the password of {who}</> : <>Sign in once more as {who}</>}
      {password && singleSignOn !== null ? ', or sign in once more at the provider,' : null} to go on. You will not be asked again for 5 minutes.
    </>
  );
}

function Ways({ ways, checking, onChecking, onAnswer }: PromptProps & { readonly ways: IdentityProofs; readonly checking: boolean; readonly onChecking: (checking: boolean) => void }): ReactNode {
  const username = useAuthStore((state) => state.user?.username ?? '');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const provider = useProviderCheck(() => { onAnswer(true); });
  const label = ways.singleSignOn?.label;

  const check = async (): Promise<void> => {
    onChecking(true);
    setError(null);
    try {
      const result = await api.post<undefined>('/auth/reauthenticate', { password });
      if (result.success) { onAnswer(true); return; }
      setError(result.error.message);
    } catch (err) {
      setError(errorMessage(err, FAILED));
    }
    setPassword('');
    onChecking(false);
  };

  const handleSubmit = (e: FormEvent): void => {
    e.preventDefault();
    // From a dialog, React also hands this to a form that the page has around it.
    e.stopPropagation();
    if (ways.password && !checking && password.length > 0) void check();
  };

  const startAtProvider = (): void => {
    setError(null);
    provider.start();
  };

  const problem = error ?? provider.error;
  return (
    <form onSubmit={handleSubmit}>
      <DialogContent sx={{ pt: 0 }}>
        <Stack spacing={2}>
          <DialogContentText>This changes who has access. <WhatToDo ways={ways} username={username} /></DialogContentText>
          {problem === null ? null : <Alert severity="error">{problem}</Alert>}
          {provider.waiting ? <Alert severity="info">Sign in, in the window that opened. If you closed it, start again.</Alert> : null}
          {ways.password ? (
            <>
              <input type="text" name="username" autoComplete="username" value={username} readOnly hidden />
              <TextField
                label="Your password"
                type="password"
                value={password}
                onChange={(e) => { setPassword(e.target.value); }}
                autoComplete="current-password"
                disabled={checking}
                fullWidth
                autoFocus
              />
            </>
          ) : null}
          {label === undefined ? null : (
            <Button variant={ways.password ? 'outlined' : 'contained'} fullWidth disabled={checking} autoFocus={!ways.password} onClick={startAtProvider}>{label}</Button>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={() => { onAnswer(false); }} disabled={checking}>Cancel</Button>
        {ways.password ? (
          <Button type="submit" variant="contained" disabled={checking || password.length === 0}>
            {checking ? 'Checking…' : 'Confirm'}
          </Button>
        ) : null}
      </DialogActions>
    </form>
  );
}
