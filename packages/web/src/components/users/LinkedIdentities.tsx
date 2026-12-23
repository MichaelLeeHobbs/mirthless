import { useState, type ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import type { LinkedIdentity } from '@galvanigraph/core-models';
import { useIdentities, useLinkIdentity, useSignInMethods, useUnlinkIdentity } from '../../hooks/use-single-sign-on.js';
import { errorMessage } from '../../lib/error-message.js';
import { formatTimestamp } from '../../lib/format.js';
import { FONT_FAMILY_MONO } from '../../styles/tokens.js';
import { ConfirmDialog } from '../common/ConfirmDialog.js';

function Link({ link, onRemove }: { readonly link: LinkedIdentity; readonly onRemove: () => void }): ReactNode {
  return (
    <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 1.5, display: 'flex', gap: 1, alignItems: 'flex-start', justifyContent: 'space-between' }}>
      <Box sx={{ minWidth: 0 }}>
        <Typography variant="body2" sx={{ fontFamily: FONT_FAMILY_MONO, overflowWrap: 'anywhere' }}>{link.subject}</Typography>
        <Typography variant="caption" sx={{ color: 'text.secondary', overflowWrap: 'anywhere' }}>
          {link.issuer}. Linked {formatTimestamp(link.createdAt)}{link.linkedBy === null ? '' : ` by ${link.linkedBy}`}
        </Typography>
      </Box>
      <Button size="small" color="error" onClick={onRemove}>Remove</Button>
    </Box>
  );
}

function AddLink({ userId }: { readonly userId: string }): ReactNode {
  const link = useLinkIdentity(userId);
  const [subject, setSubject] = useState('');
  const add = (): void => { link.mutate(subject.trim(), { onSuccess: () => { setSubject(''); } }); };
  return (
    <>
      {link.error ? <Alert severity="error">{errorMessage(link.error, 'Not linked')}</Alert> : null}
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ alignItems: { sm: 'flex-start' } }}>
        <TextField
          size="small" fullWidth label="ID at the provider" value={subject} onChange={(e) => { setSubject(e.target.value); }} disabled={link.isPending}
          helperText="The person sees it on the sign-in page when they try. At Microsoft Entra ID it is the object ID of the user."
        />
        <Button variant="outlined" sx={{ flexShrink: 0 }} disabled={subject.trim() === '' || link.isPending} onClick={add}>Link</Button>
      </Stack>
    </>
  );
}

/** Its changes take effect at once, apart from the dialog's own Save. Nothing while single sign-on is off and nobody is linked. */
export function LinkedIdentities({ userId, username }: { readonly userId: string; readonly username: string }): ReactNode {
  const methods = useSignInMethods();
  const links = useIdentities(userId);
  const unlink = useUnlinkIdentity(userId);
  const [removing, setRemoving] = useState<LinkedIdentity | null>(null);
  const on = methods.data?.singleSignOn != null;
  if (!on && !links.isError && (links.data ?? []).length === 0) return null;

  const remove = (): void => {
    if (removing) unlink.mutate(removing.id, { onSettled: () => { setRemoving(null); } });
  };
  return (
    <Stack component="section" aria-label="Single sign-on" spacing={1}>
      <Typography variant="subtitle2">Single sign-on</Typography>
      <Typography variant="body2" sx={{ color: 'text.secondary' }}>
        Whoever has a linked ID signs in as {username}, without the password. Linking and removing take effect at once. A new password does not remove a link.
      </Typography>
      {links.isError ? <Alert severity="error">The links of this user could not load.</Alert> : null}
      {unlink.error ? <Alert severity="error">{errorMessage(unlink.error, 'Not removed')}</Alert> : null}
      {(links.data ?? []).map((link) => <Link key={link.id} link={link} onRemove={() => { setRemoving(link); }} />)}
      {on ? <AddLink userId={userId} /> : null}
      <ConfirmDialog
        open={removing !== null}
        title="Remove link"
        message={`${username} can no longer sign in with this ID, and is signed out everywhere.`}
        confirmLabel="Remove"
        severity="error"
        isPending={unlink.isPending}
        onConfirm={remove}
        onCancel={() => { setRemoving(null); }}
      />
    </Stack>
  );
}
