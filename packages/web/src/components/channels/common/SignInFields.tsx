import type { ReactNode } from 'react';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import { getStr } from './connector-properties.js';

interface SignInField {
  readonly key: string;
  readonly label: string;
  readonly secret?: true;
  /** Some partners take a key as the user name alone. One that is not there at all is still missing. */
  readonly mayBeBlank?: true;
}

export interface SignInType {
  readonly type: string;
  readonly label: string;
  readonly fields: readonly SignInField[];
}

const USERNAME: SignInField = { key: 'username', label: 'Username' };
const PASSWORD: SignInField = { key: 'password', label: 'Password', secret: true };

export const SOURCE_SIGN_IN: readonly SignInType[] = [
  { type: 'BASIC', label: 'Basic', fields: [USERNAME, PASSWORD] },
  { type: 'TOKEN', label: 'Bearer token', fields: [{ key: 'token', label: 'Token', secret: true }] },
];

export const DESTINATION_SIGN_IN: readonly SignInType[] = [
  { type: 'BASIC', label: 'Basic', fields: [USERNAME, { ...PASSWORD, mayBeBlank: true }] },
];

type Auth = Readonly<Record<string, unknown>>;

interface SignInFieldsProps {
  readonly types: readonly SignInType[];
  readonly value: Auth | undefined;
  readonly onChange: (auth: Auth | undefined) => void;
  /** What it means that there is none. */
  readonly none: string;
}

/** Only the keys of the type: the deploy check refuses any other. */
function withType({ type, fields }: SignInType, current: Auth): Auth {
  return { type, ...Object.fromEntries(fields.map(({ key }) => [key, getStr(current, key, '')])) };
}

const NOT_KNOWN = 'NOT_KNOWN';

export function SignInFields({ types, value, onChange, none }: SignInFieldsProps): ReactNode {
  const stored = value ?? {};
  const chosen = types.find(({ type }) => type === stored['type']);
  const isNotKnown = value !== undefined && chosen === undefined;
  return (
    <>
      <TextField
        label="Sign-in"
        value={isNotKnown ? NOT_KNOWN : chosen?.type ?? ''}
        onChange={(e) => {
          const next = types.find(({ type }) => type === e.target.value);
          onChange(next && withType(next, stored));
        }}
        select
        error={isNotKnown}
        helperText={isNotKnown ? 'The channel does not deploy with this sign-in: choose another' : chosen ? undefined : none}
        fullWidth
        sx={{ mb: 2 }}
        slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
      >
        <MenuItem value="">None</MenuItem>
        {isNotKnown && <MenuItem value={NOT_KNOWN} disabled>Not known</MenuItem>}
        {types.map(({ type, label }) => <MenuItem key={type} value={type}>{label}</MenuItem>)}
      </TextField>
      {chosen?.fields.map(({ key, label, secret, mayBeBlank }) => {
        const text = getStr(stored, key, '');
        const missing = mayBeBlank ? typeof stored[key] !== 'string' : text === '';
        return (
          <TextField
            key={key}
            label={label}
            type={secret ? 'password' : 'text'}
            value={text}
            onChange={(e) => { onChange({ ...stored, [key]: e.target.value }); }}
            error={missing}
            helperText={missing ? `${label} is required: the channel does not deploy without it` : undefined}
            fullWidth
            sx={{ mb: 2 }}
            slotProps={{ htmlInput: { autoComplete: secret ? 'new-password' : 'off' } }}
          />
        );
      })}
    </>
  );
}
