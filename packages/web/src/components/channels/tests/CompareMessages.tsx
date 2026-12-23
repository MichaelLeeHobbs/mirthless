import { useState, type ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import Link from '@mui/material/Link';
import MenuItem from '@mui/material/MenuItem';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import CompareArrowsIcon from '@mui/icons-material/CompareArrows';
import { MAX_REPLAYED_MESSAGES, type ChannelReplay, type ReplayedMessage } from '@galvanigraph/core-models';
import { useChannelReplay, useReplayedMessage } from '../../../hooks/use-channel-replay.js';
import { formatTimestamp, humanize, plural } from '../../../lib/format.js';
import { reasonText, toLookAt } from '../../../lib/replay.js';
import { HIDE_ON_PHONE } from '../../../lib/responsive.js';
import { replayVerdictLevel } from '../../../lib/status.js';
import { StatusChip } from '../../common/StatusChip.js';
import { ErrorState } from '../../common/states/ErrorState.js';
import { ReplayedMessageDialog } from './ReplayedMessageDialog.js';
import { destinationName, whatDiffers, type TestedChannel } from './tested-channel.js';

const HOW_MANY = [20, 50, MAX_REPLAYED_MESSAGES] as const;

const count = (messages: readonly ReplayedMessage[], verdict: ReplayedMessage['verdict']): number => messages.filter((m) => m.verdict === verdict).length;

function summaryOf(messages: readonly ReplayedMessage[]): string {
  if (messages.length === 0) return 'No message of this channel is done yet, so there is nothing to compare.';
  const [same, differs, unknown, left] = [count(messages, 'SAME'), count(messages, 'DIFFERS'), count(messages, 'NOT_COMPARABLE'), count(messages, 'NOT_RUN')];
  return [
    `${String(same)} of ${plural(messages.length, 'message')} came out the same`,
    ...(differs > 0 ? [`${String(differs)} differ${differs === 1 ? 's' : ''}`] : []),
    ...(unknown > 0 ? [`${String(unknown)} cannot be compared`] : []),
    ...(left > 0 ? [`${String(left)} not run`] : []),
  ].join(', ');
}

/** What the numbers alone would let somebody believe. */
function Notes({ channel, replay }: { readonly channel: TestedChannel; readonly replay: ChannelReplay }): ReactNode {
  const { settingsChanged, deployedRevision, savedRevision, messages } = replay;
  const otherwise = messages.filter((m) => m.asStored === false).length;
  const names = settingsChanged.map((n) => (n === 0 ? 'the source' : destinationName(channel.destinations, n)));
  return (
    <>
      {deployedRevision === savedRevision && messages.length > 0 ? (
        <Alert severity="info" sx={{ mb: 1 }}>The deployed channel is the saved one. Only a code template or a global script that changed since can make a difference.</Alert>
      ) : null}
      {names.length > 0 ? (
        <Alert severity="warning" sx={{ mb: 1 }}>The connector settings or the queue of {names.join(', ')} changed. The connectors do not run here, so what that changes is not shown.</Alert>
      ) : null}
      {otherwise > 0 ? (
        <Alert severity="info" sx={{ mb: 1 }}>
          For {plural(otherwise, 'message')} the deployed channel gives something else now than what is stored. It may have gone through an earlier version, or a map has changed since. The two versions are still compared with each other as they are now.
        </Alert>
      ) : null}
    </>
  );
}

interface MessageRowProps {
  readonly channel: TestedChannel;
  readonly message: ReplayedMessage;
  readonly onOpen: () => void;
}

function MessageRow({ channel, message, onOpen }: MessageRowProps): ReactNode {
  const { messageId, receivedAt, verdict, reasons, differences } = message;
  const detail = [whatDiffers(channel.destinations, differences), ...reasons.map(reasonText)].filter((part) => part !== '').join('. ');
  return (
    <TableRow hover>
      <TableCell sx={{ whiteSpace: 'nowrap' }}>
        <Link component="button" type="button" onClick={onOpen} sx={{ fontWeight: 600 }}>Message {messageId}</Link>
      </TableCell>
      <TableCell>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
          <StatusChip label={humanize(verdict)} level={replayVerdictLevel(verdict)} />
          <Typography variant="body2" sx={{ color: 'text.secondary', overflowWrap: 'anywhere', minWidth: 0 }}>{detail}</Typography>
        </Box>
      </TableCell>
      <TableCell sx={{ ...HIDE_ON_PHONE, whiteSpace: 'nowrap' }}>{formatTimestamp(receivedAt)}</TableCell>
    </TableRow>
  );
}

function Compared({ channel, replay }: { readonly channel: TestedChannel; readonly replay: ChannelReplay }): ReactNode {
  const one = useReplayedMessage(channel.id);
  const [opened, setOpened] = useState<number | null>(null);
  const rows = toLookAt(replay.messages);
  const open = (messageId: number): void => { setOpened(messageId); one.mutate(messageId); };
  return (
    <>
      <Notes channel={channel} replay={replay} />
      {rows.length > 0 ? (
        <TableContainer>
          <Table size="small" aria-label="Messages to look at">
            <TableHead><TableRow><TableCell>Message</TableCell><TableCell>Saved beside deployed</TableCell><TableCell sx={HIDE_ON_PHONE}>Received</TableCell></TableRow></TableHead>
            <TableBody>
              {rows.map((message) => <MessageRow key={message.messageId} channel={channel} message={message} onOpen={() => { open(message.messageId); }} />)}
            </TableBody>
          </Table>
        </TableContainer>
      ) : null}
      {opened !== null ? (
        <ReplayedMessageDialog
          channel={channel} messageId={opened} detail={one.data} error={one.error} onRetry={() => { open(opened); }}
          onClose={() => { setOpened(null); one.reset(); }}
        />
      ) : null}
    </>
  );
}

/** The last stored messages through the deployed and the saved channel (D-607). */
export function CompareMessages({ channel }: { readonly channel: TestedChannel }): ReactNode {
  const { replay, isRunning, error, start, stop } = useChannelReplay(channel.id);
  const [last, setLast] = useState<number>(HOW_MANY[0]);
  return (
    <Box component="section" aria-label="Compare stored messages" sx={{ mt: 4, pt: 3, borderTop: 1, borderColor: 'divider' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap', mb: 2 }}>
        <Box sx={{ flex: '1 1 260px' }}>
          <Typography variant="subtitle1" component="h3" sx={{ fontWeight: 600 }}>Compare stored messages</Typography>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>
            Runs the last messages through the deployed channel and through the saved one, and shows where they come out differently. Nothing is sent or stored.
          </Typography>
        </Box>
        <TextField select size="small" label="Messages" value={last} disabled={isRunning} onChange={(e) => { setLast(Number(e.target.value)); }} sx={{ minWidth: 120 }}>
          {HOW_MANY.map((n) => <MenuItem key={n} value={n}>Last {n}</MenuItem>)}
        </TextField>
        {isRunning ? <Button size="small" variant="outlined" onClick={stop}>Stop</Button> : (
          <Tooltip title={channel.replayRefusal}>
            <span><Button size="small" variant="outlined" startIcon={<CompareArrowsIcon />} disabled={channel.replayRefusal !== ''} onClick={() => { start(last); }}>Compare</Button></span>
          </Tooltip>
        )}
      </Box>
      <Box role="status" sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: isRunning || replay !== null ? 2 : 0 }}>
        {isRunning ? <CircularProgress size={16} /> : null}
        {isRunning || replay !== null ? (
          <Typography variant="body2" sx={{ fontWeight: 600 }}>{replay === null ? 'Comparing the messages. That can take a minute.' : summaryOf(replay.messages)}</Typography>
        ) : null}
      </Box>
      {error !== null ? <ErrorState title="Couldn't compare the messages" error={error} sx={{ mb: 2 }} /> : null}
      {replay !== null ? <Compared channel={channel} replay={replay} /> : null}
    </Box>
  );
}
