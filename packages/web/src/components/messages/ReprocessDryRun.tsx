import type { ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import type { ReprocessPreview } from '@galvanigraph/core-models';
import { formatTimestamp, plural } from '../../lib/format.js';
import { leftOutLines } from '../../lib/reprocess-job.js';
import { MessageList } from '../common/MessageList.js';

interface Props {
  readonly preview: ReprocessPreview;
  /** Not only the sends to chosen destinations. */
  readonly whole: boolean;
}

function whatItDoes({ messages, items, destinations }: ReprocessPreview, whole: boolean): string {
  const names = destinations.map((d) => d.name).join(', ');
  if (!whole) return `${plural(items, 'send')} of ${plural(messages, 'message')} again to ${names}`;
  return `${plural(messages, 'new message')}, each to ${names === '' ? 'no destination' : names}`;
}

/** Nothing is changed until it is confirmed. */
export function ReprocessDryRun({ preview, whole }: Props): ReactNode {
  const { items, receivedFrom, receivedTo, destinations, leftOut } = preview;
  const lines = leftOutLines(leftOut);
  const twice = destinations.filter((d) => d.delivered > 0).map((d) => `${d.name} has ${d.delivered.toLocaleString()} of these already, or may have, and gets them again.`);
  return (
    <Box role="region" aria-label="What it would do" sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
      {items === 0 ? <Alert severity="info">No message is left to reprocess.</Alert> : (
        <div>
          <Typography sx={{ fontWeight: 600 }}>{whatItDoes(preview, whole)}</Typography>
          <Typography variant="body2" color="text.secondary">Received {formatTimestamp(receivedFrom)} to {formatTimestamp(receivedTo)}</Typography>
        </div>
      )}
      {twice.length > 0 && <Alert severity="warning"><MessageList messages={twice} /></Alert>}
      {lines.length > 0 && (
        <div>
          <Typography variant="body2">Left out:</Typography>
          <MessageList messages={lines} />
        </div>
      )}
    </Box>
  );
}
