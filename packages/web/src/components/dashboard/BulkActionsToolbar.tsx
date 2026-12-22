import type { ReactNode } from 'react';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import Paper from '@mui/material/Paper';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import StopIcon from '@mui/icons-material/Stop';
import CloudUploadIcon from '@mui/icons-material/CloudUpload';
import CloudOffIcon from '@mui/icons-material/CloudOff';
import CloseIcon from '@mui/icons-material/Close';
import IconButton from '@mui/material/IconButton';
import { useDeploymentAction } from '../../hooks/use-deployment.js';
import { channelGroupIds, type KnownGroups } from '../../hooks/use-known-groups.js';
import { usePermissions } from '../../hooks/use-permissions.js';
import { PERMISSION } from '../../lib/permissions.js';

interface BulkActionsToolbarProps {
  readonly selectedIds: ReadonlySet<string>;
  readonly known: KnownGroups | undefined;
  readonly onClear: () => void;
}

export function BulkActionsToolbar({ selectedIds, known, onClear }: BulkActionsToolbarProps): ReactNode {
  const deployAction = useDeploymentAction();
  const { has, hasOnGroups } = usePermissions();
  const count = selectedIds.size;

  if (count === 0 || !has(PERMISSION.CHANNELS_DEPLOY)) return null;

  const mayDeployAll = [...selectedIds].every((id) => hasOnGroups(PERMISSION.CHANNELS_DEPLOY, channelGroupIds(known, id)));
  const disabled = deployAction.isPending || !mayDeployAll;

  const handleBulk = (action: 'deploy' | 'undeploy' | 'start' | 'stop'): void => {
    for (const channelId of selectedIds) {
      deployAction.mutate({ channelId, action });
    }
  };

  return (
    <Paper
      elevation={4}
      sx={{
        position: 'fixed',
        bottom: 24,
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 1200,
        width: 'max-content',
        maxWidth: 'calc(100vw - 32px)',
        px: 2,
        py: 1,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexWrap: 'wrap',
        gap: 1.5,
        borderRadius: 2,
      }}
    >
      <Typography variant="body2" sx={{ fontWeight: 600, mr: 1 }}>
        {count} selected
      </Typography>
      {mayDeployAll || !known ? null : (
        <Typography variant="body2" color="text.secondary">You cannot deploy every selected channel: that requires channels:deploy on each</Typography>
      )}
      <Button size="small" startIcon={<CloudUploadIcon />} onClick={() => handleBulk('deploy')} disabled={disabled}>
        Deploy
      </Button>
      <Button size="small" startIcon={<PlayArrowIcon />} color="success" onClick={() => handleBulk('start')} disabled={disabled}>
        Start
      </Button>
      <Button size="small" startIcon={<StopIcon />} color="error" onClick={() => handleBulk('stop')} disabled={disabled}>
        Stop
      </Button>
      <Button size="small" startIcon={<CloudOffIcon />} onClick={() => handleBulk('undeploy')} disabled={disabled}>
        Undeploy
      </Button>
      <IconButton size="small" onClick={onClear} aria-label="clear selection">
        <CloseIcon fontSize="small" />
      </IconButton>
    </Paper>
  );
}
