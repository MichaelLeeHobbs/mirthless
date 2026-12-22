import { useState, type ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import { DEFAULT_GROUP_NAME } from '@galvanigraph/core-models';
import { useUpdateChannelGroup, type ChannelGroupSummary } from '../../hooks/use-channel-groups.js';
import { useNotification } from '../../stores/notification.store.js';
import { GroupFields } from './GroupFields.js';

interface EditGroupDialogProps {
  /**
   * As it was when the dialog opened, and not kept up to date: a save sends its
   * revision, so the server refuses to overwrite what someone changed since.
   */
  readonly group: ChannelGroupSummary;
  readonly onClose: () => void;
}

export function EditGroupDialog({ group, onClose }: EditGroupDialogProps): ReactNode {
  const [name, setName] = useState(group.name);
  const [description, setDescription] = useState(group.description ?? '');
  const [error, setError] = useState<string | null>(null);
  const updateGroup = useUpdateChannelGroup();
  const { notify } = useNotification();

  // Closed during a save, the dialog could not show that the server refused it.
  const handleClose = (): void => {
    if (!updateGroup.isPending) onClose();
  };

  const handleSave = (): void => {
    setError(null);
    updateGroup.mutate(
      { id: group.id, input: { name: name.trim(), description: description.trim(), revision: group.revision } },
      {
        onSuccess: () => {
          notify(`Group "${name.trim()}" saved`, 'success');
          onClose();
        },
        onError: (err) => { setError(err.message); },
      },
    );
  };

  return (
    <Dialog open onClose={handleClose} maxWidth="xs" fullWidth>
      <DialogTitle>Edit Group</DialogTitle>
      <DialogContent inert={updateGroup.isPending}>
        {error ? (
          <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>
        ) : null}
        <GroupFields
          name={name}
          onNameChange={setName}
          nameLocked={group.name === DEFAULT_GROUP_NAME ? 'This group keeps its name' : undefined}
          description={description}
          onDescriptionChange={setDescription}
        />
      </DialogContent>
      <DialogActions>
        <Button onClick={handleClose} disabled={updateGroup.isPending}>Cancel</Button>
        <Button variant="contained" onClick={handleSave} disabled={updateGroup.isPending || !name.trim()}>
          Save
        </Button>
      </DialogActions>
    </Dialog>
  );
}
