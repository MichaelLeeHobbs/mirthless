// Property keys are tcpMllpDestinationPropertiesSchema's in core-models. TLS,
// frame bytes and template are not surfaced: TCP TLS is inline PEM until it
// gets the certificate-store lookup HTTP, Kafka and AMQP have.

import { useEffect, useRef, type ReactNode } from 'react';
import Grid from '@mui/material/Grid';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import Typography from '@mui/material/Typography';
import FormControlLabel from '@mui/material/FormControlLabel';
import FormHelperText from '@mui/material/FormHelperText';
import Switch from '@mui/material/Switch';
import type { DestConnectorFormProps } from './types.js';
import { TCP_MLLP_DEST_DEFAULTS } from './connector-defaults.js';
import { CHARSET_OPTIONS } from '../common/charset-options.js';
import { TestConnectionButton } from '../../common/TestConnectionButton.js';
import { getStr, getNum, getBool, propertyUpdaters } from '../common/connector-properties.js';

export function TcpMllpDestinationForm({ properties, onChange }: DestConnectorFormProps): ReactNode {
  const initializedRef = useRef(false);

  useEffect(() => {
    if (initializedRef.current) return;
    initializedRef.current = true;

    if (Object.keys(properties).length === 0) {
      onChange({ ...TCP_MLLP_DEST_DEFAULTS });
    }
  }, [properties, onChange]);

  const { handleText, handleNumber, handleBool } = propertyUpdaters(properties, onChange);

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
          Network
        </Typography>

        <TextField
          label="Remote Host"
          value={getStr(properties, 'host', 'localhost')}
          onChange={handleText('host')}
          helperText="Hostname or IP of the remote server"
          fullWidth
          sx={{ mb: 2 }}
        />

        <TextField
          label="Remote Port"
          type="number"
          value={getNum(properties, 'port', 6661)}
          onChange={handleNumber('port')}
          helperText="TCP port (1-65535)"
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { min: 1, max: 65535 } }}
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
          Connection
        </Typography>

        <TextField
          label="Max Connections"
          type="number"
          value={getNum(properties, 'maxConnections', 5)}
          onChange={handleNumber('maxConnections')}
          helperText="Size of the outbound connection pool"
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { min: 1, max: 1000 } }}
        />

        <TextField
          label="Response Timeout (ms)"
          type="number"
          value={getNum(properties, 'responseTimeout', 30000)}
          onChange={handleNumber('responseTimeout')}
          helperText="Timeout waiting for the ACK response"
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { min: 1 } }}
        />

        <TextField
          label="Acquire Timeout (ms)"
          type="number"
          value={getNum(properties, 'acquireTimeoutMs', 30000)}
          onChange={handleNumber('acquireTimeoutMs')}
          helperText="Max wait for a pooled socket before the send fails"
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { min: 1 } }}
        />

        <TextField
          label="Charset"
          value={getStr(properties, 'charset', 'utf-8')}
          onChange={handleText('charset')}
          select
          helperText="Payload encoding for MLLP framing"
          fullWidth
          sx={{ mb: 2 }}
        >
          {CHARSET_OPTIONS.map((o) => (
            <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>
          ))}
        </TextField>

        <FormControlLabel
          control={(
            <Switch
              checked={getBool(properties, 'retryRefusals', false)}
              onChange={handleBool('retryRefusals')}
              slotProps={{ input: { 'aria-describedby': 'retry-refusals-help' } }}
            />
          )}
          label="Retry Refusals"
        />
        <FormHelperText id="retry-refusals-help" sx={{ mb: 2 }}>
          With a queue, send a message again that the partner refuses (AE, AR, CE or CR) or answers
          with another control ID. Off, it ends in error and the next message goes out.
        </FormHelperText>
      </Grid>

      <Grid size={12}>
        <TestConnectionButton connectorType="TCP_MLLP" mode="DESTINATION" properties={properties} />
      </Grid>
    </Grid>
  );
}
