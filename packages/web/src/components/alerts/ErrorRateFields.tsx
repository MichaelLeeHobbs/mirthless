import type { ReactNode } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import { MAX_ERROR_RATE_MINUTES } from '@galvanigraph/core-models';
import { FieldRow, NumberField, OptionalFields } from './TriggerFields.js';
import type { TriggerFormValues } from './trigger-form.js';

type ErrorRateValues = TriggerFormValues['errorRate'];

interface ErrorRateFieldsProps {
  readonly values: ErrorRateValues;
  readonly onChange: (values: ErrorRateValues) => void;
}

export function ErrorRateFields({ values, onChange }: ErrorRateFieldsProps): ReactNode {
  return (
    <>
      <Box sx={{ mb: 2 }}>
        <NumberField
          label="Over the last (minutes)" min={1} max={MAX_ERROR_RATE_MINUTES} value={values.windowMinutes}
          onChange={(windowMinutes) => { onChange({ ...values, windowMinutes }); }}
        />
      </Box>
      <OptionalFields label="Too large a share of the messages fails" checked={values.byPercent} onChange={(byPercent) => { onChange({ ...values, byPercent }); }}>
        <FieldRow>
          <NumberField label="More than this percentage" min={0} max={99} whole={false} value={values.percent} onChange={(percent) => { onChange({ ...values, percent }); }} />
          <NumberField
            label="Of at least this many messages" min={1} value={values.ofAtLeast} onChange={(ofAtLeast) => { onChange({ ...values, ofAtLeast }); }}
            helperText="So that one failure in a quiet hour is not 100%."
          />
        </FieldRow>
      </OptionalFields>
      <OptionalFields label="Too many messages fail" checked={values.byCount} onChange={(byCount) => { onChange({ ...values, byCount }); }}>
        <FieldRow>
          <NumberField label="More than this many failures" min={0} value={values.moreThan} onChange={(moreThan) => { onChange({ ...values, moreThan }); }} />
        </FieldRow>
      </OptionalFields>
      <Typography variant="body2" sx={{ color: 'text.secondary' }}>
        Counts messages that end in an error, and those that a queue gives up on, for each channel by itself. A message that is still tried again is no failure. The alert is sent once until the rate is back to normal, or again at each re-alert interval if you set one. Counting starts again when the channel is deployed.
      </Typography>
    </>
  );
}
