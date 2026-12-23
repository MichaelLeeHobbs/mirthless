import { useState, useRef, type ReactNode, type ChangeEvent } from 'react';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import Typography from '@mui/material/Typography';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import UploadIcon from '@mui/icons-material/Upload';
import type { ImportResult, MirthImportAnswer } from '@galvanigraph/core-models';
import { isPlainObject } from '@galvanigraph/core-util';
import { MessageList } from '../common/MessageList.js';
import { ErrorState } from '../common/states/ErrorState.js';
import { LoadingBlock } from '../common/states/LoadingState.js';
import { api } from '../../api/client.js';
import { errorMessage } from '../../lib/error-message.js';
import { changeError, mayBeDone } from '../../lib/lost-answer.js';
import { plural } from '../../lib/format.js';
import { importMirthFile, useMirthPreview, type CollisionMode, type MirthFile } from '../../hooks/use-mirth-import.js';
import { useNewChannelGroups } from '../../hooks/use-new-channel-groups.js';
import { MirthReport } from './MirthReport.js';
import { NewChannelGroupField } from './NewChannelGroupField.js';

interface ImportDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  /** After an import, and after one whose answer was lost. */
  readonly onSuccess: () => void;
}

const COLLISION_MODES: ReadonlyArray<{ readonly value: CollisionMode; readonly label: string }> = [
  { value: 'SKIP', label: 'Skip — Keep existing channel, skip import' },
  { value: 'OVERWRITE', label: 'Overwrite — Replace existing channel with imported data' },
  { value: 'CREATE_NEW', label: 'Create New — Import as a new channel with a new ID' },
];

const LOOK_FIRST = 'The channels may have been imported all the same, or may still be. Look at the Dashboard before you import the file again.';

interface ExportFile {
  readonly name: string;
  readonly channels: Readonly<Record<string, unknown>>;
}

type PickedFile = ({ readonly kind: 'export' } & ExportFile) | ({ readonly kind: 'mirth'; readonly name: string } & MirthFile);

interface Imported {
  readonly result: ImportResult;
  readonly mirth: MirthImportAnswer | null;
}

/** Throws for a text that is neither. */
function readPicked(name: string, text: string, pick: number): PickedFile {
  if (text.trimStart().startsWith('<')) return { kind: 'mirth', name, xml: text, pick };
  const parsed: unknown = JSON.parse(text);
  if (!isPlainObject(parsed)) throw new Error('not an export');
  return { kind: 'export', name, channels: parsed };
}

function fileLine(file: PickedFile): string {
  if (file.kind === 'mirth') return `${file.name} (Mirth Connect export)`;
  const { channels } = file.channels;
  return `${file.name} (${plural(Array.isArray(channels) ? channels.length : 0, 'channel')})`;
}

async function importFile(file: PickedFile, collisionMode: CollisionMode, group: { readonly groupId?: string }): Promise<Imported> {
  if (file.kind === 'mirth') {
    const mirth = await importMirthFile(file.xml, { collisionMode, dryRun: false, ...group });
    return { result: mirth.importResult, mirth };
  }
  const { version, exportedAt, channels } = file.channels;
  const response = await api.post<ImportResult>('/channels/import', { version, exportedAt, channels, collisionMode, ...group });
  if (!response.success) throw changeError(response.error);
  return { result: response.data, mirth: null };
}

