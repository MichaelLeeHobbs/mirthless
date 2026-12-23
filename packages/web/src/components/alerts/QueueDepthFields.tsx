import type { ReactNode } from 'react';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { MAX_ALERT_WINDOW_MINUTES } from '@galvanigraph/core-models';
import { useChannel } from '../../hooks/use-channels.js';
import { FieldRow, NumberField, OptionalFields } from './TriggerFields.js';
import type { TriggerFormValues } from './trigger-form.js';

type QueueValues = TriggerFormValues['queue'];

interface QueueDepthFieldsProps {
  readonly values: QueueValues;
  readonly onChange: (values: QueueValues) => void;
  /** The one channel that the alert is for, or null for more or for every one. */
  readonly channelId: string | null;
}

export function QueueDepthFields({ values, onChange, channelId }: QueueDepthFieldsProps): ReactNode {
  return (
    <>
      <QueueField value={values.destination} onChange={(destination) => { onChange({ ...values, destination }); }} channelId={channelId} />
      <OptionalFields label="Too many messages are queued" checked={values.byDepth} onChange={(byDepth) => { onChange({ ...values, byDepth }); }}>
        <FieldRow>
          <NumberField label="More than this many messages" min={0} value={values.moreThan} onChange={(moreThan) => { onChange({ ...values, moreThan }); }} />
          <NumberField label="For this many minutes" min={1} max={MAX_ALERT_WINDOW_MINUTES} value={values.forMinutes} onChange={(forMinutes) => { onChange({ ...values, forMinutes }); }} />
        </FieldRow>
      </OptionalFields>
      <OptionalFields label="A message is queued for too long" checked={values.byAge} onChange={(byAge) => { onChange({ ...values, byAge }); }}>
        <FieldRow>
          <NumberField label="Longer than this many minutes" min={1} max={MAX_ALERT_WINDOW_MINUTES} value={values.oldestMinutes} onChange={(oldestMinutes) => { onChange({ ...values, oldestMinutes }); }} />
        </FieldRow>
      </OptionalFields>
      <Typography variant="body2" sx={{ color: 'text.secondary' }}>
        Counts what waits for a destination, and messages answered on receipt that have not run yet, for each channel by itself. The alert is sent once until the queue is back to normal, or again at each re-alert interval if you set one. A stopped channel is not checked.
      </Typography>
    </>
  );
}

const EVERY = 'every';

function QueueField({ value, onChange, channelId }: { readonly value: number | null; readonly onChange: (value: number | null) => void; readonly channelId: string | null }): ReactNode {
  const { data: channel, error } = useChannel(channelId);
  const destinations = channelId === null ? [] : channel?.destinations ?? [];
  const unlisted = value !== null && !destinations.some((d) => d.metaDataId === value);
  const help = (): string => {
    if (channelId === null) return 'Choose one channel below to watch the queue of one destination.';
    if (error) return `Couldn't load the destinations: ${error.message}`;
    return unlisted && channel ? 'The channel no longer has this destination, so the alert is never sent. Choose another.' : 'The queues that count together.';
  };
  return (
    <TextField
      select label="Queue" size="small" fullWidth disabled={channelId === null}
      value={value === null ? EVERY : String(value)}
      onChange={(e) => { onChange(e.target.value === EVERY ? null : Number(e.target.value)); }}
      error={(unlisted && channel !== undefined) || (channelId !== null && error !== null)} helperText={help()}
      sx={{ mb: 2, maxWidth: 360, display: 'flex' }}
    >
      <MenuItem value={EVERY}>Every queue of the channel</MenuItem>
      {destinations.map((d) => <MenuItem key={d.metaDataId} value={String(d.metaDataId)}>{d.name}</MenuItem>)}
      {unlisted ? <MenuItem value={String(value)}>{`Destination ${String(value)}`}</MenuItem> : null}
    </TextField>
  );
}
