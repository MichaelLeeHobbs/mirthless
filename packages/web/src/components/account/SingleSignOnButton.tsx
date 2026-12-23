import { useState, type ReactNode } from 'react';
import Button from '@mui/material/Button';
import Divider from '@mui/material/Divider';
import Typography from '@mui/material/Typography';
import { api } from '../../api/client.js';
import { useSignInMethods } from '../../hooks/use-single-sign-on.js';

interface SingleSignOnButtonProps {
  readonly onError: (message: string | null) => void;
}

/** Nothing while single sign-on is off. */
export function SingleSignOnButton({ onError }: SingleSignOnButtonProps): ReactNode {
  const methods = useSignInMethods();
  const [leaving, setLeaving] = useState(false);

  const start = async (): Promise<void> => {
    onError(null);
    setLeaving(true);
    const started = await api.post<{ readonly url: string }>('/auth/oidc/start', {}).catch(() => null);
    if (started?.success) { window.location.assign(started.data.url); return; }
    setLeaving(false);
    onError(started === null ? 'The server could not be reached. Try again shortly.' : started.error.message);
  };

  if (methods.isError) {
    return <Typography variant="body2" sx={{ color: 'text.secondary', textAlign: 'center' }}>Could not check whether single sign-on is on. Reload the page to try again.</Typography>;
  }
  if (!methods.data?.singleSignOn) return null;
  return (
    <>
      <Divider><Typography variant="caption" sx={{ color: 'text.secondary' }}>or</Typography></Divider>
      <Button variant="outlined" size="large" fullWidth disabled={leaving} onClick={() => void start()}>{methods.data.singleSignOn.label}</Button>
    </>
  );
}
