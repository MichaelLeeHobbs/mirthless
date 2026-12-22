import { type ReactNode } from 'react';
import Button from '@mui/material/Button';
import Tooltip from '@mui/material/Tooltip';
import CircularProgress from '@mui/material/CircularProgress';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import ErrorIcon from '@mui/icons-material/Error';
import WifiTetheringIcon from '@mui/icons-material/WifiTethering';
import Typography from '@mui/material/Typography';
import Box from '@mui/material/Box';
import { useAddressId } from '../../hooks/use-address-id.js';
import { useTestConnection } from '../../hooks/use-connection-test.js';
import { refusedOnChannel, useChannelPermissions } from '../../hooks/use-channel-permissions.js';
import { usePermissions } from '../../hooks/use-permissions.js';
import { PERMISSION } from '../../lib/permissions.js';

interface TestConnectionButtonProps {
  readonly connectorType: string;
  readonly mode: 'SOURCE' | 'DESTINATION';
  readonly properties: Record<string, unknown>;
}

/** Whether the server takes the test, and if not why, for the tooltip. */
function useMayTest(channelId: string | undefined): { readonly allowed: boolean; readonly refusal: string } {
  const { has, hasEverywhere } = usePermissions();
  const { may, groupsError } = useChannelPermissions();
  const deploy = PERMISSION.CHANNELS_DEPLOY;
  if (channelId === undefined) {
    if (hasEverywhere(deploy)) return { allowed: true, refusal: '' };
    return { allowed: false, refusal: has(deploy) ? `Save the channel first: you hold ${deploy} on some channels only` : `Requires ${deploy} permission` };
  }
  const held = may(deploy, channelId);
  return { allowed: held === true, refusal: refusedOnChannel(deploy, held, groupsError !== null, 'test a connection of this channel') };
}

export function TestConnectionButton({ connectorType, mode, properties }: TestConnectionButtonProps): ReactNode {
  const testMutation = useTestConnection();
  // D-310: a group-scoped deployer must name the channel, and certificates are judged on its channels.
  // `channels/new` is its own route, so an id here is always an existing channel's.
  const channelId = useAddressId();
  const { allowed, refusal } = useMayTest(channelId);

  const handleTest = (): void => {
    testMutation.mutate({ connectorType, mode, properties, ...(channelId === undefined ? {} : { channelId }) });
  };

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, mt: 1 }}>
      <Tooltip title={refusal}>
        <Box component="span" sx={{ flexShrink: 0 }}>
          <Button
            variant="outlined"
            size="small"
            startIcon={testMutation.isPending ? <CircularProgress size={16} /> : <WifiTetheringIcon />}
            onClick={handleTest}
            disabled={testMutation.isPending || !allowed}
          >
            {testMutation.isPending ? 'Testing...' : 'Test Connection'}
          </Button>
        </Box>
      </Tooltip>
      {testMutation.isSuccess ? (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0, overflowWrap: 'anywhere' }}>
          {testMutation.data.success ? (
            <>
              <CheckCircleIcon color="success" fontSize="small" />
              <Typography variant="body2" sx={{
                color: 'success.main'
              }}>
                {testMutation.data.message} ({String(testMutation.data.latencyMs)}ms)
              </Typography>
            </>
          ) : (
            <>
              <ErrorIcon color="error" fontSize="small" />
              <Typography variant="body2" sx={{
                color: 'error.main'
              }}>
                {testMutation.data.message}
              </Typography>
            </>
          )}
        </Box>
      ) : null}
      {testMutation.isError ? (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0, overflowWrap: 'anywhere' }}>
          <ErrorIcon color="error" fontSize="small" />
          <Typography variant="body2" sx={{
            color: 'error.main'
          }}>
            {testMutation.error.message}
          </Typography>
        </Box>
      ) : null}
    </Box>
  );
}
