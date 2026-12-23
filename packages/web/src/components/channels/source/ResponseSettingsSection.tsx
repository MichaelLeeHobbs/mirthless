import { type ReactNode } from 'react';
import { Controller, useWatch, type Control, type FieldErrors } from 'react-hook-form';
import Alert from '@mui/material/Alert';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import Typography from '@mui/material/Typography';
import type { ChannelFormData } from '../../../pages/ChannelEditorPage.js';

const RESPONSE_MODES: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: 'AUTO_AFTER_DESTINATIONS', label: 'After destinations' },
  { value: 'AUTO_AFTER_TRANSFORMER', label: 'After source transformer' },
  { value: 'AUTO_BEFORE', label: 'On receipt' },
  { value: 'NONE', label: 'None (no response)' },
  { value: 'POSTPROCESSOR', label: 'Postprocessor (what the script returns)' },
  { value: 'DESTINATION', label: 'Destination (the answer that one destination got)' },
];

const RESPONSE_MODE_HELP =
  'After destinations: a failed destination is reported to the sender as an error, so the sender may resend. '
  + 'After source transformer or On receipt: the sender gets a success once the message is accepted; '
  + 'a failed destination is recorded and alerted but not reported back. '
  + 'Postprocessor or Destination: the response is taken from there, and errors are reported as with After destinations. '
  + 'An MLLP source passes it on only when its own response mode is Passthrough. '
  + 'On receipt: for now the answer still comes when the message has been through every destination.';

const NO_RESPONSE_WARNING =
  'A sender that waits for an acknowledgement gets none, over MLLP nothing at all, and may send the message again. '
  + 'An HTTP source answers with its status code and no body. '
  + 'A channel or script that hands a message to this one is told of no failure at all, so alert on this channel.';

interface ResponseSettingsSectionProps {
  readonly control: Control<ChannelFormData>;
  readonly errors: FieldErrors<ChannelFormData>;
}

export function ResponseSettingsSection({ control }: ResponseSettingsSectionProps): ReactNode {
  const mode = useWatch({ control, name: 'responseMode' });
  return (
    <>
      <Typography variant="subtitle1" sx={{ fontWeight: 600, mb: 2 }}>
        Response Settings
      </Typography>

      <Controller
        name="responseMode"
        control={control}
        render={({ field }) => (
          <TextField {...field} label="Response Mode" select fullWidth sx={{ maxWidth: 560 }} helperText={RESPONSE_MODE_HELP}>
            {RESPONSE_MODES.map((m) => (
              <MenuItem key={m.value} value={m.value}>{m.label}</MenuItem>
            ))}
          </TextField>
        )}
      />
      {mode === 'NONE' && <Alert severity="warning" sx={{ mt: 2, maxWidth: 560 }}>{NO_RESPONSE_WARNING}</Alert>}
    </>
  );
}
