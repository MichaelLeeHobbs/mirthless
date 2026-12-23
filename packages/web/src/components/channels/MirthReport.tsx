// What a person has to know of each channel of a Mirth file, before and after its import (#848).

import { useId, useState, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Collapse from '@mui/material/Collapse';
import IconButton from '@mui/material/IconButton';
import Link from '@mui/material/Link';
import Typography from '@mui/material/Typography';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import { Link as RouterLink } from 'react-router';
import type { ChannelImportOutcome, MirthChannelReport, MirthDraftReport, MirthImportReport } from '@galvanigraph/core-models';
import { MessageList } from '../common/MessageList.js';
import { StatusChip } from '../common/StatusChip.js';
import { capitalize, plural } from '../../lib/format.js';
import type { StatusLevel } from '../../lib/status.js';

const OUTCOME: Readonly<Record<ChannelImportOutcome, { readonly label: string; readonly level: StatusLevel }>> = {
  created: { label: 'Created', level: 'healthy' },
  updated: { label: 'Updated', level: 'healthy' },
  skipped: { label: 'Left as it was', level: 'neutral' },
  failed: { label: 'Not imported', level: 'critical' },
};

/** Whether the channel is, or would be, what the file says. */
const comesIn = ({ outcome }: MirthChannelReport): boolean => outcome !== 'skipped' && outcome !== 'failed';

export function MirthReport({ report: { reports, general } }: { readonly report: MirthImportReport }): ReactNode {
  return (
    <Box sx={{ mb: 2 }}>
      <Typography variant="body2" sx={{ mb: 1 }}>{summary(reports)}</Typography>
      {general.length > 0 ? <ReportSection title="For the whole file" messages={general} /> : null}
      <Box component="ul" aria-label="Channels in the file" sx={{ listStyle: 'none', m: 0, p: 0, borderTop: 1, borderColor: 'divider' }}>
        {reports.map((report, i) => <ChannelRow key={i} report={report} startOpen={reports.length === 1} />)}
      </Box>
    </Box>
  );
}

function summary(reports: readonly MirthChannelReport[]): string {
  const coming = reports.filter(comesIn);
  const held = coming.filter((r) => r.holds.length > 0).length;
  const withDrafts = coming.filter((r) => r.drafts.length > 0).length;
  return [
    `${plural(reports.length, 'channel')} in the file`,
    ...(held > 0 ? [`${String(held)} disabled until you decide`] : []),
    ...(withDrafts > 0 ? [`${String(withDrafts)} with scripts to check`] : []),
  ].join(', ');
}

function ChannelRow({ report, startOpen }: { readonly report: MirthChannelReport; readonly startOpen: boolean }): ReactNode {
  const [open, setOpen] = useState(startOpen);
  const detailsId = useId();
  const { name, holds, warnings, drafts } = report;
  const hasDetails = comesIn(report) && holds.length + warnings.length + drafts.length > 0;
  return (
    <Box component="li" sx={{ borderBottom: 1, borderColor: 'divider', py: 0.75 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minHeight: 34 }}>
        <Box sx={{ flexGrow: 1, minWidth: 0, display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 1, rowGap: 0.5 }}>
          <ChannelName report={report} />
          <ChannelChips report={report} />
        </Box>
        {hasDetails ? (
          <IconButton size="small" aria-label={`Details of ${name}`} aria-expanded={open} aria-controls={detailsId} onClick={() => { setOpen(!open); }}>
            {open ? <ExpandLessIcon fontSize="small" /> : <ExpandMoreIcon fontSize="small" />}
          </IconButton>
        ) : null}
      </Box>
      {hasDetails ? (
        <Collapse in={open} id={detailsId} unmountOnExit sx={{ mt: 0.5 }}>
          <ReportSection title="Why it is disabled until you decide" messages={holds} />
          <ReportSection title="Scripts to check and accept in the channel" messages={drafts.map(draftText)} />
          <ReportSection title="What differs from Mirth" messages={warnings} />
        </Collapse>
      ) : null}
    </Box>
  );
}

function draftText({ name, left }: MirthDraftReport): string {
  return left === 0 ? `${name}: converted, to be checked` : `${name}: ${plural(left, 'piece')} left to write`;
}

// A tab of its own: the report is gone once this page is left.
function ChannelName({ report: { id, name, outcome } }: { readonly report: MirthChannelReport }): ReactNode {
  if (outcome === null || outcome === 'failed') return <Typography variant="body2" sx={{ fontWeight: 600, wordBreak: 'break-word' }}>{name}</Typography>;
  return (
    <Link
      component={RouterLink} to={`/channels/${id}`} target="_blank" rel="noopener" variant="body2"
      sx={{ fontWeight: 600, wordBreak: 'break-word', display: 'inline-flex', alignItems: 'center', gap: 0.5 }}
    >
      {name}<OpenInNewIcon titleAccess="opens in a new tab" sx={{ fontSize: '0.95rem' }} />
    </Link>
  );
}

function ChannelChips({ report }: { readonly report: MirthChannelReport }): ReactNode {
  const { outcome, holds, disabledInMirth, drafts, warnings } = report;
  return (
    <>
      {outcome === null ? null : <StatusChip {...OUTCOME[outcome]} />}
      {comesIn(report) ? (
        <>
          {holds.length > 0 ? <StatusChip label="Disabled until you decide" level="warning" /> : null}
          {disabledInMirth ? <StatusChip label="Disabled in Mirth" level="neutral" /> : null}
          {drafts.length > 0 ? <StatusChip label={`${plural(drafts.length, 'script')} to check`} level="info" /> : null}
          {warnings.length > 0 ? <Typography variant="caption" sx={{ color: 'text.secondary' }}>{plural(warnings.length, 'difference')} from Mirth</Typography> : null}
        </>
      ) : null}
    </>
  );
}

function ReportSection({ title, messages }: { readonly title: string; readonly messages: readonly string[] }): ReactNode {
  if (messages.length === 0) return null;
  return (
    <Box sx={{ mb: 1.5 }}>
      <Typography variant="subtitle2" component="h3" sx={{ mb: 0.5 }}>{title}</Typography>
      <MessageList messages={messages.map(capitalize)} />
    </Box>
  );
}
