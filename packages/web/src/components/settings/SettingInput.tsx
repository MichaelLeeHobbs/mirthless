import type { ReactNode } from 'react';
import TextField from '@mui/material/TextField';
import Switch from '@mui/material/Switch';
import { CertificateSelect } from '../channels/common/CertificateSelect.js';
import { SecretField } from '../common/SecretField.js';
import { FONT_FAMILY_MONO } from '../../styles/tokens.js';

interface SettingInputProps {
  readonly id: string;
  readonly label: string;
  readonly type: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly disabled: boolean;
  readonly error: string | null;
  /** Defined (even false) only for a secret, which renders the write-only field. */
  readonly secretStored?: boolean;
  readonly placeholder?: string;
  readonly picksCa: boolean;
}

export function SettingInput(props: SettingInputProps): ReactNode {
  const { id, label, type, value, onChange, disabled, error, secretStored, placeholder, picksCa } = props;

  if (secretStored !== undefined) return <SecretField {...{ id, label, value, onChange, disabled, error, placeholder }} stored={secretStored} labelElsewhere />;

  if (picksCa) return <CertificateSelect {...{ id, label, disabled }} type="CA" value={value || undefined} onChange={(caId) => { onChange(caId ?? ''); }} labelElsewhere />;

  if (type === 'boolean') {
    return (
      <Switch
        id={id}
        checked={value === 'true'}
        disabled={disabled}
        onChange={(_e, checked) => { onChange(checked ? 'true' : 'false'); }}
        slotProps={{ input: { 'aria-label': label } }}
      />
    );
  }

  const json = type === 'json';
  return (
    <TextField
      id={id}
      size="small"
      fullWidth
      type={type === 'number' ? 'number' : 'text'}
      multiline={json}
      minRows={json ? 3 : undefined}
      maxRows={json ? 8 : undefined}
      value={value}
      disabled={disabled}
      placeholder={placeholder}
      error={error !== null}
      helperText={error}
      onChange={(e) => { onChange(e.target.value); }}
      slotProps={{ htmlInput: { 'aria-label': label, style: json ? { fontFamily: FONT_FAMILY_MONO, fontSize: '0.85rem' } : undefined } }}
    />
  );
}
