import type { ReactNode } from 'react';
import Box from '@mui/material/Box';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import { useCopyText } from '../../hooks/use-copy-text.js';
import { FONT_FAMILY_MONO } from '../../styles/tokens.js';

interface CopyableTextProps {
  readonly text: string;
  /** What the text is, for the button and the notice. */
  readonly name: string;
}

export function CopyableText({ text, name }: CopyableTextProps): ReactNode {
  const copy = useCopyText();
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
      <Typography variant="body2" sx={{ fontFamily: FONT_FAMILY_MONO, overflowWrap: 'anywhere', minWidth: 0 }}>{text}</Typography>
      <Tooltip title={`Copy ${name}`}>
        <IconButton size="small" aria-label={`Copy ${name}`} onClick={() => { copy(text, name); }}><ContentCopyIcon fontSize="small" /></IconButton>
      </Tooltip>
    </Box>
  );
}
