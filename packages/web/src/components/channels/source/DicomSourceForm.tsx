import { useEffect, useRef, type ReactNode } from 'react';
import Grid from '@mui/material/Grid';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import Typography from '@mui/material/Typography';
import { DEFAULT_MAX_INSTANCE_BYTES } from '@galvanigraph/core-models';
import type { SourceConnectorFormProps } from './types.js';
import { DICOM_SOURCE_DEFAULTS } from './connector-defaults.js';
import { TestConnectionButton } from '../../common/TestConnectionButton.js';
import { getStr, getNum, propertyUpdaters } from '../common/connector-properties.js';

const DISPATCH_MODES = ['PER_FILE', 'PER_ASSOCIATION'] as const;
/** What becomes of a stored image. Whatever it is, an image that a message can still need stays. */
const POST_ACTIONS = [
  { value: 'DELETE', label: 'Delete', help: 'The image is deleted once every destination has it. After that its message cannot be reprocessed.' },
  { value: 'MOVE', label: 'Move', help: 'The image is moved once every destination has it, or once its message is deleted. Nothing here removes it after that.' },
  { value: 'WITH_MESSAGE', label: 'Delete with the message', help: 'The image stays as long as a message about it does, so the message can be reprocessed. It goes when the message is deleted or pruned.' },
  { value: 'NONE', label: 'None', help: 'The image stays for good, also once its message is deleted. Nothing here removes it.' },
] as const;

export function DicomSourceForm({ properties, onChange }: SourceConnectorFormProps): ReactNode {
  const initializedRef = useRef(false);

  useEffect(() => {
    if (initializedRef.current) return;
    initializedRef.current = true;

    if (Object.keys(properties).length === 0) {
      onChange({ ...DICOM_SOURCE_DEFAULTS });
    }
  }, [properties, onChange]);

  const { handleText, handleNumber } = propertyUpdaters(properties, onChange);

  const postAction = getStr(properties, 'postAction', 'DELETE');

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
          DICOM Listener
        </Typography>

        <TextField
          label="Port"
          type="number"
          value={getNum(properties, 'port', 4242)}
          onChange={handleNumber('port')}
          helperText="DICOM SCP port (1-65535)"
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { min: 1, max: 65535 } }}
        />

        <TextField
          label="AE Title"
          value={getStr(properties, 'aeTitle', 'GALVANIGRAPH')}
          onChange={handleText('aeTitle')}
          helperText="Application Entity Title (max 16 characters)"
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { maxLength: 16 } }}
        />

        <TextField
          label="Storage Directory"
          value={getStr(properties, 'storageDir', '')}
          onChange={handleText('storageDir')}
          helperText="Absolute path under FILE_CONNECTOR_ROOTS for received files"
          fullWidth
          sx={{ mb: 2 }}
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
          Processing
        </Typography>

        <TextField
          label="Connection Timeout (ms)"
          type="number"
          value={getNum(properties, 'connectionTimeoutMs', 10000)}
          onChange={handleNumber('connectionTimeoutMs')}
          helperText="Connect, association and PDU timeout"
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { min: 1000 } }}
        />

        <TextField
          label="Max Instance Bytes"
          type="number"
          value={getNum(properties, 'maxInstanceBytes', DEFAULT_MAX_INSTANCE_BYTES)}
          onChange={handleNumber('maxInstanceBytes')}
          helperText={`Largest image taken; a larger one is refused (default ${String(DEFAULT_MAX_INSTANCE_BYTES)} = 2 GB)`}
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { min: 1 } }}
        />

        <TextField
          label="Dispatch Mode"
          value={getStr(properties, 'dispatchMode', 'PER_FILE')}
          onChange={handleText('dispatchMode')}
          select
          fullWidth
          sx={{ mb: 2 }}
        >
          {DISPATCH_MODES.map((m) => (
            <MenuItem key={m} value={m}>
              {m === 'PER_FILE' ? 'Per File' : 'Per Association'}
            </MenuItem>
          ))}
        </TextField>

        <TextField
          label="Post Action"
          value={postAction}
          onChange={handleText('postAction')}
          helperText={POST_ACTIONS.find(({ value }) => value === postAction)?.help}
          select
          fullWidth
          sx={{ mb: 2 }}
        >
          {POST_ACTIONS.map(({ value, label }) => (
            <MenuItem key={value} value={value}>{label}</MenuItem>
          ))}
        </TextField>

        {postAction === 'MOVE' && (
          <TextField
            label="Move-To Directory"
            value={getStr(properties, 'moveToDirectory', '')}
            onChange={handleText('moveToDirectory')}
            helperText="Absolute path under FILE_CONNECTOR_ROOTS; files move here once no message can still need them"
            fullWidth
            sx={{ mb: 2 }}
          />
        )}
      </Grid>

      <Grid size={12}>
        <TestConnectionButton connectorType="DICOM" mode="SOURCE" properties={properties} />
      </Grid>
    </Grid>
  );
}
