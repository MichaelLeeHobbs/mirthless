import { useState, type ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import type { SingleSignOnView, UpdateSingleSignOnInput } from '@galvanigraph/core-models';
import { useSetSingleSignOn } from '../../hooks/use-single-sign-on.js';
import { errorMessage } from '../../lib/error-message.js';
import { useNotification } from '../../stores/notification.store.js';
import { SecretField } from '../common/SecretField.js';

interface Draft {
  readonly enabled: boolean;
  readonly label: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly domains: string;
  readonly askEachTime: boolean;
}

function draftOf(settings: SingleSignOnView): Draft {
  const { enabled, label, issuer, clientId, allowedDomains, askEachTime } = settings;
  return { enabled, label, issuer, clientId, clientSecret: '', domains: allowedDomains.join(', '), askEachTime };
}

function toSend({ domains, clientSecret, ...others }: Draft): UpdateSingleSignOnInput {
  return {
    ...others,
    allowedDomains: domains.split(/[\s,;]+/).filter((domain) => domain !== ''),
    ...(clientSecret === '' ? {} : { clientSecret }),
  };
}

function issuerHelp(changed: boolean): string {
  return changed
    ? 'Accounts are linked at the issuer they were linked with. After this change each one needs a new link, and the client secret has to be entered again.'
    : 'For Microsoft Entra ID: https://login.microsoftonline.com/<tenant ID>/v2.0';
}

interface SingleSignOnDialogProps {
  readonly settings: SingleSignOnView;
  readonly onClose: () => void;
}

/** Mounted when it opens, so it starts from what is stored then. */
export function SingleSignOnDialog({ settings, onClose }: SingleSignOnDialogProps): ReactNode {
  const save = useSetSingleSignOn();
  const { notify } = useNotification();
  const [draft, setDraft] = useState(() => draftOf(settings));
  const set = (part: Partial<Draft>): void => { setDraft((before) => ({ ...before, ...part })); };

  const issuerChanged = settings.issuer !== '' && draft.issuer.trim() !== settings.issuer;
  const locksPeopleOut = settings.enabled && (!draft.enabled || issuerChanged);
  const secretKept = settings.hasClientSecret && !issuerChanged;
  const complete = [draft.label, draft.issuer, draft.clientId].every((text) => text.trim() !== '')
    && (!draft.enabled || secretKept || draft.clientSecret.trim() !== '');

  const submit = (): void => {
    save.mutate(toSend(draft), { onSuccess: () => { notify('Single sign-on saved', 'success'); onClose(); } });
  };

  return (
    <Dialog open onClose={() => { if (!save.isPending) onClose(); }} maxWidth="sm" fullWidth>
      <DialogTitle>Single sign-on</DialogTitle>
      <DialogContent inert={save.isPending}>
        <Stack spacing={2} sx={{ pt: 0.5 }}>
          {save.error ? <Alert severity="error">{errorMessage(save.error, 'Not saved')}</Alert> : null}
          <FormControlLabel control={<Switch checked={draft.enabled} onChange={(_e, enabled) => { set({ enabled }); }} />} label="Offer single sign-on on the sign-in page" />
          {locksPeopleOut ? <Alert severity="warning">People whose account has no password cannot sign in after this. Give them one on the Users page{issuerChanged && draft.enabled ? ', or a new link' : ''}.</Alert> : null}
          <TextField size="small" fullWidth required label="Issuer" value={draft.issuer} onChange={(e) => { set({ issuer: e.target.value }); }} helperText={issuerHelp(issuerChanged)} />
          <TextField size="small" fullWidth required label="Client ID" value={draft.clientId} onChange={(e) => { set({ clientId: e.target.value }); }} helperText="At Microsoft Entra ID: the application (client) ID" />
          <SecretField label="Client secret" value={draft.clientSecret} stored={secretKept} onChange={(clientSecret) => { set({ clientSecret }); }} helperText="Its value, not its ID. It is stored encrypted and never shown again." />
          <TextField size="small" fullWidth required label="Button text" value={draft.label} onChange={(e) => { set({ label: e.target.value }); }} />
          <TextField size="small" fullWidth label="Email domains" value={draft.domains} onChange={(e) => { set({ domains: e.target.value }); }} helperText="Only people whose email address at the provider is of one of these, such as hospital.example. Empty: no limit." />
          <FormControlLabel control={<Switch checked={draft.askEachTime} onChange={(_e, askEachTime) => { set({ askEachTime }); }} />} label="Ask for the sign-in at the provider every time" />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={save.isPending}>Cancel</Button>
        <Button variant="contained" onClick={submit} disabled={!complete || save.isPending}>{save.isPending ? 'Saving...' : 'Save'}</Button>
      </DialogActions>
    </Dialog>
  );
}
