import { useMemo, useState, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import { plural } from '../../lib/format.js';
import { showControls, storedLines } from '../../lib/stored-text.js';
import { useCopyText } from '../../hooks/use-copy-text.js';
import { FONT_FAMILY_MONO } from '../../styles/tokens.js';
import { LongText } from './LongText.js';

interface ContentViewerProps {
  readonly content: string;
  readonly label?: string;
  /** Says at the end of each line how it ends. */
  readonly showLineEnds?: boolean;
}

function formatContent(content: string): string {
  const first = content.trimStart().charAt(0);
  if (first !== '{' && first !== '[') return content;
  try {
    return JSON.stringify(JSON.parse(content), null, 2);
  } catch {
    return content;
  }
}

const LINES_STEP = 1_000;
const NOT_CONTENT = { color: 'text.disabled', userSelect: 'none' } as const;

export function ContentViewer({ content, label, showLineEnds = false }: ContentViewerProps): ReactNode {
  const copy = useCopyText();
  const [shown, setShown] = useState(LINES_STEP);
  const lines = useMemo(() => storedLines(formatContent(content)), [content]);
  const left = lines.length - shown;

  return (
    <Box sx={{ position: 'relative' }}>
      {label && (
        <Typography variant="caption" sx={{ color: 'text.secondary', mb: 0.5, display: 'block' }}>
          {label}
        </Typography>
      )}
      <Box sx={{ position: 'absolute', top: label ? 24 : 4, right: 4, zIndex: 1 }}>
        <Tooltip title="Copy to clipboard">
          <IconButton size="small" aria-label="Copy content" onClick={() => { copy(content, label ?? 'Content'); }}>
            <ContentCopyIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      </Box>
      <Box
        component="pre"
        role="group"
        tabIndex={0}
        aria-label={label ?? 'Stored text'}
        sx={{
          m: 0,
          p: 1.5,
          pr: 5,
          bgcolor: 'action.hover',
          borderRadius: 1,
          overflow: 'auto',
          maxHeight: 400,
          fontSize: '0.8125rem',
          lineHeight: 1.6,
          fontFamily: FONT_FAMILY_MONO,
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere',
        }}
      >
        {lines.slice(0, shown).map((line, i) => (
          <Box key={i} component="span" sx={{ display: 'block', position: 'relative', pl: 6.5 }}>
            <Box component="span" sx={{ ...NOT_CONTENT, position: 'absolute', left: 0, width: 40, textAlign: 'right' }}>
              {String(i + 1)}
            </Box>
            <LongText text={line.text} show={showControls} />
            {showLineEnds && line.end !== '' ? <Box component="span" sx={{ ...NOT_CONTENT, ml: 0.75, fontSize: '0.6875rem' }}>{line.end}</Box> : null}
          </Box>
        ))}
        {left > 0 ? <Button size="small" onClick={() => { setShown(shown + LINES_STEP); }}>{`Show more: ${plural(left, 'line')} left`}</Button> : null}
      </Box>
    </Box>
  );
}
