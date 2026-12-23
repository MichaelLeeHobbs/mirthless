import { type ReactNode } from 'react';
import { mirthDraftRefusal } from '@galvanigraph/core-models';
import Box from '@mui/material/Box';

/** Tells, where a script is closed, that it is a draft someone has to accept. */
export function DraftMark({ script }: { readonly script: string }): ReactNode {
  return mirthDraftRefusal(script) === null ? null : <Box component="span" sx={{ color: 'warning.main', ml: 1 }}>Draft</Box>;
}
