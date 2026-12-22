import type { ReactNode } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import { ChannelsField } from '../common/ChannelsField.js';

interface ChannelsSectionProps {
  /** null: every channel. */
  readonly channelIds: readonly string[] | null;
  readonly onChange: (channelIds: readonly string[] | null) => void;
}

export function ChannelsSection({ channelIds, onChange }: ChannelsSectionProps): ReactNode {
  return (
    <Box>
      <Typography variant="h6" sx={{ mb: 2 }}>Channels</Typography>
      <ChannelsField value={channelIds} onChange={onChange} helperText="The channels this alert watches." chosenLabel="Watched channels" />
    </Box>
  );
}
