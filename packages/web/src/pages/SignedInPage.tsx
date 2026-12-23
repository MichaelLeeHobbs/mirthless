import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import { SINGLE_SIGN_ON_REFUSAL } from '@galvanigraph/core-models';
import { completeSignIn } from '../api/client.js';
import { LoadingBlock } from '../components/common/states/LoadingState.js';

/** Where a finished single sign-on lands: the server has set the session's cookie, and nothing else is known yet. */
export function SignedInPage(): ReactNode {
  const navigate = useNavigate();
  const [unavailable, setUnavailable] = useState(false);

  const complete = useCallback(async (): Promise<void> => {
    setUnavailable(false);
    const outcome = await completeSignIn();
    if (outcome === 'unavailable') { setUnavailable(true); return; }
    void navigate(outcome === 'signed-in' ? '/' : `/login?sso=${SINGLE_SIGN_ON_REFUSAL.FAILED}`, { replace: true });
  }, [navigate]);

  useEffect(() => { void complete(); }, [complete]);

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', p: 2, backgroundColor: 'background.default' }}>
      {unavailable
        ? <Alert severity="error" action={<Button color="inherit" size="small" onClick={() => void complete()}>Try again</Button>}>The server could not be reached to finish the sign-in.</Alert>
        : <LoadingBlock label="Signing you in" />}
    </Box>
  );
}
