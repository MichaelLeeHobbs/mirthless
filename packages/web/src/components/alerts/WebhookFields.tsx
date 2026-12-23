import type { ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import FormControlLabel from '@mui/material/FormControlLabel';
import FormHelperText from '@mui/material/FormHelperText';
import IconButton from '@mui/material/IconButton';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import AddIcon from '@mui/icons-material/Add';
import DeleteIcon from '@mui/icons-material/Delete';
import { WEBHOOK_BODY_VARIABLES, WEBHOOK_METHODS, WEBHOOK_PRESETS, type WebhookMethod } from '@galvanigraph/core-models';
import { SecretField } from '../common/SecretField.js';
import { bodyProblem, NO_SECRET, type WebhookFormValues, type WebhookHeaderValues } from './action-form.js';
import { useInsertAtCaret, VariableChips } from './VariableChips.js';

interface WebhookFieldsProps {
  readonly values: WebhookFormValues;
  /** What triggers the alert can be over. */
  readonly canEnd: boolean;
  readonly onChange: (values: WebhookFormValues) => void;
}

const ROW = { direction: { xs: 'column', sm: 'row' }, spacing: 2 } as const;

function HeaderFields({ headers, onChange }: { readonly headers: readonly WebhookHeaderValues[]; readonly onChange: (headers: readonly WebhookHeaderValues[]) => void }): ReactNode {
  const change = (index: number, header: WebhookHeaderValues): void => { onChange(headers.map((h, i) => (i === index ? header : h))); };
  return (
    <Box>
      <Typography variant="subtitle2" sx={{ mb: headers.length > 0 ? 1.5 : 0 }}>Headers</Typography>
      <Stack spacing={2}>
        {headers.map(({ name, value }, index) => (
          <Box key={index} sx={{ display: 'flex', gap: 1, alignItems: 'flex-start' }}>
            <Stack {...ROW} sx={{ flex: 1, minWidth: 0 }}>
              <TextField
                label="Header"
                value={name}
                size="small"
                fullWidth
                // The server keeps a stored value for its name only.
                onChange={(e) => { change(index, { name: e.target.value.trim(), value: { ...value, stored: false } }); }}
              />
              <SecretField
                label={`Value of ${name === '' ? 'the header' : name}`}
                value={value.typed}
                stored={value.stored}
                onChange={(typed) => { change(index, { name, value: { ...value, typed } }); }}
              />
            </Stack>
            <IconButton size="small" aria-label={`Remove header ${name}`} sx={{ mt: 0.5 }} onClick={() => { onChange(headers.filter((_, i) => i !== index)); }}>
              <DeleteIcon fontSize="small" />
            </IconButton>
          </Box>
        ))}
      </Stack>
      <Button size="small" startIcon={<AddIcon />} sx={{ mt: headers.length > 0 ? 1 : 0 }} onClick={() => { onChange([...headers, { name: '', value: NO_SECRET }]); }}>
        Add header
      </Button>
    </Box>
  );
}

export function WebhookFields({ values, canEnd, onChange }: WebhookFieldsProps): ReactNode {
  const { url, host, method, headers, key, signingSecret, includeErrorText, whenCleared, body } = values;
  const service = WEBHOOK_PRESETS.find((preset) => preset.body === body);
  const update = (changes: Partial<WebhookFormValues>): void => { onChange({ ...values, ...changes }); };
  const { field, insert } = useInsertAtCaret(body, (text) => { update({ body: text }); });
  const problem = bodyProblem(values);

  return (
    <Stack spacing={2}>
      <Stack {...ROW}>
        <TextField
          select
          label="Service"
          value={service?.name ?? ''}
          fullWidth
          size="small"
          helperText={service?.hint ?? 'Fills in the body for the service, in place of what it holds now'}
          slotProps={{ inputLabel: { shrink: true }, select: { displayEmpty: true, renderValue: (name) => (name === '' ? 'A body of your own' : String(name)) } }}
          onChange={(e) => {
            const preset = WEBHOOK_PRESETS.find(({ name }) => name === e.target.value);
            if (preset !== undefined) update({ body: preset.body });
          }}
        >
          {WEBHOOK_PRESETS.map(({ name }) => <MenuItem key={name} value={name}>{name}</MenuItem>)}
        </TextField>
        <TextField select label="Method" value={method} size="small" sx={{ minWidth: 120 }} onChange={(e) => { update({ method: e.target.value as WebhookMethod }); }}>
          {WEBHOOK_METHODS.map((name) => <MenuItem key={name} value={name}>{name}</MenuItem>)}
        </TextField>
      </Stack>

      <SecretField
        label="URL"
        value={url}
        stored={host !== null}
        placeholder={host === null ? 'https://' : undefined}
        helperText={`${host === null ? '' : `Goes to ${host}. `}Often holds a secret, so it is stored encrypted and never shown again`}
        onChange={(typed) => { update({ url: typed }); }}
      />

      <HeaderFields headers={headers} onChange={(changed) => { update({ headers: changed }); }} />

      <Stack {...ROW}>
        <SecretField
          label="Key"
          value={key.typed}
          stored={key.stored}
          helperText="For a service that wants its key in the body, as ${key}"
          onChange={(typed) => { update({ key: { ...key, typed } }); }}
          onRemove={() => { update({ key: NO_SECRET }); }}
        />
        <SecretField
          label="Signing secret"
          value={signingSecret.typed}
          stored={signingSecret.stored}
          helperText="Begins with whsec_. With it, the receiver can check who sent the alert"
          onChange={(typed) => { update({ signingSecret: { ...signingSecret, typed } }); }}
          onRemove={() => { update({ signingSecret: NO_SECRET }); }}
        />
      </Stack>

      {canEnd ? (
        <Box>
          <FormControlLabel
            control={<Switch checked={whenCleared} onChange={(_e, checked) => { update({ whenCleared: checked }); }} />}
            label="Also send when it is over"
          />
          <FormHelperText>
            {'${event} is trigger for the alert and resolve once it is over, and ${dedupKey} is the same for both, so that a paging tool can close what the alert opened. A body without ${event} reads the same both times.'}
          </FormHelperText>
        </Box>
      ) : null}

      <Box>
        <FormControlLabel
          control={<Switch checked={includeErrorText} onChange={(_e, checked) => { update({ includeErrorText: checked }); }} />}
          label="Include the error text"
        />
        {includeErrorText ? (
          <Alert severity="warning">
            {'The error text can quote the message that failed, and so hold patient data. ${errorMessage} sends it to the service, which may keep it.'}
          </Alert>
        ) : null}
      </Box>

      <TextField
        {...field}
        label="Body (JSON)"
        value={body}
        onChange={(e) => { update({ body: e.target.value }); }}
        fullWidth
        size="small"
        multiline
        minRows={6}
        maxRows={20}
        error={problem !== null}
        helperText={problem}
        slotProps={{ htmlInput: { spellCheck: false }, input: { sx: { fontFamily: (t) => t.palette.fontFamilyMono, fontSize: '0.85rem' } } }}
      />
      <VariableChips label="Insert into body:" variables={WEBHOOK_BODY_VARIABLES} onInsert={insert} />
    </Stack>
  );
}
