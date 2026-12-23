// Property keys mirror what packages/connectors/src/registry.ts reads for the HttpReceiver.

import { useEffect, useRef, type ChangeEvent, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Grid from '@mui/material/Grid';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import Typography from '@mui/material/Typography';
import Divider from '@mui/material/Divider';
import FormControlLabel from '@mui/material/FormControlLabel';
import Switch from '@mui/material/Switch';
import type { SourceConnectorFormProps } from './types.js';
import { HTTP_SOURCE_DEFAULTS } from './connector-defaults.js';
import { HeadersEditor, coerceHeaders } from '../../common/HeadersEditor.js';
import { TestConnectionButton } from '../../common/TestConnectionButton.js';
import { CertificateSelect } from '../common/CertificateSelect.js';
import { ContentTypePatternField } from '../common/ContentTypePatternField.js';
import { SignInFields, SOURCE_SIGN_IN } from '../common/SignInFields.js';
import { QUEUE_CHARSET_OPTIONS } from '../common/charset-options.js';
import { getBool, getRecord, getStr, getNum, getTlsStr, getTlsBool, propertyUpdaters } from '../common/connector-properties.js';
import { HTTP_SCHEMES as SCHEMES, HTTP_SOURCE_METHODS } from '@galvanigraph/core-models';

/** Saved as one method by hand, by the API and by older versions. */
function methodsOf(properties: Readonly<Record<string, unknown>>): readonly string[] {
  const { method } = properties;
  return Array.isArray(method) ? method.filter((one) => typeof one === 'string') : [getStr(properties, 'method', 'POST').toUpperCase()];
}

function statusText(properties: Readonly<Record<string, unknown>>): string {
  return getStr(properties, 'responseStatusCode', String(getNum(properties, 'responseStatusCode', 200)));
}

export function HttpSourceForm({ properties, onChange }: SourceConnectorFormProps): ReactNode {
  const initializedRef = useRef(false);

  useEffect(() => {
    if (initializedRef.current) return;
    initializedRef.current = true;

    if (Object.keys(properties).length === 0) {
      onChange({ ...HTTP_SOURCE_DEFAULTS });
    }
  }, [properties, onChange]);

  const { update, updateTls, handleText, handleNumber, handleBool } = propertyUpdaters(properties, onChange);

  const handleMethods = (e: ChangeEvent<HTMLInputElement>): void => {
    const chosen: unknown = e.target.value;
    // The deploy refuses a listener without a method.
    if (Array.isArray(chosen) && chosen.length > 0) update('method', HTTP_SOURCE_METHODS.filter((m) => chosen.includes(m)));
  };
  const handleStatus = (e: ChangeEvent<HTMLInputElement>): void => {
    const typed = e.target.value.trim();
    update('responseStatusCode', /^\d+$/.test(typed) ? Number(typed) : typed);
  };

  const scheme = getStr(properties, 'scheme', 'HTTP');
  const isHttps = scheme === 'HTTPS';
  const serverCertId = getTlsStr(properties, 'serverCertId');

  return (
    <Grid container spacing={3}>
      <Grid
        size={{
          xs: 12,
          md: 6
        }}>
        <Typography
          variant="subtitle2"
          sx={{
            color: 'text.secondary',
            mb: 2
          }}>
          Listener
        </Typography>

        <TextField
          label="Listen Address"
          value={getStr(properties, 'host', '0.0.0.0')}
          onChange={handleText('host')}
          helperText="IP address to bind to (0.0.0.0 = all interfaces)"
          fullWidth
          sx={{ mb: 2 }}
        />

        <TextField
          label="Port"
          type="number"
          value={getNum(properties, 'port', 8080)}
          onChange={handleNumber('port')}
          helperText="HTTP port (1-65535)"
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { min: 1, max: 65535 } }}
        />

        <TextField
          label="Path"
          value={getStr(properties, 'path', '/')}
          onChange={handleText('path')}
          helperText="URL path to listen on (e.g. /api/messages)"
          fullWidth
        />

        <FormControlLabel
          control={<Switch checked={getBool(properties, 'matchSubpaths', false)} onChange={handleBool('matchSubpaths')} />}
          label="Accept paths below it too"
          sx={{ mb: 2 }}
        />

        <TextField
          label="Allowed Methods"
          value={methodsOf(properties)}
          onChange={handleMethods}
          select
          helperText="Any other gets 405. Scripts find the method in sourceMap.method."
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ select: { multiple: true, renderValue: (chosen) => (chosen as readonly string[]).join(', ') } }}
        >
          {HTTP_SOURCE_METHODS.map((m) => (
            <MenuItem key={m} value={m}>{m}</MenuItem>
          ))}
        </TextField>

        <TextField
          label="Body Charset"
          value={getStr(properties, 'bodyCharset', 'utf-8')}
          onChange={handleText('bodyCharset')}
          select
          helperText="Used when Content-Type names no charset; a body that is not valid text is refused (415). Binary keeps every body as base64, text too."
          fullWidth
          sx={{ mb: 2 }}
        >
          {QUEUE_CHARSET_OPTIONS.map((c) => (
            <MenuItem key={c.value} value={c.value}>{c.label}</MenuItem>
          ))}
        </TextField>

        <ContentTypePatternField
          label="Binary Content Types"
          value={getStr(properties, 'binaryContentTypes', '')}
          onChange={handleText('binaryContentTypes')}
          effect="A body of such a type reaches the channel as base64, and any other as text."
        />

        <FormControlLabel
          control={<Switch checked={getBool(properties, 'readForms', false)} onChange={handleBool('readForms')} />}
          label="Read multipart forms into a JSON message of their parts"
          sx={{ mb: 2 }}
        />

        <SignInFields
          types={SOURCE_SIGN_IN}
          value={getRecord(properties, 'auth')}
          onChange={(auth) => { update('auth', auth); }}
          none="Anyone who can reach the port can send messages"
        />
      </Grid>

      <Grid
        size={{
          xs: 12,
          md: 6
        }}>
        <Typography
          variant="subtitle2"
          sx={{
            color: 'text.secondary',
            mb: 2
          }}>
          Response
        </Typography>

        <TextField
          label="Response Status Code"
          value={statusText(properties)}
          onChange={handleStatus}
          helperText={'A status, or ${name} for one that a script puts in channelMap.name (200 when it puts none)'}
          fullWidth
          sx={{ mb: 2 }}
        />

        <TextField
          label="Response Content Type"
          value={getStr(properties, 'responseContentType', 'text/plain')}
          onChange={handleText('responseContentType')}
          helperText="Content-Type header of the response"
          fullWidth
        />

        <FormControlLabel
          control={<Switch checked={getBool(properties, 'responseBinary', false)} onChange={handleBool('responseBinary')} />}
          label="Binary: decode the response from base64"
          sx={{ mb: 2 }}
        />

        <Box sx={{ mb: 2 }}>
          <HeadersEditor
            value={coerceHeaders(properties['responseHeaders'])}
            onChange={(headers) => { update('responseHeaders', headers); }}
            label={'Response headers (values may use ${name}; one without a value is left out)'}
          />
        </Box>

        <TextField
          label="Response Headers Variable"
          value={getStr(properties, 'responseHeadersVariable', '')}
          onChange={handleText('responseHeadersVariable')}
          helperText="Optional: the map variable in which a script puts more headers, by name. A list gives a header several times."
          fullWidth
          sx={{ mb: 2 }}
        />

        <TextField
          label="Error Status Code"
          type="number"
          value={getNum(properties, 'errorStatusCode', 500)}
          onChange={handleNumber('errorStatusCode')}
          helperText="Status when a message fails, unless a script has set one from 400 up"
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { min: 400, max: 599 } }}
        />

        <TextField
          label="Max Body Bytes"
          type="number"
          value={getNum(properties, 'maxBodyBytes', 52428800)}
          onChange={handleNumber('maxBodyBytes')}
          helperText="Body cap in bytes, received and decompressed (default 52428800 = 50 MiB)"
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { min: 1 } }}
        />
      </Grid>

      <Grid size={12}>
        <Divider sx={{ mb: 2 }} />
        <Typography
          variant="subtitle2"
          sx={{
            color: 'text.secondary',
            mb: 2
          }}>
          Transport
        </Typography>

        <TextField
          label="Mode"
          value={scheme}
          onChange={handleText('scheme')}
          select
          helperText="HTTPS terminates TLS using a server certificate from the Certificates store"
          sx={{ mb: 2, minWidth: 220 }}
        >
          {SCHEMES.map((s) => (
            <MenuItem key={s} value={s}>{s}</MenuItem>
          ))}
        </TextField>

        {isHttps && (
          <>
            <Typography
              variant="caption"
              sx={{
                color: 'text.secondary',
                display: 'block',
                mb: 2
              }}>
              References certificates by ID. Material is resolved server-side at deploy time.
            </Typography>

            <CertificateSelect
              label="Server certificate"
              requirePrivateKey
              required
              value={serverCertId || undefined}
              onChange={(id) => { updateTls('serverCertId', id ?? ''); }}
              error={serverCertId.length === 0}
              helperText={
                serverCertId.length === 0
                  ? 'A server certificate (with private key) is required for HTTPS'
                  : 'Certificate + key the listener presents to clients'
              }
            />

            <CertificateSelect
              label="Trust CA"
              type="CA"
              value={getTlsStr(properties, 'caCertId') || undefined}
              onChange={(id) => { updateTls('caCertId', id ?? ''); }}
              helperText="CA used to verify client certificates for mutual TLS (optional)"
            />

            <FormControlLabel
              control={(
                <Switch
                  checked={getTlsBool(properties, 'requireClientCert', false)}
                  onChange={(e) => { updateTls('requireClientCert', e.target.checked); }}
                />
              )}
              label="Require client certificate"
            />
            <Typography
              variant="caption"
              sx={{
                color: 'text.secondary',
                display: 'block',
                mt: 0.5,
                mb: 1
              }}>
              When enabled, clients must present a certificate trusted by the CA above (mutual TLS).
            </Typography>
          </>
        )}
      </Grid>

      <Grid size={12}>
        <TestConnectionButton connectorType="HTTP" mode="SOURCE" properties={properties} />
      </Grid>
    </Grid>
  );
}
