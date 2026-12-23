import type { ReactNode } from 'react';
import Box from '@mui/material/Box';
import Checkbox from '@mui/material/Checkbox';
import FormControlLabel from '@mui/material/FormControlLabel';
import TextField from '@mui/material/TextField';
import { numberProblem } from './trigger-form.js';

interface NumberFieldProps {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly min: number;
  readonly max?: number;
  readonly whole?: boolean;
  readonly helperText?: string;
}

export function NumberField({ label, value, onChange, min, max, whole = true, helperText }: NumberFieldProps): ReactNode {
  const problem = numberProblem(value, min, max ?? null, whole);
  return (
    <TextField
      label={label}
      type="number"
      size="small"
      value={value}
      onChange={(e) => { onChange(e.target.value); }}
      error={problem !== null}
      helperText={problem ?? helperText}
      slotProps={{ htmlInput: { min, max, step: whole ? 1 : 'any' } }}
      sx={{ width: { xs: '100%', sm: 260 } }}
    />
  );
}

export function FieldRow({ children }: { readonly children: ReactNode }): ReactNode {
  return <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 2, mt: 1 }}>{children}</Box>;
}

interface OptionalFieldsProps {
  readonly label: string;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly children: ReactNode;
}

/** Fields that count only while their box is ticked. */
export function OptionalFields({ label, checked, onChange, children }: OptionalFieldsProps): ReactNode {
  return (
    <Box role="group" aria-label={label} sx={{ mb: 2 }}>
      <FormControlLabel control={<Checkbox size="small" checked={checked} onChange={(_e, next) => { onChange(next); }} />} label={label} />
      {checked ? <Box sx={{ pl: { xs: 0, sm: 4 } }}>{children}</Box> : null}
    </Box>
  );
}
