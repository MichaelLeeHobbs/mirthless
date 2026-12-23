import type { ReactNode } from 'react';
import FormControl from '@mui/material/FormControl';
import FormControlLabel from '@mui/material/FormControlLabel';
import FormLabel from '@mui/material/FormLabel';
import Radio from '@mui/material/Radio';
import RadioGroup from '@mui/material/RadioGroup';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';

export interface SignInDraft {
  readonly with: 'password' | 'link';
  readonly password: string;
  readonly subject: string;
}

export const NO_SIGN_IN: SignInDraft = { with: 'password', password: '', subject: '' };

interface NewUserSignInProps {
  readonly value: SignInDraft;
  readonly onChange: (value: SignInDraft) => void;
  /** Where a link is made, or null while single sign-on is off. */
  readonly issuer: string | null;
}

export function NewUserSignIn({ value, onChange, issuer }: NewUserSignInProps): ReactNode {
  const password = (
    <TextField label="Password" type="password" value={value.password} onChange={(e) => { onChange({ ...value, password: e.target.value }); }} fullWidth required />
  );
  if (issuer === null) return password;
  return (
    <Stack spacing={1}>
      <FormControl>
        <FormLabel id="new-user-signs-in">Signs in with</FormLabel>
        <RadioGroup row aria-labelledby="new-user-signs-in" value={value.with} onChange={(_e, chosen) => { onChange({ ...value, with: chosen === 'link' ? 'link' : 'password' }); }}>
          <FormControlLabel value="password" control={<Radio size="small" />} label="A password" />
          <FormControlLabel value="link" control={<Radio size="small" />} label="Single sign-on only" />
        </RadioGroup>
      </FormControl>
      {value.with === 'password' ? password : (
        <TextField
          label="ID at the provider" value={value.subject} onChange={(e) => { onChange({ ...value, subject: e.target.value }); }} fullWidth required
          helperText={`Their ID at ${issuer}. At Microsoft Entra ID it is the object ID of the user.`}
          slotProps={{ formHelperText: { sx: { overflowWrap: 'anywhere' } } }}
        />
      )}
    </Stack>
  );
}
