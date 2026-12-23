import { useState, type ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { REPROCESS_CONFIRM_OVER, REPROCESS_MAX_PER_MINUTE } from '@galvanigraph/core-models';
import type { ChannelDetail } from '../../hooks/use-channels.js';
import { useReprocessPreview, useStartReprocess } from '../../hooks/use-reprocess-jobs.js';
import { plural } from '../../lib/format.js';
import { durationText, type ReprocessRequest, type ReprocessSelection } from '../../lib/reprocess-job.js';
import { useNotification } from '../../stores/notification.store.js';
import { ReprocessDryRun } from './ReprocessDryRun.js';
import { ReprocessOptions, type ReprocessChoice } from './ReprocessOptions.js';

const DEFAULT_PER_MINUTE = '60';

interface Props {
  readonly channelId: string;
  readonly selection: ReprocessSelection;
  /** What was selected, as a sentence. */
  readonly selected: string;
  readonly destinations: ChannelDetail['destinations'];
  readonly onClose: () => void;
  readonly onStarted: () => void;
}

function requestOf(selection: ReprocessSelection, { destinations, again }: ReprocessChoice): ReprocessRequest {
  return { ...selection, ...(destinations === null ? {} : { destinations }), again };
}

/** The rate, or null for a text that is none. */
function rateOf(text: string): number | null {
  const rate = Number(text);
  return Number.isInteger(rate) && rate >= 1 && rate <= REPROCESS_MAX_PER_MINUTE ? rate : null;
}

export function ReprocessDialog({ channelId, selection, selected, destinations, onClose, onStarted }: Props): ReactNode {
  const [choice, setChoice] = useState<ReprocessChoice>({ destinations: null, again: false });
  const [rateText, setRateText] = useState(DEFAULT_PER_MINUTE);
  const [typed, setTyped] = useState('');
  const preview = useReprocessPreview(channelId);
  const start = useStartReprocess(channelId);
  const { notify } = useNotification();

  const found = preview.data;
  const rate = rateOf(rateText);
  const mustType = found !== undefined && found.items > REPROCESS_CONFIRM_OVER;
  const ready = found !== undefined && found.items > 0 && rate !== null && (!mustType || typed === String(found.items));
  const busy = preview.isPending || start.isPending;

  const lookAgain = (): void => { setTyped(''); preview.reset(); start.reset(); };
  const handleChoice = (next: ReprocessChoice): void => { setChoice(next); lookAgain(); };
  const handleLook = (): void => { lookAgain(); preview.mutate(requestOf(selection, choice)); };
  const handleStart = (): void => {
    if (!ready) return;
    start.mutate({ ...requestOf(selection, choice), ratePerMinute: rate, confirmed: found.confirmed }, {
      onSuccess: () => { notify(`Reprocessing ${plural(found.messages, 'message')}`, 'success'); onStarted(); },
      // Whatever refused it, the list that was shown is not known to hold any more.
      onError: () => { preview.reset(); setTyped(''); },
    });
  };

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Reprocess messages</DialogTitle>
      <DialogContent dividers sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <Typography>{selected}</Typography>
        <ReprocessOptions choice={choice} destinations={destinations} disabled={busy} onChange={handleChoice} />
        <TextField
          label="Messages per minute" size="small" type="number" value={rateText} disabled={busy} error={rate === null} sx={{ width: { sm: 260 } }}
          onChange={(e) => { setRateText(e.target.value); }}
          helperText={rate === null ? `A whole number from 1 to ${REPROCESS_MAX_PER_MINUTE.toLocaleString()}` : found && found.items > 0 ? `Takes at least ${durationText(found.items, rate)}` : 'At most. One message at a time.'}
          slotProps={{ htmlInput: { min: 1, max: REPROCESS_MAX_PER_MINUTE } }}
        />
        {found && <ReprocessDryRun preview={found} whole={choice.destinations === null} />}
        {mustType && (
          <TextField autoFocus label={`Type ${String(found.items)} to confirm`} size="small" value={typed} disabled={busy} sx={{ width: { sm: 260 } }} onChange={(e) => { setTyped(e.target.value); }} />
        )}
        {(preview.error ?? start.error) && <Alert severity="error">{(preview.error ?? start.error)?.message}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>Close</Button>
        {found && found.items > 0
          ? <Button variant="contained" color="warning" disabled={busy || !ready} onClick={handleStart}>Reprocess {found.items.toLocaleString()}</Button>
          : (
            <Button variant="contained" disabled={busy || choice.destinations?.length === 0} startIcon={preview.isPending ? <CircularProgress size={16} /> : undefined} onClick={handleLook}>
              Show what it would do
            </Button>
          )}
      </DialogActions>
    </Dialog>
  );
}