export function ImportDialog({ open, onClose, onSuccess }: ImportDialogProps): ReactNode {
  const [file, setFile] = useState<PickedFile | null>(null);
  const [collisionMode, setCollisionMode] = useState<CollisionMode>('SKIP');
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState('');
  const [imported, setImported] = useState<Imported | null>(null);
  // The group new channels join, asked only of a writer scoped to several groups (D-310).
  const [groupId, setGroupId] = useState('');
  const needsGroup = useNewChannelGroups() !== null;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const picks = useRef(0);
  const mirthFile = file?.kind === 'mirth' ? file : null;
  const preview = useMirthPreview(imported === null ? mirthFile : null, collisionMode);

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>): void => {
    const selected = e.target.files?.[0];
    // Or the browser reports no change when the same file is picked again.
    e.target.value = '';
    if (!selected) return;
    setError('');
    setImported(null);
    setFile(null);
    picks.current += 1;
    const pick = picks.current;

    const reader = new FileReader();
    reader.onload = (): void => {
      if (pick !== picks.current) return;
      try {
        setFile(readPicked(selected.name, reader.result as string, pick));
      } catch {
        setError(`${selected.name} is neither a channel export (JSON) nor a Mirth Connect export (XML)`);
      }
    };
    reader.onerror = (): void => { if (pick === picks.current) setError(`${selected.name} could not be read`); };
    reader.readAsText(selected);
  };

  const handleImport = async (): Promise<void> => {
    if (!file) return;
    setImporting(true);
    setError('');
    try {
      setImported(await importFile(file, collisionMode, groupId === '' ? {} : { groupId }));
      onSuccess();
    } catch (err) {
      const isUnknown = !(err instanceof Error) || mayBeDone(err);
      setError(`${errorMessage(err, 'Import failed')}${isUnknown ? `. ${LOOK_FIRST}` : ''}`);
      if (isUnknown) onSuccess();
    } finally {
      setImporting(false);
    }
  };

  const handleClose = (): void => {
    picks.current += 1;
    setFile(null);
    setError('');
    setGroupId('');
    setImported(null);
    setCollisionMode('SKIP');
    onClose();
  };

  return (
    <Dialog open={open} onClose={() => { if (!importing && !imported?.mirth) handleClose(); }} maxWidth={mirthFile ? 'md' : 'sm'} fullWidth>
      <DialogTitle>Import Channels</DialogTitle>
      <DialogContent inert={importing}>
        <Box sx={{ mb: 2 }}>
          <input
            type="file"
            accept=".json,.xml"
            ref={fileInputRef}
            style={{ display: 'none' }}
            onChange={handleFileChange}
          />
          <Button variant="outlined" startIcon={<UploadIcon />} onClick={() => fileInputRef.current?.click()}>
            Select File
          </Button>
          <Typography variant="body2" sx={{ color: 'text.secondary', mt: 1, wordBreak: 'break-word' }}>
            {file ? fileLine(file) : 'A channel export (.json), or a channel, group or server export of Mirth Connect (.xml)'}
          </Typography>
        </Box>

        <TextField
          label="Collision Mode"
          value={collisionMode}
          onChange={(e) => { setCollisionMode(e.target.value as CollisionMode); }}
          select
          fullWidth
          sx={{ mb: 2 }}
          helperText="How to handle channels that already exist. One that was deleted here comes back with its messages, unless you choose Create New."
        >
          {COLLISION_MODES.map((mode) => (
            <MenuItem key={mode.value} value={mode.value}>{mode.label}</MenuItem>
          ))}
        </TextField>

        <Box sx={{ mb: 2 }}><NewChannelGroupField value={groupId} onChange={setGroupId} /></Box>

        {error ? <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert> : null}
        {imported ? <ImportOutcome imported={imported} /> : null}
        {mirthFile && !imported ? <Preview preview={preview} collisionMode={collisionMode} /> : null}
      </DialogContent>
      <DialogActions>
        <Button onClick={handleClose} disabled={importing}>
          {imported ? 'Close' : 'Cancel'}
        </Button>
        {!imported ? (
          <Button
            variant="contained"
            onClick={handleImport}
            disabled={!file || importing || (needsGroup && groupId === '') || (mirthFile !== null && !preview.isSuccess)}
          >
            {importing ? 'Importing...' : 'Import'}
          </Button>
        ) : null}
      </DialogActions>
    </Dialog>
  );
}

function Preview({ preview, collisionMode }: { readonly preview: ReturnType<typeof useMirthPreview>; readonly collisionMode: CollisionMode }): ReactNode {
  if (preview.isError) return <ErrorState title="The file cannot be imported" error={preview.error} onRetry={() => { void preview.refetch(); }} />;
  if (!preview.isSuccess) return <LoadingBlock label="Reading the Mirth export" py={4} />;
  return (
    <>
      <Typography variant="subtitle1" component="h2">Preview: nothing is imported yet</Typography>
      <MirthReport report={preview.data} collisionMode={collisionMode} />
    </>
  );
}

function ImportOutcome({ imported: { result, mirth } }: { readonly imported: Imported }): ReactNode {
  const failed = result.errors.length > 0;
  return (
    <>
      <Alert severity={failed ? 'warning' : 'success'} sx={{ mb: 2 }}>
        {failed ? 'Import partly done' : 'Import complete'}: {countsText(result)}
        {failed ? `, ${plural(result.errors.length, 'error')}` : ''}
        {mirth && Object.values(mirth.codeTemplates).some((n) => n > 0) ? `. Code templates: ${countsText(mirth.codeTemplates)}` : ''}
        {failed ? <MessageList messages={result.errors} /> : null}
      </Alert>
      {result.notices.length > 0 ? (
        <Alert severity="info" sx={{ mb: 2 }}><MessageList messages={result.notices} /></Alert>
      ) : null}
      {mirth ? (
        <>
          <Typography variant="body2" sx={{ color: 'text.secondary', mb: 1 }}>The import deploys nothing. Open each channel, check it, then deploy it.</Typography>
          <MirthReport report={mirth.convertResult} collisionMode={null} />
        </>
      ) : null}
    </>
  );
}

function countsText({ created, updated, skipped }: Pick<ImportResult, 'created' | 'updated' | 'skipped'>): string {
  return `${String(created)} created, ${String(updated)} updated, ${String(skipped)} skipped`;
}
