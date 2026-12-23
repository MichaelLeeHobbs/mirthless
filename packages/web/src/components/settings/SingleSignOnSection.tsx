import { useState, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import Typography from '@mui/material/Typography';
import type { SingleSignOnView } from '@galvanigraph/core-models';
import { useSingleSignOn } from '../../hooks/use-single-sign-on.js';
import { onOffLevel } from '../../lib/status.js';
import { CopyableText } from '../common/CopyableText.js';
import { StatusChip } from '../common/StatusChip.js';
import { ErrorState } from '../common/states/ErrorState.js';
import { LoadingBlock } from '../common/states/LoadingState.js';
import { SingleSignOnDialog } from './SingleSignOnDialog.js';

function Fact({ name, children }: { readonly name: string; readonly children: ReactNode }): ReactNode {
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'minmax(0, 1fr) minmax(0, 1.1fr)' }, gap: { xs: 0.25, md: 3 }, alignItems: 'center' }}>
      <Typography variant="subtitle2">{name}</Typography>
      <Box sx={{ minWidth: 0 }}>{children}</Box>
    </Box>
  );
}

function Facts({ settings }: { readonly settings: SingleSignOnView }): ReactNode {
  return (
    <Box sx={{ px: { xs: 2, md: 3 }, py: 2, display: 'flex', flexDirection: 'column', gap: 1.5 }}>
      <Fact name="Status"><StatusChip label={settings.enabled ? 'On' : 'Off'} level={onOffLevel(settings.enabled)} /></Fact>
      <Fact name="Issuer"><Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>{settings.issuer || 'Not set'}</Typography></Fact>
      <Fact name="Redirect URI, to register at the provider"><CopyableText text={settings.redirectUri} name="Redirect URI" /></Fact>
    </Box>
  );
}

export function SingleSignOnSection({ canWrite }: { readonly canWrite: boolean }): ReactNode {
  const { data: settings, error, refetch } = useSingleSignOn();
  const [editing, setEditing] = useState(false);
  return (
    <Paper component="section" aria-labelledby="settings-single-sign-on-title" id="settings-single-sign-on" sx={{ mb: 2, scrollMarginTop: 80 }}>
      <Box sx={{ px: { xs: 2, md: 3 }, pt: 2, pb: 1.5, borderBottom: 1, borderColor: 'divider', display: 'flex', gap: 2, alignItems: 'flex-start', justifyContent: 'space-between' }}>
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="h6" component="h2" id="settings-single-sign-on-title">Single sign-on</Typography>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>
            Sign in with an account at your OpenID Connect provider, such as Microsoft Entra ID. It works for people whose account is linked: edit a user to link one. Passwords keep working.
          </Typography>
        </Box>
        {settings && canWrite ? <Button variant="outlined" sx={{ flexShrink: 0 }} onClick={() => { setEditing(true); }}>{settings.issuer === '' ? 'Set up' : 'Edit'}</Button> : null}
      </Box>
      {error ? <ErrorState title="Couldn't load single sign-on" error={error} onRetry={() => void refetch()} /> : null}
      {settings ? <Facts settings={settings} /> : error ? null : <LoadingBlock label="Loading single sign-on" py={2} />}
      {settings && editing ? <SingleSignOnDialog settings={settings} onClose={() => { setEditing(false); }} /> : null}
    </Paper>
  );
}
