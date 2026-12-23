import { type ReactNode } from 'react';
import Autocomplete from '@mui/material/Autocomplete';
import TextField from '@mui/material/TextField';
import Chip from '@mui/material/Chip';
import Box from '@mui/material/Box';
import type { CertificateListQuery } from '@galvanigraph/core-models';
import { useCertificates, type CertificateSummary } from '../../../hooks/use-certificates.js';
import { usePermissions } from '../../../hooks/use-permissions.js';
import { expiryColor, expiryDays, expiryLabel } from '../../../lib/certificate-expiry.js';
import { errorMessage } from '../../../lib/error-message.js';
import { PERMISSION } from '../../../lib/permissions.js';

function noOptionsText(mayRead: boolean, failed: boolean): string {
  if (!mayRead) return 'Seeing the certificates requires settings:read permission';
  return failed ? "The certificates couldn't be loaded" : 'No options';
}

interface CertificateSelectProps {
  readonly id?: string;
  readonly label: string;
  /** The page shows the label itself. */
  readonly labelElsewhere?: boolean;
  readonly disabled?: boolean;
  readonly value: string | undefined;
  readonly onChange: (id: string | undefined) => void;
  /** CA, CLIENT, SERVER or KEYPAIR. */
  readonly type?: string;
  readonly requirePrivateKey?: boolean;
  readonly required?: boolean;
  readonly error?: boolean;
  readonly helperText?: string;
}

export function CertificateSelect({
  id,
  label,
  labelElsewhere = false,
  disabled = false,
  value,
  onChange,
  type,
  requirePrivateKey = false,
  required = false,
  error = false,
  helperText,
}: CertificateSelectProps): ReactNode {
  const query: CertificateListQuery | undefined = type ? ({ type } as CertificateListQuery) : undefined;
  // Most people who edit channels do not hold it.
  const mayRead = usePermissions().has(PERMISSION.SETTINGS_READ);
  const { data: certificates, isLoading, error: loadError, refetch } = useCertificates(query, mayRead);
  const loadErrorText = loadError ? `Couldn't load the certificates: ${errorMessage(loadError, 'an unexpected error occurred')}` : null;

  const options: readonly CertificateSummary[] = (certificates ?? []).filter(
    (cert) => !requirePrivateKey || cert.hasPrivateKey,
  );

  // An ID not in the list (still loading, deleted, filtered out) keeps a
  // placeholder, so the stored reference is not silently dropped and MUI does not warn.
  const selected: CertificateSummary | null =
    options.find((c) => c.id === value) ??
    (value ? ({ id: value, name: value } as CertificateSummary) : null);

  return (
    <Autocomplete<CertificateSummary>
      {...(id === undefined ? {} : { id })}
      fullWidth={labelElsewhere}
      disabled={disabled}
      value={selected}
      options={[...options]}
      loading={isLoading}
      noOptionsText={noOptionsText(mayRead, loadError !== null)}
      onOpen={() => { if (loadError) void refetch(); }}
      getOptionLabel={(option) => option.name}
      isOptionEqualToValue={(option, val) => option.id === val.id}
      onChange={(_e, next) => { onChange(next?.id); }}
      renderOption={(props, option) => {
        const days = expiryDays(option.notAfter);
        return (
          <Box component="li" {...props} key={option.id} sx={{ display: 'flex', justifyContent: 'space-between', gap: 1 }}>
            <span>{option.name}</span>
            {option.notAfter ? (
              <Chip label={expiryLabel(days)} size="small" color={expiryColor(days)} />
            ) : null}
          </Box>
        );
      }}
      renderInput={(params) => {
        return (
          <TextField
            {...params}
            size={labelElsewhere ? 'small' : 'medium'}
            label={labelElsewhere ? undefined : label}
            required={required}
            error={error || loadErrorText !== null}
            helperText={loadErrorText ?? helperText}
          />
        );
      }}
      sx={{ mb: labelElsewhere ? 0 : 2 }}
    />
  );
}
