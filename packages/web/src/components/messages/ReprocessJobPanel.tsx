import { useState, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import LinearProgress from '@mui/material/LinearProgress';
import Paper from '@mui/material/Paper';
import Typography from '@mui/material/Typography';
import type { ChannelDetail } from '../../hooks/use-channels.js';
import { useCancelReprocess, useLatestReprocessJob } from '../../hooks/use-reprocess-jobs.js';
import { formatTimestamp } from '../../lib/format.js';
import { jobCounts, jobLevel, jobTitle } from '../../lib/reprocess-job.js';
import { ErrorState } from '../common/states/ErrorState.js';
import { StatusDot } from '../common/StatusChip.js';
import { ReprocessItemsDialog } from './ReprocessItemsDialog.js';

interface Props {
  readonly channelId: string;
  /** Whether the reader may reprocess here. */
  readonly enabled: boolean;
  readonly destinations: ChannelDetail['destinations'];
  readonly onOpenMessage: (messageId: number) => void;
}

/** The channel's newest reprocess job, running or not. */
export function ReprocessJobPanel({ channelId, enabled, destinations, onOpenMessage }: Props): ReactNode {
  const { data: job, error, refetch } = useLatestReprocessJob(channelId, enabled);
  const cancel = useCancelReprocess(channelId);
  const [itemsOpen, setItemsOpen] = useState(false);
  if (!enabled) return null;
  if (error) return <ErrorState title="Couldn't load the reprocess job" error={error} onRetry={() => void refetch()} sx={{ mb: 2 }} />;
  if (!job) return null;
  const running = job.state === 'RUNNING';

  return (
    <Paper variant="outlined" component="section" aria-label="Reprocess job" sx={{ mb: 2, px: 2, py: 1.25 }}>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 1.5, rowGap: 0.5 }}>
        <StatusDot level={jobLevel(job)} />
        <Box sx={{ flex: '1 1 240px', minWidth: 0 }}>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>{jobTitle(job)}</Typography>
          <Typography variant="body2" color="text.secondary">
            {jobCounts(job)} · started {formatTimestamp(job.startedAt)}{job.startedBy === null ? '' : ` by ${job.startedBy}`}{running ? `, at most ${job.ratePerMinute.toLocaleString()} a minute` : ''}
          </Typography>
        </Box>
        <Button size="small" onClick={() => { setItemsOpen(true); }}>Show messages</Button>
        {running && <Button size="small" color="error" disabled={cancel.isPending} onClick={() => { cancel.mutate(job.id); }}>Cancel job</Button>}
      </Box>
      {running && <LinearProgress variant="determinate" aria-label="Messages done" value={((job.done + job.failed) / job.total) * 100} sx={{ mt: 1, height: 6, borderRadius: 1 }} />}
      {itemsOpen && (
        <ReprocessItemsDialog
          channelId={channelId} job={job} destinations={destinations} onClose={() => { setItemsOpen(false); }}
          onOpenMessage={(id) => { setItemsOpen(false); onOpenMessage(id); }}
        />
      )}
    </Paper>
  );
}
