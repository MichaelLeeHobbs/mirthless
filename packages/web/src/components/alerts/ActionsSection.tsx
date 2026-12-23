import { useState, type ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Autocomplete from '@mui/material/Autocomplete';
import Chip from '@mui/material/Chip';
import AddIcon from '@mui/icons-material/Add';
import DeleteIcon from '@mui/icons-material/Delete';
import type { AlertActionType } from '@galvanigraph/core-models';
import type { AlertFailure } from '../../api/client.js';
import { useChannels } from '../../hooks/use-channels.js';
import { formatTimestamp, plural } from '../../lib/format.js';
import { NEW_ACTION, type ActionFormValues } from './action-form.js';
import { WebhookFields } from './WebhookFields.js';

interface ActionsSectionProps {
  readonly actions: readonly ActionFormValues[];
  readonly failures: readonly AlertFailure[];
  /** What triggers the alert can be over. */
  readonly canEnd: boolean;
  readonly onChange: (actions: readonly ActionFormValues[]) => void;
}

function NotDelivered({ failure }: { readonly failure: AlertFailure | undefined }): ReactNode {
  if (failure === undefined) return null;
  return (
    <Alert severity="error" sx={{ mb: 2, overflowWrap: 'anywhere' }}>
      The last alert did not arrive ({formatTimestamp(failure.at)}, after {plural(failure.attempts, 'attempt')}): {failure.error}
    </Alert>
  );
}

/** Shows what is typed until the field is left: the list has no comma at its end, so the next address could not be begun (#336). */
function RecipientsField({ recipients, onChange }: { readonly recipients: readonly string[]; readonly onChange: (recipients: readonly string[]) => void }): ReactNode {
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <TextField
      label="Recipients (comma-separated emails)"
      value={typed ?? recipients.join(', ')}
      onChange={(e) => {
        setTyped(e.target.value);
        onChange(e.target.value.split(',').map((r) => r.trim()).filter((r) => r.length > 0));
      }}
      onBlur={() => { setTyped(null); }}
      fullWidth
      size="small"
      helperText="Enter email addresses separated by commas"
    />
  );
}

export function ActionsSection({ actions, failures, canEnd, onChange }: ActionsSectionProps): ReactNode {
  const { data, error } = useChannels();
  const channels = data ?? [];
  const targetNote = (channelId: string): string | null => {
    if (error) return `Couldn't load the channels: ${error.message}`;
    if (data === undefined || channelId === '' || data.some((ch) => ch.id === channelId)) return null;
    return 'This action has a channel that is not in your list: deleted, or outside your access. Saving keeps it unless you choose another.';
  };

  const handleAdd = (): void => {
    onChange([...actions, NEW_ACTION]);
  };

  const handleRemove = (index: number): void => {
    const updated = [...actions];
    updated.splice(index, 1);
    onChange(updated);
  };

  const handleUpdate = (index: number, updates: Partial<ActionFormValues>): void => {
    const updated = [...actions];
    updated[index] = { ...updated[index]!, ...updates };
    onChange(updated);
  };

  return (
    <Box>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 2 }}>
        <Typography variant="h6">Actions</Typography>
        <Button startIcon={<AddIcon />} size="small" onClick={handleAdd}>
          Add Action
        </Button>
      </Box>

      {actions.length === 0 ? (
        <Typography variant="body2" sx={{
          color: 'text.secondary'
        }}>
          No actions configured. Add an action to define how alerts are delivered.
        </Typography>
      ) : null}

      {actions.map((action, index) => (
        <Paper key={index} variant="outlined" sx={{ p: 2, mb: 2 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1 }}>
            <Chip label={`Action ${String(index + 1)}`} size="small" />
            <IconButton size="small" aria-label={`Remove action ${String(index + 1)}`} onClick={() => { handleRemove(index); }}>
              <DeleteIcon fontSize="small" />
            </IconButton>
          </Box>

          <NotDelivered failure={failures.find(({ actionId }) => actionId === action.id)} />

          <TextField
            select
            label="Type"
            value={action.type}
            onChange={(e) => { handleUpdate(index, { type: e.target.value as AlertActionType }); }}
            fullWidth
            size="small"
            sx={{ mb: 2 }}
          >
            <MenuItem value="EMAIL">Email</MenuItem>
            <MenuItem value="CHANNEL">Channel</MenuItem>
            <MenuItem value="WEBHOOK">Webhook</MenuItem>
          </TextField>

          {action.type === 'EMAIL' ? (
            <RecipientsField recipients={action.recipients} onChange={(recipients) => { handleUpdate(index, { recipients }); }} />
          ) : action.type === 'WEBHOOK' ? (
            <WebhookFields values={action.webhook} canEnd={canEnd} onChange={(webhook) => { handleUpdate(index, { webhook }); }} />
          ) : (
            <Autocomplete
              options={channels}
              getOptionLabel={(option) => option.name}
              value={channels.find((ch) => ch.id === action.channelId) ?? null}
              onChange={(_e, newValue) => {
                handleUpdate(index, { channelId: newValue?.id ?? '' });
              }}
              renderInput={(params) => {
                return (
                  <TextField
                    {...params}
                    label="Target Channel"
                    size="small"
                    error={error !== null}
                    helperText={targetNote(action.channelId)}
                  />
                );
              }}
              isOptionEqualToValue={(option, value) => option.id === value.id}
            />
          )}
        </Paper>
      ))}
    </Box>
  );
}
