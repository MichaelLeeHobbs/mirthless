import type { ChangeEvent, ReactNode } from 'react';
import TextField from '@mui/material/TextField';
import { regexError } from '@galvanigraph/core-models';

interface ContentTypePatternFieldProps {
  readonly label: string;
  readonly value: string;
  readonly onChange: (event: ChangeEvent<HTMLInputElement>) => void;
  /** What becomes of a body whose type fits, and of any other. */
  readonly effect: string;
}

export function ContentTypePatternField({ label, value, onChange, effect }: ContentTypePatternFieldProps): ReactNode {
  const problem = regexError(value);
  return (
    <TextField
      label={label}
      value={value}
      onChange={onChange}
      placeholder="application/pdf|image/.*"
      error={problem !== null}
      helperText={problem ?? `Optional: a regular expression for the whole content type. ${effect}`}
      fullWidth
      sx={{ mb: 2 }}
    />
  );
}
