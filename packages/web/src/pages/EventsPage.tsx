import { Fragment, useState, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Paper from '@mui/material/Paper';
import Button from '@mui/material/Button';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TablePagination from '@mui/material/TablePagination';
import Collapse from '@mui/material/Collapse';
import Alert from '@mui/material/Alert';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogActions from '@mui/material/DialogActions';
import TextField from '@mui/material/TextField';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import FormControl from '@mui/material/FormControl';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Select, { type SelectChangeEvent } from '@mui/material/Select';
import DeleteSweepIcon from '@mui/icons-material/DeleteSweep';
import DownloadIcon from '@mui/icons-material/Download';
import EventIcon from '@mui/icons-material/Event';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import KeyboardArrowUpIcon from '@mui/icons-material/KeyboardArrowUp';
import { EVENT_KEYS, useEvents, usePurgeEvents } from '../hooks/use-events.js';
import { useExistingPage } from '../hooks/use-existing-page.js';
import { usePermissions } from '../hooks/use-permissions.js';
import { PERMISSION } from '../lib/permissions.js';
import { useEventExport } from '../hooks/use-event-export.js';
import { EventFilterBar, type EventFilters } from '../components/events/EventFilterBar.js';
import { EventDetailPanel } from '../components/events/EventDetailPanel.js';
import { AccessRecords } from '../components/events/AccessRecords.js';
import { isValidReason } from '../components/common/ConfirmDialog.js';
import Tabs from '@mui/material/Tabs';
import Tab from '@mui/material/Tab';
import { StatusChip } from '../components/common/StatusChip.js';
import { eventLevelLevel, eventOutcomeLevel } from '../lib/status.js';
import { formatTimestamp, humanize } from '../lib/format.js';
import { PageHeader } from '../components/common/PageHeader.js';
import { EmptyState } from '../components/common/states/EmptyState.js';
import { ErrorState } from '../components/common/states/ErrorState.js';
import { TableSkeleton } from '../components/common/states/LoadingState.js';
import type { EventSummary } from '../api/client.js';
import { FONT_FAMILY_MONO } from '../styles/tokens.js';

export function EventsPage(): ReactNode {
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const [filters, setFilters] = useState<EventFilters>({ level: '', name: '', outcome: '' });
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [purgeDialogOpen, setPurgeDialogOpen] = useState(false);
  const [purgeDays, setPurgeDays] = useState('90');
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  const [exportFormat, setExportFormat] = useState<'csv' | 'json'>('csv');
  const [exportReason, setExportReason] = useState('');

  const queryParams = {
    page: page + 1,
    pageSize,
    ...(filters.level !== '' ? { level: filters.level } : {}),
    ...(filters.name !== '' ? { name: filters.name } : {}),
    ...(filters.outcome !== '' ? { outcome: filters.outcome } : {}),
  };

  const { data, isLoading, error, isFetching, refetch } = useEvents(queryParams);
  useExistingPage({ page, pageSize, total: data?.pagination.total, queryKey: EVENT_KEYS.list(queryParams) }, setPage);
  const purgeEvents = usePurgeEvents();
  const { has } = usePermissions();
  const canPurge = has(PERMISSION.SETTINGS_WRITE);
  const canReadAudit = has(PERMISSION.AUDIT_READ);
  const [tab, setTab] = useState(0);
  const onEvents = tab === 0 || !canReadAudit;
  const { isExporting, error: exportError, exportEvents, cut, clearCut } = useEventExport();

  const handleToggleExpand = (event: EventSummary): void => {
    setExpandedId(expandedId === event.id ? null : event.id);
  };

  const handleExport = (): void => {
    void exportEvents({
      format: exportFormat,
      reason: exportReason.trim(),
      ...(filters.level !== '' ? { level: filters.level } : {}),
      ...(filters.name !== '' ? { name: filters.name } : {}),
      ...(filters.outcome !== '' ? { outcome: filters.outcome } : {}),
    });
    setExportDialogOpen(false);
    setExportReason('');
  };

  const handlePurge = (): void => {
    const days = parseInt(purgeDays, 10);
    if (isNaN(days) || days < 1) return;
    purgeEvents.mutate(days, {
      onSuccess: () => { setPurgeDialogOpen(false); },
    });
  };

  return (
    <Box>
      <PageHeader
        title="Events"
        description="Browse the audit log of system and user activity."
        isFetching={isFetching && !isLoading}
        actions={onEvents ? (
          <>
            <Tooltip title="Export events">
              <Button
                variant="outlined"
                startIcon={<DownloadIcon />}
                onClick={() => { setExportDialogOpen(true); }}
                disabled={isExporting}
              >
                {isExporting ? 'Exporting...' : 'Export'}
              </Button>
            </Tooltip>
            {canPurge ? (
              <Tooltip title="Purge old events">
                <Button
                  variant="outlined"
                  color="error"
                  startIcon={<DeleteSweepIcon />}
                  onClick={() => { setPurgeDialogOpen(true); }}
                >
                  Purge
                </Button>
              </Tooltip>
            ) : null}
          </>
        ) : undefined}
      />

      {canReadAudit ? (
        <Tabs value={tab} onChange={(_e, v: number) => { setTab(v); }} sx={{ mb: 2, borderBottom: 1, borderColor: 'divider' }}>
          <Tab label="Events" />
          <Tab label="Access records" />
        </Tabs>
      ) : null}

      {!onEvents ? <AccessRecords /> : (
      <>
      <EventFilterBar filters={filters} onFilterChange={(next) => { setFilters(next); setPage(0); }} />

      {error && (
        <ErrorState title="Couldn't load events" error={error} onRetry={() => void refetch()} sx={{ mb: 2 }} />
      )}
      {exportError && <Alert severity="error" sx={{ mb: 2 }}>{exportError}</Alert>}
      {cut !== null ? <Alert severity="warning" onClose={clearCut} sx={{ mb: 2 }}>{cut}</Alert> : null}

      <TableContainer component={Paper}>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell padding="checkbox" />
              <TableCell>Date/Time</TableCell>
              <TableCell>Level</TableCell>
              <TableCell>Event</TableCell>
              <TableCell>Outcome</TableCell>
              <TableCell>User ID</TableCell>
              <TableCell>IP Address</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {isLoading ? (
              <TableSkeleton rows={6} columns={7} />
            ) : data && data.data.length > 0 ? (
              data.data.map((event) => (
                <Fragment key={event.id}>
                  <TableRow hover sx={{ '& > *': { borderBottom: expandedId === event.id ? 'unset' : undefined } }}>
                    <TableCell padding="checkbox">
                      <IconButton
                        aria-label={expandedId === event.id ? 'Collapse event details' : 'Expand event details'}
                        size="small"
                        onClick={() => { handleToggleExpand(event); }}
                      >
                        {expandedId === event.id ? <KeyboardArrowUpIcon /> : <KeyboardArrowDownIcon />}
                      </IconButton>
                    </TableCell>
                    <TableCell>
                      <Typography variant="body2" sx={{ fontSize: '0.8rem', whiteSpace: 'nowrap' }}>
                        {formatTimestamp(event.createdAt)}
                      </Typography>
                    </TableCell>
                    <TableCell>
                      <StatusChip label={humanize(event.level)} level={eventLevelLevel(event.level)} />
                    </TableCell>
                    <TableCell>
                      <Typography variant="body2" sx={{ fontSize: '0.8rem' }}>
                        {humanize(event.name)}
                      </Typography>
                    </TableCell>
                    <TableCell>
                      <StatusChip label={humanize(event.outcome)} level={eventOutcomeLevel(event.outcome)} />
                    </TableCell>
                    <TableCell>
                      <Typography variant="body2" sx={{ fontFamily: FONT_FAMILY_MONO, fontSize: '0.7rem' }}>
                        {event.userId ? `${event.userId.slice(0, 8)}...` : '-'}
                      </Typography>
                    </TableCell>
                    <TableCell>
                      <Typography variant="body2" sx={{ fontSize: '0.8rem' }}>
                        {event.ipAddress ?? '-'}
                      </Typography>
                    </TableCell>
                  </TableRow>
                  <TableRow>
                    <TableCell colSpan={7} sx={{ py: 0, borderBottom: expandedId === event.id ? undefined : 'none' }}>
                      <Collapse in={expandedId === event.id} timeout="auto" unmountOnExit>
                        <EventDetailPanel eventId={event.id} />
                      </Collapse>
                    </TableCell>
                  </TableRow>
                </Fragment>
                ))
            ) : error ? null : (
              <TableRow>
                <TableCell colSpan={7}>
                  <EmptyState
                    dense
                    icon={<EventIcon />}
                    title="No events recorded"
                    description="Audit events will appear here as users and channels act on the system."
                  />
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
        {data && data.pagination.total > 10 ? (
          <TablePagination
            component="div"
            count={data.pagination.total}
            page={page}
            onPageChange={(_e, newPage) => { setPage(newPage); }}
            rowsPerPage={pageSize}
            onRowsPerPageChange={(e) => {
              setPageSize(parseInt(e.target.value, 10));
              setPage(0);
            }}
            rowsPerPageOptions={[10, 25, 50, 100]}
          />
        ) : null}
      </TableContainer>
      </>
      )}

      <Dialog open={exportDialogOpen} onClose={() => { setExportDialogOpen(false); }}>
        <DialogTitle>Export Events</DialogTitle>
        <DialogContent>
          <DialogContentText sx={{ mb: 2 }}>
            Export events to a file. Current filters will be applied to the export. The export is recorded in the audit log with your reason, and the file names that record.
          </DialogContentText>
          <TextField
            fullWidth required size="small" sx={{ mb: 2 }}
            label="Reason for this export" value={exportReason}
            onChange={(e) => { setExportReason(e.target.value.replace(/[\r\n]+/g, ' ')); }}
            slotProps={{ htmlInput: { maxLength: 500 } }}
          />
          <FormControl fullWidth size="small">
            <InputLabel id="event-export-format-label">Format</InputLabel>
            <Select labelId="event-export-format-label"
              value={exportFormat}
              label="Format"
              onChange={(e: SelectChangeEvent) => { setExportFormat(e.target.value as 'csv' | 'json'); }}
            >
              <MenuItem value="csv">CSV</MenuItem>
              <MenuItem value="json">JSON</MenuItem>
            </Select>
          </FormControl>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => { setExportDialogOpen(false); }}>Cancel</Button>
          <Button onClick={handleExport} disabled={isExporting || !isValidReason(exportReason)}>
            {isExporting ? 'Exporting...' : 'Export'}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={purgeDialogOpen} onClose={() => { if (!purgeEvents.isPending) setPurgeDialogOpen(false); }}>
        <DialogTitle>Purge Old Events</DialogTitle>
        <DialogContent inert={purgeEvents.isPending}>
          <DialogContentText sx={{ mb: 2 }}>
            Delete all events older than the specified number of days. This action cannot be undone.
          </DialogContentText>
          <TextField
            autoFocus
            label="Days"
            type="number"
            fullWidth
            value={purgeDays}
            onChange={(e) => { setPurgeDays(e.target.value); }}
            slotProps={{ htmlInput: { min: 1 } }}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => { setPurgeDialogOpen(false); }} disabled={purgeEvents.isPending}>Cancel</Button>
          <Button
            color="error"
            onClick={handlePurge}
            disabled={purgeEvents.isPending}
          >
            {purgeEvents.isPending ? 'Purging...' : 'Purge'}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
