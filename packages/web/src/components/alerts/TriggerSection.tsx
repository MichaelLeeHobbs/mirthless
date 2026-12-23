import type { ReactNode } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import FormGroup from '@mui/material/FormGroup';
import FormControlLabel from '@mui/material/FormControlLabel';
import Checkbox from '@mui/material/Checkbox';
import { ALERT_TRIGGER_TYPES, CERTIFICATE_NOTICE_DAYS, ERROR_EVENT_TYPES, MAX_ALERT_WINDOW_MINUTES, regexError, type AlertTriggerType } from '@galvanigraph/core-models';
import { humanize } from '../../lib/format.js';
import { ActiveHoursField } from './ActiveHoursField.js';
import { ErrorRateFields } from './ErrorRateFields.js';
import { QueueDepthFields } from './QueueDepthFields.js';
import { NumberField } from './TriggerFields.js';
import type { TriggerFormValues } from './trigger-form.js';

const TRIGGER_LABELS: Readonly<Record<AlertTriggerType, string>> = {
  CHANNEL_ERROR: 'A channel reports an error',
  NO_MESSAGES: 'A started channel receives no messages',
  QUEUE_DEPTH: 'Messages pile up in a queue',
  ERROR_RATE: 'Too many messages fail',
  CERTIFICATE_EXPIRY: 'A certificate expires soon',
};

interface FieldsProps {
  readonly values: TriggerFormValues;
  readonly onChange: (values: TriggerFormValues) => void;
}

interface TriggerSectionProps extends FieldsProps {
  /** Null: every channel. */
  readonly channelIds: readonly string[] | null;
}

export function TriggerSection({ values, onChange, channelIds }: TriggerSectionProps): ReactNode {
  return (
    <Box>
      <Typography variant="h6" gutterBottom>Trigger</Typography>
      <TextField
        select
        label="Trigger when"
        value={values.type}
        onChange={(e) => { onChange({ ...values, type: e.target.value as AlertTriggerType }); }}
        size="small"
        fullWidth
        sx={{ mb: 2, maxWidth: 360 }}
      >
        {ALERT_TRIGGER_TYPES.map((type) => <MenuItem key={type} value={type}>{TRIGGER_LABELS[type]}</MenuItem>)}
      </TextField>

      {values.type === 'CHANNEL_ERROR' ? <ChannelErrorFields values={values} onChange={onChange} /> : null}
      {values.type === 'NO_MESSAGES' ? <NoMessagesFields values={values} onChange={onChange} /> : null}
      {values.type === 'QUEUE_DEPTH' ? (
        <QueueDepthFields
          values={values.queue} channelId={channelIds?.length === 1 ? channelIds[0]! : null}
          onChange={(queue) => { onChange({ ...values, queue }); }}
        />
      ) : null}
      {values.type === 'ERROR_RATE' ? <ErrorRateFields values={values.errorRate} onChange={(errorRate) => { onChange({ ...values, errorRate }); }} /> : null}
      {values.type === 'CERTIFICATE_EXPIRY' ? (
        <Typography variant="body2" color="text.secondary">
          Sent {String(CERTIFICATE_NOTICE_DAYS[0])} days before a certificate expires, {String(CERTIFICATE_NOTICE_DAYS[1])} days before, and once it has expired, for each certificate of
          the Certificates page that a deployed channel uses. Checked every hour. With every channel chosen, it also covers the CA certificate of the email settings.
        </Typography>
      ) : null}
    </Box>
  );
}

function NoMessagesFields({ values, onChange }: FieldsProps): ReactNode {
  return (
    <>
      <Box sx={{ mb: 2 }}>
        <NumberField
          label="Minutes without a message" min={1} max={MAX_ALERT_WINDOW_MINUTES} value={values.silentMinutes}
          onChange={(silentMinutes) => { onChange({ ...values, silentMinutes }); }}
          helperText="Checked every 30 seconds."
        />
      </Box>
      <ActiveHoursField value={values.activeHours} onChange={(activeHours) => { onChange({ ...values, activeHours }); }} />
    </>
  );
}

function ChannelErrorFields({ values, onChange }: FieldsProps): ReactNode {
  const badRegex = regexError(values.regex);
  const handleErrorTypeToggle = (errorType: string): void => {
    const current = [...values.errorTypes];
    const index = current.indexOf(errorType);
    if (index >= 0) {
      current.splice(index, 1);
    } else {
      current.push(errorType);
    }
    onChange({ ...values, errorTypes: current });
  };

  return (
    <>
      <Typography variant="subtitle2" gutterBottom>Error Event Types</Typography>
      <FormGroup row sx={{ mb: 2, columnGap: 1 }}>
        {ERROR_EVENT_TYPES.map((eventType) => (
          <FormControlLabel
            key={eventType}
            control={
              <Checkbox
                checked={values.errorTypes.includes(eventType)}
                onChange={() => { handleErrorTypeToggle(eventType); }}
                size="small"
              />
            }
            label={humanize(eventType)}
          />
        ))}
      </FormGroup>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        Source connector and Destination connector include the scripts that run for them, and Destination transformer includes the response transformer. Choose a script alone to be told only of that one.
      </Typography>

      <TextField
        label="Regex Filter (optional)"
        value={values.regex}
        onChange={(e) => { onChange({ ...values, regex: e.target.value }); }}
        fullWidth
        size="small"
        error={badRegex !== null}
        helperText={badRegex ?? 'Only trigger when the error message matches this regular expression'}
      />
    </>
  );
}
