import type { ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import type { ChannelTestResult, MissingFromCase, TestedDestination } from '@galvanigraph/core-models';
import { MessageStatusChip } from '../../common/StatusChip.js';
import { ResultLines, ResultSection } from '../../editors/ResultSection.js';
import { humanize } from '../../../lib/format.js';
import { CaseText } from './CaseText.js';
import { destinationName, placeName, type TestedChannelDestination } from './tested-channel.js';

const ALERT_SX = { mt: 1, '& .MuiAlert-message': { minWidth: 0, overflowWrap: 'anywhere' } } as const;

/** More of them say nothing new. */
const SHOWN_MISSING = 20;

export function MissingNote({ missing, destinations, onAdd }: { readonly missing: MissingFromCase; readonly destinations: readonly TestedChannelDestination[]; readonly onAdd: () => void }): ReactNode {
  const all = [
    ...missing.answers.map((n) => `What ${destinationName(destinations, n)} answers`),
    ...missing.calls.map(({ at, kind, target }) => `${kind} ${target}, asked by ${placeName(destinations, at)}`),
    ...missing.configuration.map((name) => `Configuration entry ${name}`),
  ];
  if (all.length === 0) return null;
  const more = all.length - SHOWN_MISSING;
  return (
    <Alert severity="warning" sx={ALERT_SX} action={<Button color="inherit" size="small" onClick={onAdd}>Add to the case</Button>}>
      The case does not say all that the channel asks for, so the result proves nothing yet:
      <ResultLines lines={[...all.slice(0, SHOWN_MISSING), ...(more > 0 ? [`and ${String(more)} more`] : [])]} />
    </Alert>
  );
}

const asLine = ([name, value]: readonly [string, unknown]): string => `${name} = ${JSON.stringify(value)}`;

function Destination({ tested }: { readonly tested: TestedDestination }): ReactNode {
  const { name, status, content, variables, response, error } = tested;
  const lines = Object.entries(variables ?? {}).map(asLine);
  return (
    <Box role="group" aria-label={`What came out of ${name}`} sx={{ mt: 1.5, pt: 1.5, borderTop: 1, borderColor: 'divider' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', mb: 1 }}>
        <Typography variant="body2" sx={{ fontWeight: 600 }}>{name}</Typography>
        <MessageStatusChip status={status} />
      </Box>
      {error !== null ? <Alert severity="error" sx={{ ...ALERT_SX, mb: 1 }}>{error}</Alert> : null}
      {content !== null ? <CaseText label={`Sent to ${name}`} value={content} /> : null}
      {lines.length > 0 ? <ResultSection title="Variables its settings use"><ResultLines lines={lines} /></ResultSection> : null}
      {variables === null ? <Typography variant="body2" sx={{ mt: 1 }}>Its settings cannot be read, so the variables they use are not known.</Typography> : null}
      {response !== null ? <Box sx={{ mt: 1.5 }}><CaseText label={`Answer of ${name}, after the response transformer`} value={response} height="90px" /></Box> : null}
    </Box>
  );
}

/** All of a result, whether or not the case checks it. */
export function CameOutOfTest({ result, destinations }: { readonly result: ChannelTestResult; readonly destinations: readonly TestedChannelDestination[] }): ReactNode {
  const { reply, metadata, calls, logs, timeZone, durationMs } = result;
  return (
    <>
      <Typography variant="body2">
        {reply === null ? 'The sender is told nothing.' : `The sender is told: ${humanize(reply.status)}${reply.queued ? ', before the destinations are done' : ''}.`}
      </Typography>
      {typeof reply?.response === 'string' ? <Box sx={{ mt: 1 }}><CaseText label="Answer the sender gets" value={reply.response} height="90px" /></Box> : null}
      {result.destinations.map((tested) => <Destination key={tested.metaDataId} tested={tested} />)}
      {Object.keys(metadata).length > 0 ? <ResultSection title="Metadata columns"><ResultLines lines={Object.entries(metadata).map(asLine)} /></ResultSection> : null}
      {calls.length > 0 ? <ResultSection title="Asked of other systems"><ResultLines lines={calls.map(({ at, kind, target }) => `${kind} ${target}, asked by ${placeName(destinations, at)}`)} /></ResultSection> : null}
      {logs.length > 0 ? <ResultSection title="Logger"><ResultLines lines={logs.map(({ level, script, text }) => `${level.padEnd(5)} ${script}: ${text}`)} /></ResultSection> : null}
      <Typography variant="caption" sx={{ display: 'block', mt: 1.5, color: 'text.secondary' }}>{durationMs} ms. Local time is that of {timeZone}, the server's zone.</Typography>
    </>
  );
}
