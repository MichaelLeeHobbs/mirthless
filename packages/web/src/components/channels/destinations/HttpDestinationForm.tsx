import { useEffect, useRef, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Grid from '@mui/material/Grid';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import Typography from '@mui/material/Typography';
import Divider from '@mui/material/Divider';
import FormControlLabel from '@mui/material/FormControlLabel';
import Switch from '@mui/material/Switch';
import type { DestConnectorFormProps } from './types.js';
import { HTTP_DEST_DEFAULTS } from './connector-defaults.js';
import { FormPartsEditor, readFormParts } from './FormPartsEditor.js';
import { TestConnectionButton } from '../../common/TestConnectionButton.js';
import { HeadersEditor, coerceHeaders } from '../../common/HeadersEditor.js';
import { CertificateSelect } from '../common/CertificateSelect.js';
import { ContentTypePatternField } from '../common/ContentTypePatternField.js';
import { DESTINATION_SIGN_IN, SignInFields } from '../common/SignInFields.js';
import { getRecord, getStr, getNum, getBool, getTlsStr, getTlsBool, propertyUpdaters } from '../common/connector-properties.js';
import { DEFAULT_MAX_BODY_BYTES, HTTP_METHODS, HTTP_SCHEMES as SCHEMES, MAX_RESPONSE_BYTES_LIMIT, withHttpAuth } from '@galvanigraph/core-models';

function caHelp(isHttps: boolean, hasOAuth2: boolean): string {
  if (!hasOAuth2) return 'Trust this custom/internal CA when verifying the server certificate (optional)';
  return `Trust this custom/internal CA when verifying ${isHttps ? 'the server and ' : ''}the OAuth2 server (optional)`;
}

export function HttpDestinationForm({ properties, onChange }: DestConnectorFormProps): ReactNode {
  const initializedRef = useRef(false);

  useEffect(() => {
    if (initializedRef.current) return;
    initializedRef.current = true;

    if (Object.keys(properties).length === 0) {
      onChange({ ...HTTP_DEST_DEFAULTS });
    }
  }, [properties, onChange]);

  const { update, updateTls, handleText, handleNumber, handleBool } = propertyUpdaters(properties, onChange);

  const scheme = getStr(properties, 'scheme', 'HTTP');
  const isHttps = scheme === 'HTTPS';
  const hasOAuth2 = getRecord(properties, 'auth')?.['type'] === 'OAUTH2';
  const accepted = properties['acceptedStatusCodes'];
  const formParts = readFormParts(properties['formParts']);
  const sendsForm = formParts.length > 0;
  const isBinary = getBool(properties, 'binary', false);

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
          Request
        </Typography>

        <TextField
          label="URL"
          value={getStr(properties, 'url', 'http://localhost:8080')}
          onChange={handleText('url')}
          helperText="Target URL for outbound requests"
          fullWidth
          sx={{ mb: 2 }}
        />

        <TextField
          label="Method"
          value={getStr(properties, 'method', 'POST')}
          onChange={handleText('method')}
          select
          fullWidth
          sx={{ mb: 2 }}
        >
          {HTTP_METHODS.map((m) => (
            <MenuItem key={m} value={m}>{m}</MenuItem>
          ))}
        </TextField>

        <TextField
          label="Content Type"
          value={getStr(properties, 'contentType', 'text/plain')}
          onChange={handleText('contentType')}
          helperText={sendsForm ? 'Not used: each part of the form has its own' : 'Content-Type header for the request body'}
          disabled={sendsForm}
          fullWidth
        />

        <FormControlLabel
          control={<Switch checked={isBinary} onChange={handleBool('binary')} disabled={sendsForm && !isBinary} />}
          label="Binary: decode the content from base64"
          sx={{ mb: 2 }}
        />

        <HeadersEditor
          value={coerceHeaders(properties['headers'])}
          onChange={(headers) => { update('headers', headers); }}
          label="Additional request headers"
        />

        <Box sx={{ mt: 2 }}>
          <HeadersEditor
            value={coerceHeaders(properties['parameters'])}
            onChange={(parameters) => { update('parameters', parameters); }}
            label={'Query parameters, added to the URL (values may use ${name})'}
            noun="Parameter"
          />
        </Box>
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
          Connection
        </Typography>

        <TextField
          label="Response Timeout (ms)"
          type="number"
          value={getNum(properties, 'responseTimeout', 30000)}
          onChange={handleNumber('responseTimeout')}
          helperText="Milliseconds to wait for the response; at least 1"
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { min: 1 } }}
        />

        <TextField
          label="Max Response Bytes"
          type="number"
          value={getNum(properties, 'maxResponseBytes', DEFAULT_MAX_BODY_BYTES)}
          onChange={handleNumber('maxResponseBytes')}
          helperText="Largest answer in bytes, received and decompressed (default 52428800 = 50 MiB). A larger one is not stored, and the message is an ERROR."
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { min: 1, max: MAX_RESPONSE_BYTES_LIMIT } }}
        />

        <TextField
          label="Accepted Status Codes"
          value={Array.isArray(accepted) ? accepted.join(', ') : getStr(properties, 'acceptedStatusCodes', '')}
          onChange={handleText('acceptedStatusCodes')}
          placeholder="404, 409"
          helperText="4xx and 5xx answers that count as sent, beside every 2xx; separate them with commas. A redirect never counts."
          fullWidth
          sx={{ mb: 2 }}
        />

        <ContentTypePatternField
          label="Binary Response Types"
          value={getStr(properties, 'responseBinaryContentTypes', '')}
          onChange={handleText('responseBinaryContentTypes')}
          effect="An answer of such a type is stored as base64, and any other as text."
        />

        <SignInFields
          types={DESTINATION_SIGN_IN}
          value={getRecord(withHttpAuth(properties), 'auth')}
          onChange={(auth) => {
            const { basicAuth: _saved, ...others } = properties;
            onChange({ ...others, auth });
          }}
          none="Requests go without credentials, but for those in the URL or the headers"
        />
      </Grid>

      <Grid size={12}>
        <Divider sx={{ mb: 2 }} />
        <FormPartsEditor value={formParts} onChange={(next) => { update('formParts', next); }} />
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
          helperText="HTTPS selects TLS material from the Certificates store"
          sx={{ mb: 2, minWidth: 220 }}
        >
          {SCHEMES.map((s) => (
            <MenuItem key={s} value={s}>{s}</MenuItem>
          ))}
        </TextField>

        {(isHttps || hasOAuth2) && (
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
              label="Trust CA"
              type="CA"
              value={getTlsStr(properties, 'caCertId') || undefined}
              onChange={(id) => { updateTls('caCertId', id ?? ''); }}
              helperText={caHelp(isHttps, hasOAuth2)}
            />
          </>
        )}

        {isHttps && (
          <>
            <CertificateSelect
              label="Client certificate (mTLS)"
              requirePrivateKey
              value={getTlsStr(properties, 'clientCertId') || undefined}
              onChange={(id) => { updateTls('clientCertId', id ?? ''); }}
              helperText="Client certificate + key for mutual TLS (optional)"
            />

            <FormControlLabel
              control={(
                <Switch
                  checked={getTlsBool(properties, 'rejectUnauthorized', true)}
                  onChange={(e) => { updateTls('rejectUnauthorized', e.target.checked); }}
                />
              )}
              label="Reject unauthorized certificates"
            />
            <Typography
              variant="caption"
              sx={{
                color: 'text.secondary',
                display: 'block',
                mt: 0.5,
                mb: 1
              }}>
              Keep enabled. Disabling skips server certificate verification (insecure — audited exceptions only).
            </Typography>
          </>
        )}
      </Grid>

      <Grid size={12}>
        <TestConnectionButton connectorType="HTTP" mode="DESTINATION" properties={properties} />
      </Grid>
    </Grid>
  );
}
