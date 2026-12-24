import type { ReactNode } from 'react';
import Box from '@mui/material/Box';
import Checkbox from '@mui/material/Checkbox';
import FormControl from '@mui/material/FormControl';
import FormControlLabel from '@mui/material/FormControlLabel';
import FormLabel from '@mui/material/FormLabel';
import Radio from '@mui/material/Radio';
import RadioGroup from '@mui/material/RadioGroup';
import type { ChannelDetail } from '../../hooks/use-channels.js';

export interface ReprocessChoice {
  /** Null: the whole message. */
  readonly destinations: readonly number[] | null;
  readonly again: boolean;
}

interface Props {
  readonly choice: ReprocessChoice;
  readonly destinations: ChannelDetail['destinations'];
  readonly disabled: boolean;
  readonly onChange: (choice: ReprocessChoice) => void;
}

function whyNot({ enabled, queueMode }: ChannelDetail['destinations'][number]): string {
  if (!enabled) return ' (switched off)';
  return queueMode === 'NEVER' ? ' (does not queue, so it cannot be sent to alone)' : '';
}

export function ReprocessOptions({ choice, destinations, disabled, onChange }: Props): ReactNode {
  const chosen = choice.destinations;
  const toggle = (id: number): void => {
    if (chosen === null) return;
    onChange({ ...choice, destinations: chosen.includes(id) ? chosen.filter((other) => other !== id) : [...chosen, id] });
  };
  return (
    <Box>
      <FormControl disabled={disabled}>
        <FormLabel id="reprocess-what">What to do again</FormLabel>
        <RadioGroup aria-labelledby="reprocess-what" value={chosen === null ? 'whole' : 'destinations'} onChange={(_e, value) => { onChange({ ...choice, destinations: value === 'whole' ? null : [] }); }}>
          <FormControlLabel value="whole" control={<Radio size="small" />} label="The whole message: a new message through today's filters and scripts, to every destination" />
          <FormControlLabel value="destinations" control={<Radio size="small" />} label="Only the send to chosen destinations, as it was sent before" />
        </RadioGroup>
        {chosen !== null && (
          <Box role="group" aria-label="Destinations" sx={{ pl: 3.5, display: 'flex', flexDirection: 'column' }}>
            {destinations.map((d) => (
              <FormControlLabel
                key={d.metaDataId} disabled={disabled || whyNot(d) !== ''} label={`${d.name}${whyNot(d)}`}
                control={<Checkbox size="small" checked={chosen.includes(d.metaDataId)} onChange={() => { toggle(d.metaDataId); }} />}
              />
            ))}
          </Box>
        )}
      </FormControl>
      <FormControlLabel
        disabled={disabled} sx={{ display: 'flex' }}
        control={<Checkbox size="small" checked={choice.again} onChange={(_e, again) => { onChange({ ...choice, again }); }} />}
        label={chosen === null ? 'Also those that were reprocessed before' : 'Also those that are delivered already, or were reprocessed before'}
      />
    </Box>
  );
}
