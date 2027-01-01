import type { ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import type { SettingDetail } from '../../api/client.js';
import { useCertificates } from '../../hooks/use-certificates.js';
import { fieldFor, isSecret } from '../../lib/settings-catalog.js';

/** A value typed over a setting, and the revision that was on screen when that began: its save is refused on another (D-697). */
export interface SettingEdit<T = string> {
  readonly value: T;
  readonly revision: number;
}

function CaName({ id }: { readonly id: string }): ReactNode {
  const { data } = useCertificates({ type: 'CA' });
  return data?.find((ca) => ca.id === id)?.name ?? id;
}

export function StoredValue({ setting: { key, type, value } }: { readonly setting: Pick<SettingDetail, 'key' | 'type' | 'value'> }): ReactNode {
  if (value === null || value === '') return 'nothing';
  if (isSecret(key, type)) return 'a value that is never shown';
  if (type === 'boolean') return value === 'true' ? 'on' : 'off';
  return fieldFor(key).picksCa === true ? <CaName id={value} /> : value;
}

interface ChangedMeanwhileProps {
  /** Of the input, which gets the focus: the button that had it is gone once it is pressed. */
  readonly fieldId: string;
  readonly label: string;
  readonly stored: ReactNode;
  /** Drops what was typed, so that the next edit is made on what is stored now. */
  readonly onUseStored: () => void;
}

export function ChangedMeanwhile({ fieldId, label, stored, onUseStored }: ChangedMeanwhileProps): ReactNode {
  const handleClick = (): void => {
    onUseStored();
    document.getElementById(fieldId)?.focus();
  };
  return (
    <Alert severity="warning" sx={{ '& .MuiAlert-message': { flex: 1, minWidth: 0 } }}>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', columnGap: 2 }}>
        <Box sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>{label} has been modified by another user. Stored now: {stored}</Box>
        <Button color="inherit" size="small" aria-label={`Use stored value of ${label}`} onClick={handleClick} sx={{ whiteSpace: 'nowrap' }}>Use stored value</Button>
      </Box>
    </Alert>
  );
}
