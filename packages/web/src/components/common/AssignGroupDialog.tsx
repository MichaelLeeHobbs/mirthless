// A channel has one group in the UI (D-126); one the API put in several shows them all, and saving keeps only the chosen one. One server call, so a failure leaves the groups as they were (#223).

import { useState, useMemo, useCallback, useEffect, type ReactNode } from 'react';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import CircularProgress from '@mui/material/CircularProgress';
import Box from '@mui/material/Box';
import { ErrorState } from './states/ErrorState.js';
import { useSetChannelGroups } from '../../hooks/use-channel-groups.js';
import { channelGroupIds, useKnownGroups } from '../../hooks/use-known-groups.js';
import { useNotification } from '../../stores/notification.store.js';
import { groupNamer } from '../../lib/channel-access.js';
import { errorMessage } from '../../lib/error-message.js';
import { isSameGroupSet, multiGroupNote } from '../../lib/group-membership.js';

interface AssignGroupDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly channelId: string;
  /** The group chosen when it opens, null for none; the channel's own when left out. */
  readonly movingTo?: string | null | undefined;
}

const NONE_VALUE = '__none__';

export function AssignGroupDialog({ open, onClose, channelId, movingTo }: AssignGroupDialogProps): ReactNode {
  const { known, error, retry } = useKnownGroups();
  const setGroups = useSetChannelGroups();
  const { notify } = useNotification();
  const [selectedGroupId, setSelectedGroupId] = useState<string>(NONE_VALUE);
  const [saving, setSaving] = useState(false);

  const groups = known?.groups ?? [];

  const currentGroupIds = useMemo(() => channelGroupIds(known, channelId), [known, channelId]);

  const initialGroupId = (movingTo === undefined ? currentGroupIds[0] : movingTo) ?? NONE_VALUE;

  useEffect(() => {
    setSelectedGroupId(initialGroupId);
  }, [initialGroupId]);

  const nextGroupIds = useMemo((): readonly string[] => (selectedGroupId === NONE_VALUE ? [] : [selectedGroupId]), [selectedGroupId]);
  const unchanged = isSameGroupSet(nextGroupIds, currentGroupIds);

  const handleSave = useCallback(async (): Promise<void> => {
    setSaving(true);
    try {
      await setGroups.mutateAsync({ channelId, groupIds: nextGroupIds });
      notify('Channel group updated', 'success');
      onClose();
    } catch (err) {
      notify(`Failed to update group: ${errorMessage(err, 'Unknown error')}`, 'error');
    } finally {
      setSaving(false);
    }
  }, [nextGroupIds, channelId, setGroups, notify, onClose]);

  const currentNames = currentGroupIds.map(groupNamer(groups));
  const helperText = multiGroupNote(currentNames);

  return (
    <Dialog open={open} onClose={() => { if (!saving) onClose(); }} maxWidth="xs" fullWidth>
      <DialogTitle>Change Group</DialogTitle>
      <DialogContent inert={saving}>
        {error ? (
          <ErrorState title="Couldn't load this channel's group, so it can't be changed" error={error} onRetry={retry} />
        ) : !known ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}>
            <CircularProgress size={24} />
          </Box>
        ) : (
          <TextField
            select
            fullWidth
            label="Group"
            value={selectedGroupId}
            onChange={(e) => { setSelectedGroupId(e.target.value); }}
            helperText={helperText}
            sx={{ mt: 1 }}
          >
            <MenuItem value={NONE_VALUE}>None</MenuItem>
            {groups.map((g) => (
              <MenuItem key={g.id} value={g.id}>{g.name}</MenuItem>
            ))}
          </TextField>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={saving}>Cancel</Button>
        <Button
          variant="contained"
          onClick={handleSave}
          disabled={saving || !known || unchanged}
        >
          Save
        </Button>
      </DialogActions>
    </Dialog>
  );
}
