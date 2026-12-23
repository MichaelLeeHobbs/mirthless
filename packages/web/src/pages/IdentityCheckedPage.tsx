import { useEffect, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import { IDENTITY_CHECK_OUTCOME } from '@galvanigraph/core-models';
import { readOutcome, tellOutcome } from '../lib/identity-check-channel.js';

/** The end of a check at the sign-in provider, in the window that was opened for it. The address proves nothing: the server decides. */
export function IdentityCheckedPage(): ReactNode {
  const [params] = useSearchParams();
  const outcome = readOutcome(params.get('outcome'));
  const check = params.get('check');

  useEffect(() => {
    if (check !== null) tellOutcome({ check, outcome });
    window.close();
  }, [check, outcome]);

  const confirmed = outcome === IDENTITY_CHECK_OUTCOME.CONFIRMED;
  return (
    <Box component="main" sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', p: 2, backgroundColor: 'background.default' }}>
      <Alert severity={confirmed ? 'success' : 'warning'}>
        {confirmed ? 'You confirmed that it is you.' : 'That did not work. The page you came from says why.'} You can close this window.
      </Alert>
    </Box>
  );
}
