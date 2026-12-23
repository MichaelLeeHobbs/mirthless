import type { ReactNode } from 'react';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import { getStr } from './connector-properties.js';

interface SignInField {
  readonly key: string;
  readonly label: string;
  readonly secret?: true;
  readonly optional?: true;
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
  { type: 'BASIC', label: 'Basic', fields: [USERNAME, { ...PASSWORD, optional: true }] },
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

export function SignInFields({ types, value = {}, onChange, none }: SignInFieldsProps): ReactNode {
  const chosen = types.find(({ type }) => type === value['type']);
  return (
    <>
      <TextField
        label="Sign-in"
        value={chosen?.type ?? ''}
        onChange={(e) => {
          const next = types.find(({ type }) => type === e.target.value);
          onChange(next && withType(next, value));
        }}
        select
        helperText={chosen ? undefined : none}
        fullWidth
        sx={{ mb: 2 }}
        slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
      >
        <MenuItem value="">None</MenuItem>
        {types.map(({ type, label }) => <MenuItem key={type} value={type}>{label}</MenuItem>)}
      </TextField>
      {chosen?.fields.map(({ key, label, secret, optional }) => {
        const text = getStr(value, key, '');
        const missing = text === '' && !optional;
        return (
          <TextField
            key={key}
            label={label}
            type={secret ? 'password' : 'text'}
            value={text}
            onChange={(e) => { onChange({ ...value, [key]: e.target.value }); }}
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
