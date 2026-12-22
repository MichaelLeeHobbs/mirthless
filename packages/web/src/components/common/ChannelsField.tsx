import { useRef, type ReactNode } from 'react';
import Autocomplete from '@mui/material/Autocomplete';
import Box from '@mui/material/Box';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import { useChannels } from '../../hooks/use-channels.js';
import { plural } from '../../lib/format.js';

interface ChannelsFieldProps {
  /** null: every channel. */
  readonly value: readonly string[] | null;
  readonly onChange: (value: readonly string[] | null) => void;
  readonly helperText: string;
  readonly chosenLabel: string;
}

const EVERY = 'every';
const CHOSEN = 'chosen';

/** Every channel or chosen ones. A chosen channel that is not in the reader's list stays chosen (#598). */
export function ChannelsField({ value, onChange, helperText, chosenLabel }: ChannelsFieldProps): ReactNode {
  const { data: channels, isLoading, error } = useChannels();
  // So that a look at "Every channel" and back loses none, above all not one that is not listed.
  const lastChosen = useRef<readonly string[]>([]);

  const options = channels ?? [];
  const chosen = options.filter((c) => value?.includes(c.id) === true);
  const unlisted = (value ?? []).filter((id) => !options.some((c) => c.id === id));

  const handleKind = (kind: string): void => {
    if (kind === EVERY) {
      lastChosen.current = value ?? [];
      onChange(null);
    } else {
      onChange(lastChosen.current);
    }
  };

  const note = (): string | null => {
    if (error) return `Couldn't load the channels: ${error.message}`;
    if (channels === undefined || unlisted.length === 0) return null;
    return `And ${plural(unlisted.length, 'channel')} not in your list: deleted, or outside your access. Saving keeps ${unlisted.length === 1 ? 'it' : 'them'}.`;
  };

  return (
    <Box>
      <TextField
        select label="Channels" size="small" fullWidth value={value === null ? EVERY : CHOSEN}
        onChange={(e) => { handleKind(e.target.value); }}
        helperText={helperText}
      >
        <MenuItem value={EVERY}>Every channel</MenuItem>
        <MenuItem value={CHOSEN}>Chosen channels</MenuItem>
      </TextField>
      {value !== null && (
        <Autocomplete
          multiple size="small" sx={{ mt: 2 }}
          options={options}
          loading={isLoading}
          value={chosen}
          getOptionLabel={(c) => c.name}
          isOptionEqualToValue={(a, b) => a.id === b.id}
          onChange={(_e, next) => { onChange([...unlisted, ...next.map((c) => c.id)]); }}
          renderInput={(params) => (
            <TextField {...params} label={chosenLabel} placeholder="Choose channels" error={error !== null} helperText={note()} />
          )}
        />
      )}
    </Box>
  );
}
