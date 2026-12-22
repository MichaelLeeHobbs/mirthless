import { type ReactNode } from 'react';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import Box from '@mui/material/Box';
import { useChannelRevision } from '../../hooks/use-channel-revisions.js';
import { CodeDiffEditor } from '../editors/CodeDiffEditor.js';
import { ErrorState } from '../common/states/ErrorState.js';

interface Props {
  readonly channelId: string;
  readonly leftRev: number;
  readonly rightRev: number;
  readonly open: boolean;
  readonly onBack: () => void;
  readonly onClose: () => void;
}

export function RevisionDiffView({ channelId, leftRev, rightRev, open, onBack, onClose }: Props): ReactNode {
  const left = useChannelRevision(channelId, leftRev);
  const right = useChannelRevision(channelId, rightRev);
  const error = left.error ?? right.error;

  return (
    <Dialog open={open} onClose={onClose} maxWidth="xl" fullWidth>
      <DialogTitle>
        Compare Revisions: {String(leftRev)} vs {String(rightRev)}
      </DialogTitle>
      <DialogContent>
        {/* A revision never changes, so two that were read before are still right. One alone would look like a whole channel added or removed. */}
        {left.data && right.data ? (
          <CodeDiffEditor
            label={`Revision ${String(leftRev)} compared with revision ${String(rightRev)}`}
            originalLabel={`Revision ${String(leftRev)}`}
            modifiedLabel={`Revision ${String(rightRev)}`}
            original={JSON.stringify(left.data.snapshot, null, 2)}
            modified={JSON.stringify(right.data.snapshot, null, 2)}
            height="62vh"
          />
        ) : error ? (
          <ErrorState
            title="Couldn't load the revisions to compare"
            error={error}
            onRetry={() => { for (const read of [left, right]) if (read.error) void read.refetch(); }}
          />
        ) : (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 8 }}>
            <CircularProgress />
          </Box>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onBack}>Back</Button>
        <Button onClick={onClose}>Close</Button>
      </DialogActions>
    </Dialog>
  );
}
