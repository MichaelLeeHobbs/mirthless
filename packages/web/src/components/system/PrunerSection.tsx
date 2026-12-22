import { useState, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import Typography from '@mui/material/Typography';
import TextField from '@mui/material/TextField';
import Switch from '@mui/material/Switch';
import FormControlLabel from '@mui/material/FormControlLabel';
import Alert from '@mui/material/Alert';
import CircularProgress from '@mui/material/CircularProgress';
import Chip from '@mui/material/Chip';
import { ConfirmDialog } from '../common/ConfirmDialog.js';
import { ErrorState } from '../common/states/ErrorState.js';
import { usePrunerStatus, useUpdatePrunerSchedule, useRunPrunerNow } from '../../hooks/use-pruner.js';
import { usePermissions } from '../../hooks/use-permissions.js';
import { PERMISSION } from '../../lib/permissions.js';

interface PrunedCounts {
  readonly channelsPruned: number;
  readonly totalDeleted: number;
  readonly expiredRecordsDeleted: number;
}

function countsText({ channelsPruned, totalDeleted, expiredRecordsDeleted }: PrunedCounts): string {
  return `${String(channelsPruned)} channels pruned, ${String(totalDeleted)} messages and ${String(expiredRecordsDeleted)} expired collection records deleted`;
}

type RunResult = NonNullable<ReturnType<typeof useRunPrunerNow>['data']>;

function leftText({ failedChannelIds, expiredRecordsFailed, expiredRecordsComplete }: RunResult): string {
  const sentences: string[] = [];
  if (failedChannelIds.length > 0) sentences.push(`Pruning failed for ${String(failedChannelIds.length)} channels; see the server log.`);
  if (expiredRecordsFailed) sentences.push('Not every expired collection record could be deleted; see the server log.');
  else if (!expiredRecordsComplete) sentences.push('There were more expired collection records than it had time for. The next run goes on with the rest.');
  return sentences.length === 0 ? '' : `. ${sentences.join(' ')}`;
}

function isFailed(run: RunResult & { readonly failed?: boolean }): boolean {
  return run.failed === true || run.failedChannelIds.length > 0 || run.expiredRecordsFailed;
}

export function PrunerSection(): ReactNode {
  const mayRead = usePermissions().has(PERMISSION.SETTINGS_READ);
  const { data: status, error, refetch } = usePrunerStatus(mayRead);
  const updateMutation = useUpdatePrunerSchedule();
  const runNowMutation = useRunPrunerNow();

  // Null follows the server, also in the save, so that does not undo someone else's change to the field left alone.
  const [editedEnabled, setEditedEnabled] = useState<boolean | null>(null);
  const [editedCron, setEditedCron] = useState<string | null>(null);

  const [confirming, setConfirming] = useState(false);
  const handleRunNow = (): void => {
    setConfirming(false);
    runNowMutation.mutate(undefined);
  };

  const readError = error ? (
    <ErrorState title="Couldn't load the pruner's schedule" error={error} onRetry={() => void refetch()} sx={{ mb: 2 }} />
  ) : null;

  // Never the form without the schedule: it would show a pruner that is off, and save that (#631).
  if (!mayRead || status === undefined) {
    return (
      <Paper sx={{ p: 3 }}>
        <Typography variant="h6" sx={{ mb: 2 }}>Data Pruner</Typography>
        {mayRead ? readError ?? <CircularProgress size={24} /> : (
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>Seeing the schedule requires settings:read permission</Typography>
        )}
      </Paper>
    );
  }

  const enabled = editedEnabled ?? status.enabled;
  const cronExpression = editedCron ?? status.cronExpression;
  const handleSave = (): void => {
    updateMutation.mutate({
      ...(editedEnabled === null ? {} : { enabled: editedEnabled }),
      ...(editedCron === null ? {} : { cronExpression: editedCron }),
    }, {
      onSuccess: () => { setEditedEnabled(null); setEditedCron(null); },
    });
  };

  return (
    <Paper sx={{ p: 3 }}>
      <Typography variant="h6" sx={{ mb: 2 }}>Data Pruner</Typography>

      {readError}

      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, mb: 2 }}>
        <FormControlLabel
          control={(
            <Switch
              checked={enabled}
              onChange={(_, checked) => { setEditedEnabled(checked === status.enabled ? null : checked); }}
              disabled={updateMutation.isPending}
            />
          )}
          label="Auto-prune enabled"
        />
        <Chip
          label={enabled ? 'Enabled' : 'Disabled'}
          color={enabled ? 'success' : 'default'}
          size="small"
        />
      </Box>

      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, mb: 2 }}>
        <TextField
          label="Cron Expression"
          value={cronExpression}
          onChange={(e) => { setEditedCron(e.target.value === status.cronExpression ? null : e.target.value); }}
          disabled={updateMutation.isPending}
          size="small"
          sx={{ width: 300 }}
          helperText="e.g., 0 3 * * * (3 AM daily)"
        />
        <Button
          variant="contained"
          onClick={handleSave}
          disabled={updateMutation.isPending}
        >
          Save Schedule
        </Button>
        <Button
          variant="outlined"
          onClick={() => { setConfirming(true); }}
          disabled={runNowMutation.isPending}
        >
          {runNowMutation.isPending ? <CircularProgress size={16} sx={{ mr: 1 }} /> : null}
          Run Now
        </Button>
      </Box>

      {updateMutation.isError && (
        <Alert severity="error" sx={{ mb: 2 }}>
          Failed to update schedule: {updateMutation.error.message}
        </Alert>
      )}

      {updateMutation.isSuccess && (
        <Alert severity="success" sx={{ mb: 2 }}>
          Schedule updated successfully
        </Alert>
      )}

      {runNowMutation.isSuccess && (
        <Alert severity={isFailed(runNowMutation.data) ? 'error' : 'info'} sx={{ mb: 2 }}>
          Pruner run: {countsText(runNowMutation.data)}{leftText(runNowMutation.data)}
        </Alert>
      )}

      {runNowMutation.isError && (
        <Alert severity="error" sx={{ mb: 2 }}>
          Pruning failed: {runNowMutation.error.message}
        </Alert>
      )}

      {status.lastRunResult && (
        <Box sx={{ mt: 2 }}>
          <Typography variant="body2" sx={{
            color: 'text.secondary'
          }}>
            Last run: {new Date(status.lastRunResult.completedAt).toLocaleString()}
          </Typography>
          <Typography variant="body2" sx={{ color: isFailed(status.lastRunResult) ? 'error.main' : 'text.secondary' }}>
            {status.lastRunResult.failed ? 'The run failed. See the server log.' : `${countsText(status.lastRunResult)}${leftText(status.lastRunResult)}`}
          </Typography>
        </Box>
      )}

      <ConfirmDialog
        open={confirming}
        title="Run the data pruner now?"
        message="It deletes the old messages of every channel that has pruning on, deleted ones too, and the records of every collection that have expired. This cannot be undone."
        confirmLabel="Run pruner"
        severity="error"
        onConfirm={handleRunNow}
        onCancel={() => { setConfirming(false); }}
      />
    </Paper>
  );
}
