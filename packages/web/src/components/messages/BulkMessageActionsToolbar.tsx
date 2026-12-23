import { useState, type ReactNode } from 'react';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import Paper from '@mui/material/Paper';
import Tooltip from '@mui/material/Tooltip';
import IconButton from '@mui/material/IconButton';
import ReplayIcon from '@mui/icons-material/Replay';
import DeleteIcon from '@mui/icons-material/Delete';
import CloseIcon from '@mui/icons-material/Close';
import { useBulkDeleteMessages } from '../../hooks/use-message-actions.js';
import { ConfirmDialog } from '../common/ConfirmDialog.js';
import { missingOnChannel, useChannelPermissions } from '../../hooks/use-channel-permissions.js';
import { PERMISSION } from '../../lib/permissions.js';
import { useDeleteWarning } from '../../hooks/use-delete-warning.js';

interface BulkMessageActionsToolbarProps {
  readonly channelId: string;
  readonly selectedIds: ReadonlySet<number>;
  /** Of a deleted channel: there is nothing to reprocess them with. */
  readonly channelDeleted: boolean;
  /** Whether the reader may reprocess here: undefined while that is not known. */
  readonly mayReprocess: boolean | undefined;
  readonly onReprocess: () => void;
  readonly onClear: () => void;
}

export function BulkMessageActionsToolbar({ channelId, selectedIds, channelDeleted, mayReprocess, onReprocess, onClear }: BulkMessageActionsToolbarProps): ReactNode {
  const { may } = useChannelPermissions();
  const bulkDelete = useBulkDeleteMessages();
  const deleteWarning = useDeleteWarning(channelId);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const mayDelete = may(PERMISSION.MESSAGES_DELETE, channelId);
  const canReprocess = mayReprocess === true && !channelDeleted;
  const canDelete = mayDelete === true;
  const count = selectedIds.size;

  if (count === 0) return null;

  const handleDelete = (): void => {
    setConfirmDelete(false);
    bulkDelete.mutate({ channelId, messageIds: [...selectedIds] }, { onSuccess: onClear });
  };

  const pending = bulkDelete.isPending;

  return (
    <>
      <Paper
        elevation={4}
        role="toolbar"
        aria-label="Bulk message actions"
        sx={{
          position: 'fixed',
          bottom: 24,
          left: '50%',
          transform: 'translateX(-50%)',
          zIndex: 1200,
          px: 2,
          py: 1,
          display: 'flex',
          alignItems: 'center',
          gap: 1.5,
          borderRadius: 2,
        }}
      >
        <Typography variant="body2" sx={{ fontWeight: 600, mr: 1 }}>
          {count} selected
        </Typography>
        <Tooltip title={missingOnChannel(PERMISSION.MESSAGES_REPROCESS, mayReprocess)}>
          <span>
            <Button
              size="small"
              startIcon={<ReplayIcon />}
              onClick={onReprocess}
              disabled={pending || !canReprocess}
            >
              Reprocess
            </Button>
          </span>
        </Tooltip>
        <Tooltip title={missingOnChannel(PERMISSION.MESSAGES_DELETE, mayDelete)}>
          <span>
            <Button
              size="small"
              color="error"
              startIcon={<DeleteIcon />}
              onClick={() => { setConfirmDelete(true); }}
              disabled={pending || !canDelete}
            >
              Delete
            </Button>
          </span>
        </Tooltip>
        <IconButton size="small" onClick={onClear} aria-label="Clear selection">
          <CloseIcon fontSize="small" />
        </IconButton>
      </Paper>

      <ConfirmDialog
        open={confirmDelete}
        title="Delete Messages"
        message={`Delete ${String(count)} selected message(s)? ${deleteWarning}`}
        confirmLabel="Delete"
        severity="error"
        isPending={bulkDelete.isPending}
        onConfirm={handleDelete}
        onCancel={() => { setConfirmDelete(false); }}
      />
    </>
  );
}
