import { useState, type ReactNode } from 'react';
import TextField from '@mui/material/TextField';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import DeleteIcon from '@mui/icons-material/Delete';
import Visibility from '@mui/icons-material/Visibility';
import VisibilityOff from '@mui/icons-material/VisibilityOff';

interface SecretFieldProps {
  readonly id?: string;
  readonly label: string;
  /** The page shows the label itself. */
  readonly labelElsewhere?: boolean;
  /** What is typed. A stored secret is never sent to the page. */
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly stored: boolean;
  readonly placeholder?: string | undefined;
  readonly disabled?: boolean;
  readonly error?: string | null;
  readonly helperText?: string;
  /** Offered while one is stored. */
  readonly onRemove?: () => void;
}

/** A write-only field. */
export function SecretField(props: SecretFieldProps): ReactNode {
  const { id, label, labelElsewhere = false, value, onChange, stored, placeholder, disabled = false, error = null, helperText, onRemove } = props;
  const [shown, setShown] = useState(false);
  return (
    <TextField
      id={id}
      label={labelElsewhere ? undefined : label}
      size="small"
      fullWidth
      type={shown ? 'text' : 'password'}
      autoComplete="new-password"
      value={value}
      disabled={disabled}
      placeholder={placeholder ?? (stored ? 'Saved. Type to replace.' : 'Not set')}
      error={error !== null}
      helperText={error ?? helperText}
      onChange={(e) => { onChange(e.target.value); }}
      slotProps={{
        inputLabel: { shrink: true },
        htmlInput: { 'aria-label': label },
        input: {
          endAdornment: (
            <InputAdornment position="end">
              <IconButton size="small" edge={onRemove && stored ? false : 'end'} aria-label={shown ? `Hide ${label}` : `Show ${label}`} onClick={() => { setShown((s) => !s); }} disabled={disabled}>
                {shown ? <VisibilityOff fontSize="small" /> : <Visibility fontSize="small" />}
              </IconButton>
              {onRemove && stored ? (
                <IconButton size="small" edge="end" aria-label={`Remove ${label}`} onClick={onRemove} disabled={disabled}>
                  <DeleteIcon fontSize="small" />
                </IconButton>
              ) : null}
            </InputAdornment>
          ),
        },
      }}
    />
  );
}
