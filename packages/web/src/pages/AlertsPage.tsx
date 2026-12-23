import { useState, type ReactNode } from 'react';
import { useNavigate, Link as RouterLink } from 'react-router';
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
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import Link from '@mui/material/Link';
import Switch from '@mui/material/Switch';
import AddIcon from '@mui/icons-material/Add';
import EditIcon from '@mui/icons-material/Edit';
import DeleteIcon from '@mui/icons-material/Delete';
import NotificationsIcon from '@mui/icons-material/Notifications';
import { ALERT_KEYS, useAlerts, useDeleteAlert, useToggleAlertEnabled } from '../hooks/use-alerts.js';
import { useExistingPage } from '../hooks/use-existing-page.js';
import { usePermissions } from '../hooks/use-permissions.js';
import { PERMISSION } from '../lib/permissions.js';
import { PageHeader } from '../components/common/PageHeader.js';
import { ConfirmDialog } from '../components/common/ConfirmDialog.js';
import { StatusChip } from '../components/common/StatusChip.js';
import { formatTimestamp, humanize } from '../lib/format.js';
import { HIDE_ON_PHONE } from '../lib/responsive.js';
import { EmptyState } from '../components/common/states/EmptyState.js';
import { ErrorState } from '../components/common/states/ErrorState.js';
import { TableSkeleton } from '../components/common/states/LoadingState.js';
import type { AlertSummary } from '../api/client.js';

const PAGE_SIZES = [10, 25, 50] as const;

function NotDelivered({ failures }: Pick<AlertSummary, 'failures'>): ReactNode {
  const last = failures.at(-1);
  if (last === undefined) return null;
  return (
    <Box sx={{ mt: 0.5 }}>
      <StatusChip level="critical" label="Not delivered" />
      <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', overflowWrap: 'anywhere' }}>
        {formatTimestamp(last.at)}: {last.error}
      </Typography>
    </Box>
  );
}

export function AlertsPage(): ReactNode {
  const navigate = useNavigate();
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const { data, isLoading, error, isFetching, refetch } = useAlerts(page + 1, pageSize);
  useExistingPage({ page, pageSize, total: data?.pagination.total, queryKey: ALERT_KEYS.list(page + 1, pageSize) }, setPage);
  const deleteAlert = useDeleteAlert();
  const toggleEnabled = useToggleAlertEnabled();
  const { has } = usePermissions();
  const canWrite = has(PERMISSION.ALERTS_WRITE);
  const canDelete = has(PERMISSION.ALERTS_DELETE);

  const [deleteTarget, setDeleteTarget] = useState<AlertSummary | null>(null);

  const handleDelete = (): void => {
    if (!deleteTarget) return;
    deleteAlert.mutate(deleteTarget.id, {
      onSuccess: () => { setDeleteTarget(null); },
    });
  };

  const handleToggleEnabled = (alert: AlertSummary): void => {
    toggleEnabled.mutate({ id: alert.id, enabled: !alert.enabled });
  };

  return (
    <Box>
      <PageHeader
        title="Alerts"
        description="Configure notifications for channel errors and events."
        isFetching={isFetching && !isLoading}
        actions={canWrite ? (
          <Button
            variant="contained"
            startIcon={<AddIcon />}
            onClick={() => { navigate('/alerts/new'); }}
          >
            Create Alert
          </Button>
        ) : null}
      />

      {error && (
        <ErrorState title="Couldn't load alerts" error={error} onRetry={() => void refetch()} sx={{ mb: 2 }} />
      )}

      <TableContainer component={Paper}>
        <Table>
          <TableHead>
            <TableRow>
              <TableCell>Name</TableCell>
              <TableCell sx={HIDE_ON_PHONE}>Trigger</TableCell>
              <TableCell align="center" sx={HIDE_ON_PHONE}>Channels</TableCell>
              <TableCell align="center" sx={HIDE_ON_PHONE}>Notifies</TableCell>
              <TableCell align="center">Enabled</TableCell>
              <TableCell align="right" aria-label="Row actions" />
            </TableRow>
          </TableHead>
          <TableBody>
            {isLoading ? (
              <TableSkeleton rows={6} columns={6} />
            ) : data && data.data.length > 0 ? (
              data.data.map((alert) => (
                  <TableRow key={alert.id} hover>
                    <TableCell>
                      {canWrite ? (
                        <Link
                          component={RouterLink}
                          to={`/alerts/${alert.id}`}
                          underline="hover"
                          variant="body2"
                          sx={{
                            color: 'text.primary',
                            fontWeight: 500,
                            display: 'block'
                          }}>
                          {alert.name}
                        </Link>
                      ) : (
                        <Typography variant="body2" sx={{ fontWeight: 500 }}>{alert.name}</Typography>
                      )}
                      {alert.description ? (
                        <Typography variant="caption" sx={{
                          color: 'text.secondary'
                        }}>{alert.description}</Typography>
                      ) : null}
                      <NotDelivered failures={alert.failures} />
                    </TableCell>
                    <TableCell sx={HIDE_ON_PHONE}>
                      {humanize(alert.triggerType)}
                    </TableCell>
                    <TableCell align="center" sx={HIDE_ON_PHONE}>{alert.channelCount}</TableCell>
                    <TableCell align="center" sx={HIDE_ON_PHONE}>{alert.actionCount}</TableCell>
                    <TableCell align="center">
                      <Tooltip title={canWrite ? '' : 'Requires alerts:write permission'}>
                        <span>
                          <Switch
                            size="small"
                            checked={alert.enabled}
                            onChange={() => { handleToggleEnabled(alert); }}
                            disabled={!canWrite || toggleEnabled.isPending}
                            slotProps={{
                              input: { 'aria-label': `${alert.enabled ? 'Disable' : 'Enable'} ${alert.name}` }
                            }}
                          />
                        </span>
                      </Tooltip>
                    </TableCell>
                    <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                      {canWrite ? (
                        <Tooltip title="Edit">
                          <IconButton aria-label="Edit alert" size="small" onClick={() => { navigate(`/alerts/${alert.id}`); }}>
                            <EditIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                      ) : null}
                      {canDelete ? (
                        <Tooltip title="Delete">
                          <IconButton aria-label="Delete alert" size="small" onClick={() => { setDeleteTarget(alert); }}>
                            <DeleteIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))
            ) : error ? null : (
              <TableRow>
                <TableCell colSpan={6}>
                  <EmptyState
                    dense
                    icon={<NotificationsIcon />}
                    title="No alerts configured"
                    description="Create an alert to get notified when channel errors or events occur."
                  />
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
        {data && data.pagination.total > PAGE_SIZES[0] ? (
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
            rowsPerPageOptions={[...PAGE_SIZES]}
          />
        ) : null}
      </TableContainer>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete alert"
        message={`Delete the alert "${deleteTarget?.name ?? ''}"? This can't be undone.`}
        confirmLabel="Delete"
        severity="error"
        isPending={deleteAlert.isPending}
        onConfirm={handleDelete}
        onCancel={() => { setDeleteTarget(null); }}
      />
    </Box>
  );
}
