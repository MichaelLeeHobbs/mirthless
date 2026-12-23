// The server has no driver for any other database (D-259, D-588); a
// channel imported from Mirth with another database keeps that value, and the
// field says it will not deploy.

import type { ReactNode } from 'react';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import { defaultDatabasePort } from '@galvanigraph/core-models';
import { FONT_FAMILY_MONO } from '../../../styles/tokens.js';
import { getStr } from './connector-properties.js';

/** Must match core-models DATABASE_VENDORS; a test checks. */
export const DATABASE_VENDOR_OPTIONS = [
  { value: 'postgresql', label: 'PostgreSQL' },
  { value: 'mysql', label: 'MySQL or MariaDB' },
  { value: 'sqlserver', label: 'Microsoft SQL Server' },
] as const;

/** A connector saved before vendors existed is PostgreSQL. */
export function databaseVendor(properties: Readonly<Record<string, unknown>>): string {
  return getStr(properties, 'vendor', 'postgresql');
}

export function withDatabaseVendor(properties: Readonly<Record<string, unknown>>, vendor: string): Record<string, unknown> {
  const port = properties['port'];
  const followsDefault = port === undefined || port === defaultDatabasePort(databaseVendor(properties));
  return { ...properties, vendor, ...(followsDefault ? { port: defaultDatabasePort(vendor) } : {}) };
}

export function databaseHostHelp(properties: Readonly<Record<string, unknown>>): string | undefined {
  return databaseVendor(properties) === 'sqlserver' ? 'A named instance is server\\INSTANCE. The server is then asked for its port, and Port is not used.' : undefined;
}

interface DatabaseVendorFieldProps {
  readonly properties: Readonly<Record<string, unknown>>;
  readonly onChange: (properties: Record<string, unknown>) => void;
}

export function DatabaseVendorField({ properties, onChange }: DatabaseVendorFieldProps): ReactNode {
  const vendor = databaseVendor(properties);
  const supported = DATABASE_VENDOR_OPTIONS.some((v) => v.value === vendor);
  return (
    <TextField
      label="Database type"
      value={vendor}
      onChange={(e) => { onChange(withDatabaseVendor(properties, e.target.value)); }}
      select
      fullWidth
      error={!supported}
      helperText={supported ? undefined : `There is no driver for ${vendor}, so this channel will not deploy. Choose one of the others.`}
      sx={{ mb: 2 }}
    >
      {DATABASE_VENDOR_OPTIONS.map((v) => <MenuItem key={v.value} value={v.value}>{v.label}</MenuItem>)}
      {!supported && <MenuItem value={vendor} disabled>{vendor} (not supported)</MenuItem>}
    </TextField>
  );
}

export function MysqlServerKeyField({ properties, onChange }: DatabaseVendorFieldProps): ReactNode {
  if (databaseVendor(properties) !== 'mysql' || properties['tls'] === true) return null;
  return (
    <TextField
      label="Server public key"
      value={getStr(properties, 'serverPublicKey', '')}
      onChange={(e) => { onChange({ ...properties, serverPublicKey: e.target.value }); }}
      placeholder="-----BEGIN PUBLIC KEY-----"
      helperText="Without TLS, MySQL 8 needs this key to log in after it restarts. On that server: SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"
      fullWidth
      multiline
      minRows={3}
      maxRows={10}
      sx={{ mb: 2 }}
      slotProps={{ htmlInput: { style: { fontFamily: FONT_FAMILY_MONO } }, inputLabel: { shrink: true } }}
    />
  );
}
