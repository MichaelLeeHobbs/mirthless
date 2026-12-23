import type { ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Typography from '@mui/material/Typography';
import type { ReplayedMessageDetail, TestDifference } from '@galvanigraph/core-models';
import { formatTimestamp, humanize } from '../../../lib/format.js';
import { reasonText } from '../../../lib/replay.js';
import { replayVerdictLevel } from '../../../lib/status.js';
import { checkLabel } from '../../../lib/test-case-form.js';
import { StatusChip } from '../../common/StatusChip.js';
import { ErrorState } from '../../common/states/ErrorState.js';
import { LoadingBlock } from '../../common/states/LoadingState.js';
import { CameOutOfTest } from './CameOutOfTest.js';
import { destinationName, type TestedChannel, type TestedChannelDestination } from './tested-channel.js';
import { isLongValue, MONO, shownValue, TextDiff } from './ValueDiff.js';

interface DifferenceProps {
  readonly difference: TestDifference;
  readonly destinations: readonly TestedChannelDestination[];
}

function Difference({ difference: { metaDataId, what, expected, actual }, destinations }: DifferenceProps): ReactNode {
  const label = `${metaDataId === null ? 'The channel' : destinationName(destinations, metaDataId)}: ${checkLabel(what)}`;
  const isText = typeof expected === 'string' && typeof actual === 'string' && isLongValue(what, expected, actual);
  return (
    <Box role="group" aria-label={label} sx={{ py: 1.5, borderTop: 1, borderColor: 'divider' }}>
      <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>{label}</Typography>
      {isText ? <TextDiff label={label} before={expected} after={actual} names={['Deployed', 'Saved']} /> : (
        <>
          <Typography variant="body2" sx={MONO}>Deployed: {shownValue(expected)}</Typography>
          <Typography variant="body2" sx={MONO}>Saved: {shownValue(actual)}</Typography>
        </>
      )}
    </Box>
  );
}

function Detail({ detail, destinations }: { readonly detail: ReplayedMessageDetail; readonly destinations: readonly TestedChannelDestination[] }): ReactNode {
  const { message: { receivedAt, verdict, reasons, asStored }, differences, deployed, saved } = detail;
  const stopped = ([['Deployed', deployed], ['Saved', saved]] as const).filter(([, result]) => result?.outcome === 'NOT_RUN');
  return (
    <>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', mb: 1 }}>
        <StatusChip label={humanize(verdict)} level={replayVerdictLevel(verdict)} />
        <Typography variant="body2" sx={{ color: 'text.secondary' }}>Received {formatTimestamp(receivedAt)}</Typography>
      </Box>
      {reasons.length > 0 ? (
        <Alert severity="info" sx={{ mb: 1 }}>
          {verdict === 'DIFFERS' ? 'There may be more differences than these:' : 'It cannot be told whether it comes out the same:'}
          {reasons.map((reason) => <Box key={reason}>{reasonText(reason)}</Box>)}
        </Alert>
      ) : null}
      {verdict === 'NOT_RUN' ? <Alert severity="info" sx={{ mb: 1 }}>The server was too busy to run it. Close this and open the message again.</Alert> : null}
      {stopped.map(([name, result]) => <Alert key={name} severity="error" sx={{ mb: 1, overflowWrap: 'anywhere' }}>{name}: {result?.error}</Alert>)}
      {asStored === false ? <Alert severity="info" sx={{ mb: 1 }}>The deployed channel gives something else now than what is stored of this message.</Alert> : null}
      {differences.map((difference) => <Difference key={`${String(difference.metaDataId)} ${difference.what}`} difference={difference} destinations={destinations} />)}
      {saved !== null && saved.outcome !== 'NOT_RUN' ? (
        <Box component="section" aria-label="All that came out of the saved channel" sx={{ pt: 1.5, borderTop: 1, borderColor: 'divider' }}>
          <Typography variant="subtitle1" component="h3" sx={{ fontWeight: 600 }}>All that came out of the saved channel</Typography>
          <CameOutOfTest result={saved} destinations={destinations} />
        </Box>
      ) : null}
    </>
  );
}

interface ReplayedMessageDialogProps {
  readonly channel: TestedChannel;
  readonly messageId: number;
  readonly detail: ReplayedMessageDetail | undefined;
  readonly error: Error | null;
  readonly onRetry: () => void;
  readonly onClose: () => void;
}

export function ReplayedMessageDialog({ channel, messageId, detail, error, onRetry, onClose }: ReplayedMessageDialogProps): ReactNode {
  return (
    <Dialog open onClose={onClose} maxWidth="lg" fullWidth aria-labelledby="replayed-message-title">
      <DialogTitle id="replayed-message-title">Message {messageId}, deployed and saved</DialogTitle>
      <DialogContent>
        {detail !== undefined ? <Detail detail={detail} destinations={channel.destinations} /> : null}
        {detail === undefined && error !== null ? <ErrorState title="Couldn't compare the message" error={error} onRetry={onRetry} /> : null}
        {detail === undefined && error === null ? <LoadingBlock /> : null}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>
    </Dialog>
  );
}
