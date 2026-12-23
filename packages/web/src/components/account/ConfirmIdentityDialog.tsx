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
import { api } from '../../api/client.js';
import { errorMessage } from '../../lib/error-message.js';
import { useAuthStore } from '../../stores/auth.store.js';
import { useIdentityCheckStore } from '../../stores/identity-check.store.js';

const FAILED = 'Your password could not be checked.';

/** Mounted once, in the layout; `apiFetch` opens it. */
export function ConfirmIdentityDialog(): ReactNode {
  const answer = useIdentityCheckStore((state) => state.answer);
  return answer ? <PasswordPrompt onAnswer={answer} /> : null;
}

function PasswordPrompt({ onAnswer }: { readonly onAnswer: (confirmed: boolean) => void }): ReactNode {
  const username = useAuthStore((state) => state.user?.username ?? '');
  const [password, setPassword] = useState('');
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const check = async (): Promise<void> => {
    setChecking(true);
    setError(null);
    try {
      const result = await api.post<undefined>('/auth/reauthenticate', { password });
      if (result.success) { onAnswer(true); return; }
      setError(result.error.message);
    } catch (err) {
      setError(errorMessage(err, FAILED));
    }
    setPassword('');
    setChecking(false);
  };

  const handleSubmit = (e: FormEvent): void => {
    e.preventDefault();
    // From a dialog, React also hands this to a form that the page has around it.
    e.stopPropagation();
    if (!checking && password.length > 0) void check();
  };

  return (
    <Dialog open onClose={() => { if (!checking) onAnswer(false); }} maxWidth="xs" fullWidth aria-labelledby="confirm-identity-title">
      <form onSubmit={handleSubmit}>
        <DialogTitle id="confirm-identity-title">Confirm that it is you</DialogTitle>
        <DialogContent>
          <Stack spacing={2}>
            <DialogContentText>
              This changes who has access. Enter the password of <strong>{username}</strong> to go on. You will not be asked again for 5 minutes.
            </DialogContentText>
            {error ? <Alert severity="error">{error}</Alert> : null}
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
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => { onAnswer(false); }} disabled={checking}>Cancel</Button>
          <Button type="submit" variant="contained" disabled={checking || password.length === 0}>
            {checking ? 'Checking…' : 'Confirm'}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  );
}
