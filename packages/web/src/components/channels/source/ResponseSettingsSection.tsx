import { type ReactNode } from 'react';
import { Controller, useController, useWatch, type Control, type FieldErrors } from 'react-hook-form';
import Alert from '@mui/material/Alert';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import Typography from '@mui/material/Typography';
import type { ChannelFormData } from '../../../pages/ChannelEditorPage.js';
import { chosenResponseDestination, responseDestinationProblem } from '../../../lib/response-destination.js';
import type { DestinationFormValues } from '../destinations/types.js';

const PASSED_ON = 'Errors are reported to the sender as with After destinations. An MLLP source passes the response on only when its own response mode is Passthrough.';

const RESPONSE_MODES: ReadonlyArray<{ readonly value: string; readonly label: string; readonly help: string }> = [
  {
    value: 'AUTO_AFTER_DESTINATIONS', label: 'After destinations',
    help: 'A failed destination is reported to the sender as an error, so the sender may resend.',
  },
  {
    value: 'AUTO_AFTER_TRANSFORMER', label: 'After source transformer',
    help: 'The sender gets an error only when the message fails before its destinations. A failed destination is recorded and alerted but not reported back. The answer still comes after the destinations.',
  },
  {
    value: 'AUTO_BEFORE', label: 'On receipt',
    help: 'The sender gets a success as soon as the message is stored. The channel then processes its messages one at a time, in order. A failure is recorded and alerted but not reported back. Needs a storage mode that keeps the received message.',
  },
  { value: 'NONE', label: 'None (no response)', help: 'The sender gets no response. A DICOM sender still gets a status.' },
  { value: 'POSTPROCESSOR', label: 'Postprocessor (what the script returns)', help: PASSED_ON },
  { value: 'DESTINATION', label: 'Destination (the answer that one destination got)', help: PASSED_ON },
];

const NO_RESPONSE_WARNING =
  'A sender that waits for an acknowledgement gets none, over MLLP nothing at all, and may send the message again. '
  + 'An HTTP source answers with its status code and no body. '
  + 'A channel or script that hands a message to this one is told of no failure at all, so alert on this channel.';

interface ResponseDestinationFieldProps {
  readonly control: Control<ChannelFormData>;
  readonly destinations: readonly DestinationFormValues[];
}

/** The option for a choice that is no destination of the channel. */
const MISSING = 'missing';

function ResponseDestinationField({ control, destinations }: ResponseDestinationFieldProps): ReactNode {
  const { field } = useController({ control, name: 'responseDestination' });
  const choice = field.value;
  const chosen = chosenResponseDestination(choice, destinations);
  const problem = responseDestinationProblem(choice, destinations);
  const missing = !chosen && choice.name !== '';
  const blocked = destinations.length === 0 ? 'This channel has no destinations: add one on the Destinations tab.' : problem?.text;
  return (
    <>
      <TextField
        select
        fullWidth
        label="Response Destination"
        name={field.name}
        inputRef={field.ref}
        onBlur={field.onBlur}
        value={chosen?.id ?? (missing ? MISSING : '')}
        onChange={(e) => {
          const picked = destinations.find((d) => d.id === e.target.value);
          if (picked) field.onChange({ id: picked.id, name: picked.name });
        }}
        error={problem?.severity === 'error'}
        helperText={problem === null ? "The channel's response is the answer this destination got." : problem.severity === 'error' && blocked}
        sx={{ mt: 2, maxWidth: 560 }}
      >
        {missing && <MenuItem value={MISSING} disabled>{choice.name} (not in this channel)</MenuItem>}
        {destinations.map((d) => (
          <MenuItem key={d.id} value={d.id}>{d.enabled ? d.name : `${d.name} (disabled)`}</MenuItem>
        ))}
      </TextField>
      {problem?.severity === 'warning' && <Alert severity="warning" sx={{ mt: 2, maxWidth: 560 }}>{problem.text}</Alert>}
    </>
  );
}

interface ResponseSettingsSectionProps extends ResponseDestinationFieldProps {
  readonly errors: FieldErrors<ChannelFormData>;
}

export function ResponseSettingsSection({ control, destinations }: ResponseSettingsSectionProps): ReactNode {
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
          <TextField {...field} label="Response Mode" select fullWidth sx={{ maxWidth: 560 }} helperText={RESPONSE_MODES.find((m) => m.value === mode)?.help}>
            {RESPONSE_MODES.map((m) => (
              <MenuItem key={m.value} value={m.value}>{m.label}</MenuItem>
            ))}
          </TextField>
        )}
      />
      {mode === 'NONE' && <Alert severity="warning" sx={{ mt: 2, maxWidth: 560 }}>{NO_RESPONSE_WARNING}</Alert>}
      {mode === 'DESTINATION' && <ResponseDestinationField control={control} destinations={destinations} />}
    </>
  );
}
