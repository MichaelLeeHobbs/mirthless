import { useState, type ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import type { CollectionRecord, CollectionSummary } from '../../hooks/use-collections.js';
import { filledFields, formatTtl, isExpired } from '../../lib/collections.js';
import { fromDateTimeLocal, toDateTimeLocal } from '../../lib/datetime-local.js';
import { MIXED_LINE_ENDS_NOTE, mixesLineEnds, typedOver } from '../../lib/line-ends.js';
import { FONT_FAMILY_MONO } from '../../styles/tokens.js';

/** `expireAt: null`: never (edit) or the collection default (add). */
export interface RecordDraft {
  readonly fields: Record<string, string>;
  readonly payload: string;
  readonly expireAt: string | null;
}

interface RecordDialogProps {
  readonly collection: CollectionSummary;
  /** null: add a new record. */
  readonly record: CollectionRecord | null;
  readonly readOnly: boolean;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly onSave: (draft: RecordDraft) => void;
  readonly onClose: () => void;
}

const MONO = { fontFamily: FONT_FAMILY_MONO, fontSize: '0.8125rem' } as const;

function dialogTitle(record: CollectionRecord | null, readOnly: boolean): string {
  if (record === null) return 'Add record';
  return readOnly ? 'Record' : 'Edit record';
}

function expiryHelp(collection: CollectionSummary, record: CollectionRecord | null, readOnly: boolean): string {
  const expired = isExpired(record?.expireAt ?? null) ? 'Expired: scripts no longer find this record. ' : '';
  if (readOnly) return expired;
  return record !== null || collection.defaultTtlSeconds === null
    ? `${expired}Leave blank to keep it forever.`
    : `Leave blank to use the collection default (${formatTtl(collection.defaultTtlSeconds)}).`;
}

/** Mount with a `key` per record so the form starts from that record's values. */
export function RecordDialog({ collection, record, readOnly, isPending, error, onSave, onClose }: RecordDialogProps): ReactNode {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(collection.indexedFields.map((f) => [f, record?.fields[f] ?? ''])));
  const [payload, setPayload] = useState(record?.payload ?? '');
  const [expires, setExpires] = useState(toDateTimeLocal(record?.expireAt ?? null));
  const [formError, setFormError] = useState<string | null>(null);

  const handleSave = (): void => {
    const expireAt = fromDateTimeLocal(expires, record?.expireAt ?? null);
    if (expireAt === undefined) {
      setFormError('Expires must be a date and time, or blank.');
      return;
    }
    setFormError(null);
    onSave({ fields: filledFields(values), payload: typedOver(record?.payload ?? '', payload), expireAt });
  };

  const shownError = formError ?? error;

  return (
    <Dialog open onClose={() => { if (!isPending) onClose(); }} maxWidth="md" fullWidth>
      <DialogTitle>{dialogTitle(record, readOnly)}</DialogTitle>
      <DialogContent inert={isPending}>
        {shownError ? <Alert severity="error" sx={{ mb: 2 }}>{shownError}</Alert> : null}
        <Stack direction={{ xs: 'column', sm: 'row' }} sx={{ gap: 2, flexWrap: 'wrap', mt: 1 }}>
          {collection.indexedFields.map((field, i) => (
            <TextField
              key={field}
              autoFocus={i === 0 && !readOnly}
              label={field}
              size="small"
              value={values[field] ?? ''}
              onChange={(e) => { setValues({ ...values, [field]: e.target.value }); }}
              slotProps={{ input: { readOnly, sx: MONO } }}
              sx={{ flex: { sm: '1 1 200px' } }}
            />
          ))}
        </Stack>
        <TextField
          label="Payload"
          fullWidth
          multiline
          minRows={6}
          maxRows={18}
          margin="normal"
          value={payload}
          onChange={(e) => { setPayload(e.target.value); }}
          helperText={!readOnly && mixesLineEnds(record?.payload ?? '') ? MIXED_LINE_ENDS_NOTE : undefined}
          slotProps={{ input: { readOnly, sx: MONO } }}
        />
        <TextField
          label="Expires"
          type="datetime-local"
          size="small"
          value={expires}
          onChange={(e) => { setExpires(e.target.value); }}
          helperText={expiryHelp(collection, record, readOnly)}
          slotProps={{ input: { readOnly }, inputLabel: { shrink: true }, htmlInput: { step: 1 } }}
          sx={{ width: 280, maxWidth: '100%' }}
        />
        {record ? (
          <Typography variant="caption" component="p" sx={{ color: 'text.secondary', mt: 1.5 }}>
            Created {new Date(record.createdAt).toLocaleString()}
          </Typography>
        ) : null}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={isPending}>{readOnly ? 'Close' : 'Cancel'}</Button>
        {readOnly ? null : (
          <Button variant="contained" onClick={handleSave} disabled={isPending}>
            {record === null ? 'Add' : 'Save'}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}
