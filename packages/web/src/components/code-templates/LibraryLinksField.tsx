// D-310: a library write needs Change code templates on every linked channel, before and after, so a group-limited writer can link only their own channels. Links outside the reader's access show only as a count and are never sent back.

import type { ReactNode } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import { ChannelsField } from '../common/ChannelsField.js';

interface LibraryLinksFieldProps {
  /** null: every channel. */
  readonly value: readonly string[] | null;
  /** Links the reader cannot see, left out of `value`. */
  readonly outsideScopeCount: number;
  readonly onChange: (value: readonly string[] | null) => void;
}

export function LibraryLinksField({ value, outsideScopeCount, onChange }: LibraryLinksFieldProps): ReactNode {
  return (
    <Box>
      <ChannelsField
        value={value} onChange={onChange}
        helperText="The channels whose scripts get this library's templates." chosenLabel="Linked channels"
      />
      {outsideScopeCount > 0 && (
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
          +{String(outsideScopeCount)} outside your access. Changing the links needs access to those channels too.
        </Typography>
      )}
    </Box>
  );
}
