import { useId, useState, type ReactNode } from 'react';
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
import { ChangedMeanwhile, type SettingEdit } from '../settings/ChangedMeanwhile.js';
import { ErrorState } from '../common/states/ErrorState.js';
import { usePrunerStatus, useUpdatePrunerSchedule, useRunPrunerNow } from '../../hooks/use-pruner.js';
import { usePermissions } from '../../hooks/use-permissions.js';
import { PERMISSION } from '../../lib/permissions.js';

interface PrunedCounts {
  readonly channelsPruned: number;
  readonly totalDeleted: number;
}

function countsText({ channelsPruned, totalDeleted }: PrunedCounts): string {
  return `${String(channelsPruned)} channels pruned, ${String(totalDeleted)} messages deleted`;
}

type RunResult = NonNullable<ReturnType<typeof useRunPrunerNow>['data']>;

function failedText({ failedChannelIds }: RunResult): string {
  return failedChannelIds.length === 0 ? '' : `. Pruning failed for ${String(failedChannelIds.length)} channels; see the server log.`;
}

function isFailed(run: RunResult & { readonly failed?: boolean }): boolean {
  return run.failed === true || run.failedChannelIds.length > 0;
}

/** A value put back by hand is no edit: held as one, it would hide a newer value (D-440). */
function edited<T>(value: T, stored: T, revision: number): SettingEdit<T> | null {
  return value === stored ? null : { value, revision };
}

/** What was typed, unless the server has come to store the same: saving that would only be refused for its revision. */
function pending<T>(edit: SettingEdit<T> | null, stored: T): SettingEdit<T> | null {
  return edit === null || edit.value === stored ? null : edit;
}

export function PrunerSection(): ReactNode {
  const mayRead = usePermissions().has(PERMISSION.SETTINGS_READ);
  const { data: status, error, refetch } = usePrunerStatus(mayRead);
  const updateMutation = useUpdatePrunerSchedule();
  const runNowMutation = useRunPrunerNow();

  // Null follows the server, and is left out of the save, so that does not undo someone else's change to the field left alone.
  const [editedEnabled, setEditedEnabled] = useState<SettingEdit<boolean> | null>(null);
  const [editedCron, setEditedCron] = useState<SettingEdit | null>(null);

  const enabledId = useId();
  const cronId = useId();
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

  const newEnabled = pending(editedEnabled, status.enabled);
  const newCron = pending(editedCron, status.cronExpression);
  const enabled = newEnabled?.value ?? status.enabled;
  const cronExpression = newCron?.value ?? status.cronExpression;
  const outdated = (edit: SettingEdit<unknown> | null, revision: number): boolean => !updateMutation.isPending && edit !== null && edit.revision !== revision;
  const handleSave = (): void => {
    updateMutation.mutate({
      ...(newEnabled === null ? {} : { enabled: newEnabled.value }),
      ...(newCron === null ? {} : { cronExpression: newCron.value }),
      revisions: { ...(newEnabled === null ? {} : { enabled: newEnabled.revision }), ...(newCron === null ? {} : { cronExpression: newCron.revision }) },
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
              id={enabledId}
              checked={enabled}
              onChange={(_, checked) => { setEditedEnabled(edited(checked, status.enabled, newEnabled?.revision ?? status.revisions.enabled)); }}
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
          id={cronId}
          label="Cron Expression"
          value={cronExpression}
          onChange={(e) => { setEditedCron(edited(e.target.value, status.cronExpression, newCron?.revision ?? status.revisions.cronExpression)); }}
          disabled={updateMutation.isPending}
          size="small"
          sx={{ width: 300 }}
          helperText="e.g., 0 3 * * * (3 AM daily)"
        />
        <Button
          variant="contained"
          onClick={handleSave}
          disabled={updateMutation.isPending || (newEnabled === null && newCron === null)}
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

      {outdated(newEnabled, status.revisions.enabled) && (
        <Box sx={{ mb: 2 }}>
          <ChangedMeanwhile fieldId={enabledId} label="Auto-prune enabled" stored={status.enabled ? 'on' : 'off'} onUseStored={() => { setEditedEnabled(null); updateMutation.reset(); }} />
        </Box>
      )}

      {outdated(newCron, status.revisions.cronExpression) && (
        <Box sx={{ mb: 2 }}>
          <ChangedMeanwhile fieldId={cronId} label="Cron Expression" stored={status.cronExpression} onUseStored={() => { setEditedCron(null); updateMutation.reset(); }} />
        </Box>
      )}

      {updateMutation.isSuccess && (
        <Alert severity="success" sx={{ mb: 2 }}>
          Schedule updated successfully
        </Alert>
      )}

      {runNowMutation.isSuccess && (
        <Alert severity={isFailed(runNowMutation.data) ? 'error' : 'info'} sx={{ mb: 2 }}>
          Pruner run: {countsText(runNowMutation.data)}{failedText(runNowMutation.data)}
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
            {status.lastRunResult.failed ? 'The run failed. See the server log.' : `${countsText(status.lastRunResult)}${failedText(status.lastRunResult)}`}
          </Typography>
        </Box>
      )}

      <ConfirmDialog
        open={confirming}
        title="Run the data pruner now?"
        message="It deletes the old messages of every channel that has pruning on, deleted ones too. This cannot be undone."
        confirmLabel="Run pruner"
        severity="error"
        onConfirm={handleRunNow}
        onCancel={() => { setConfirming(false); }}
      />
    </Paper>
  );
}
