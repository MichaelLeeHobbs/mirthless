import { useState, type ReactNode } from 'react';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Link from '@mui/material/Link';
import MenuItem from '@mui/material/MenuItem';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TablePagination from '@mui/material/TablePagination';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { REPROCESS_ITEMS_PAGE, type ReprocessItemState, type ReprocessItemView, type ReprocessJobView } from '@galvanigraph/core-models';
import type { ChannelDetail } from '../../hooks/use-channels.js';
import { useExistingPage } from '../../hooks/use-existing-page.js';
import { REPROCESS_KEYS, useReprocessItems } from '../../hooks/use-reprocess-jobs.js';
import { ITEM_STATE } from '../../lib/reprocess-job.js';
import { ErrorState } from '../common/states/ErrorState.js';
import { StatusChip } from '../common/StatusChip.js';

interface Props {
  readonly channelId: string;
  readonly job: ReprocessJobView;
  readonly destinations: ChannelDetail['destinations'];
  readonly onOpenMessage: (messageId: number) => void;
  readonly onClose: () => void;
}

function Row({ item, destinations, onOpenMessage }: { readonly item: ReprocessItemView } & Pick<Props, 'destinations' | 'onOpenMessage'>): ReactNode {
  const link = (id: number): ReactNode => <Link component="button" type="button" variant="body2" onClick={() => { onOpenMessage(id); }}>#{String(id)}</Link>;
  const { label, level } = ITEM_STATE[item.state];
  return (
    <TableRow>
      <TableCell>{link(item.messageId)}</TableCell>
      {item.metaDataId !== null && <TableCell>{destinations.find((d) => d.metaDataId === item.metaDataId)?.name ?? `Destination ${String(item.metaDataId)}`}</TableCell>}
      <TableCell><StatusChip label={label} level={level} /></TableCell>
      <TableCell sx={{ minWidth: 200, overflowWrap: 'anywhere' }}>{item.newMessageId !== null ? link(item.newMessageId) : item.reason ?? ''}</TableCell>
    </TableRow>
  );
}

export function ReprocessItemsDialog({ channelId, job, destinations, onOpenMessage, onClose }: Props): ReactNode {
  const [page, setPage] = useState(0);
  const [state, setState] = useState<ReprocessItemState | ''>('');
  const { data, error, refetch } = useReprocessItems(channelId, job, page, state);
  useExistingPage({ page, pageSize: REPROCESS_ITEMS_PAGE, total: data?.total, queryKey: REPROCESS_KEYS.items(channelId, job.id, page, state) }, setPage);
  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>Messages of the reprocess job</DialogTitle>
      <DialogContent dividers>
        <TextField select size="small" label="Show" value={state} sx={{ width: 200, mb: 1 }} slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
          onChange={(e) => { setState(e.target.value as ReprocessItemState | ''); setPage(0); }}>
          <MenuItem value="">All</MenuItem>
          {Object.entries(ITEM_STATE).map(([value, { label }]) => <MenuItem key={value} value={value}>{label}</MenuItem>)}
        </TextField>
        {error && <ErrorState title="Couldn't load the job's messages" error={error} onRetry={() => void refetch()} />}
        {data && data.items.length === 0 && <Typography color="text.secondary">No messages</Typography>}
        {data && data.items.length > 0 && (
          <>
            <TableContainer>
              <Table size="small">
                <TableHead><TableRow>
                  <TableCell>Message</TableCell>
                  {job.destinations !== null && <TableCell>Destination</TableCell>}
                  <TableCell>State</TableCell>
                  <TableCell>{job.destinations === null ? 'New message, or why there is none' : 'Why it was not sent again'}</TableCell>
                </TableRow></TableHead>
                <TableBody>{data.items.map((item) => <Row key={`${String(item.messageId)}-${String(item.metaDataId)}`} item={item} destinations={destinations} onOpenMessage={onOpenMessage} />)}</TableBody>
              </Table>
            </TableContainer>
            <TablePagination component="div" count={data.total} page={page} rowsPerPage={REPROCESS_ITEMS_PAGE} rowsPerPageOptions={[REPROCESS_ITEMS_PAGE]} onPageChange={(_e, next) => { setPage(next); }} />
          </>
        )}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>
    </Dialog>
  );
}
