import { useState, useRef, type ReactNode, type ChangeEvent } from 'react';
import { saveBlob } from '../../lib/download.js';
import { mayBeDone } from '../../lib/lost-answer.js';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import Typography from '@mui/material/Typography';
import Alert from '@mui/material/Alert';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import FormControl from '@mui/material/FormControl';
import InputLabel from '@mui/material/InputLabel';
import Select from '@mui/material/Select';
import MenuItem from '@mui/material/MenuItem';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import type { SelectChangeEvent } from '@mui/material/Select';
import type { ServerRestoreResult } from '@galvanigraph/core-models';
import { useBackup, useRestore } from '../../hooks/use-backup.js';
import { ConfirmDialog } from '../common/ConfirmDialog.js';
import { MessageList } from '../common/MessageList.js';

function RestoreErrors({ sections }: { readonly sections: ServerRestoreResult['sections'] }): ReactNode {
  const withErrors = sections.filter((s) => s.errors.length > 0);
  if (withErrors.length === 0) return null;
  return (
    <Box sx={{ mt: 2 }}>
      {withErrors.map((s) => (
        <Box key={s.section} sx={{ mb: 1.5 }}>
          <Typography variant="subtitle2">{s.section}</Typography>
          <MessageList messages={s.errors} />
        </Box>
      ))}
    </Box>
  );
}

export function BackupRestoreSection(): ReactNode {
  const backupMutation = useBackup();
  const restoreMutation = useRestore();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [restoreDialogOpen, setRestoreDialogOpen] = useState(false);
  const [collisionMode, setCollisionMode] = useState<'SKIP' | 'OVERWRITE'>('SKIP');
  const [backupData, setBackupData] = useState<unknown>(null);
  const [fileName, setFileName] = useState('');
  const [restoreResult, setRestoreResult] = useState<ServerRestoreResult | null>(null);
  const [backupDialogOpen, setBackupDialogOpen] = useState(false);
  // Closed during a restore, the dialog would look as if that was cancelled, and it runs on.
  const closeRestoreDialog = (): void => { if (!restoreMutation.isPending) setRestoreDialogOpen(false); };
  const notices = restoreResult?.sections.flatMap((s) => s.notices ?? []) ?? [];

  const handleDownload = (reason: string): void => {
    setBackupDialogOpen(false);
    backupMutation.mutate(reason, {
      onSuccess: (blob) => {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        saveBlob(`galvanigraph-backup-${timestamp}.json`, blob);
      },
    });
  };

  const handleFileSelect = (e: ChangeEvent<HTMLInputElement>): void => {
    const file = e.target.files?.[0];
    if (!file) return;

    setFileName(file.name);
    const reader = new FileReader();
    reader.onload = (event): void => {
      try {
        const parsed: unknown = JSON.parse(event.target?.result as string);
        setBackupData(parsed);
        setRestoreDialogOpen(true);
      } catch {
        setBackupData(null);
      }
    };
    reader.readAsText(file);
    // Reset input so same file can be selected again
    e.target.value = '';
  };

  const handleRestore = (): void => {
    if (!backupData) return;
    setRestoreResult(null);
    restoreMutation.mutate(
      { backup: backupData, collisionMode },
      {
        onSuccess: (result) => {
          setRestoreResult(result);
          setRestoreDialogOpen(false);
        },
        onError: () => {
          setRestoreDialogOpen(false);
        },
      },
    );
  };

  return (
    <Paper sx={{ p: 3 }}>
      <Typography variant="h6" sx={{ mb: 2 }}>Backup & Restore</Typography>

      <ConfirmDialog
        open={backupDialogOpen}
        title="Download backup"
        message="The backup holds every channel's scripts and connector settings, both maps, resources, and every user's name and email address. Keep it as you would credentials and PHI. The download is recorded in the audit log with your reason."
        confirmLabel="Download"
        severity="warning"
        reasonLabel="Reason for this backup"
        isPending={backupMutation.isPending}
        onConfirm={(reason) => { handleDownload(reason ?? ''); }}
        onCancel={() => { setBackupDialogOpen(false); }}
      />

      <Box sx={{ display: 'flex', gap: 2, mb: 2 }}>
        <Button
          variant="contained"
          onClick={() => { setBackupDialogOpen(true); }}
          disabled={backupMutation.isPending}
        >
          {backupMutation.isPending ? <CircularProgress size={20} sx={{ mr: 1 }} /> : null}
          Download Backup
        </Button>

        <Button
          variant="outlined"
          onClick={() => fileInputRef.current?.click()}
          disabled={restoreMutation.isPending}
        >
          {restoreMutation.isPending ? <CircularProgress size={20} sx={{ mr: 1 }} /> : null}
          Restore from File
        </Button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json"
          style={{ display: 'none' }}
          onChange={handleFileSelect}
        />
      </Box>

      {backupMutation.isError && (
        <Alert severity="error" sx={{ mb: 2 }}>
          Backup failed: {backupMutation.error.message}
        </Alert>
      )}

      {restoreMutation.isError && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {mayBeDone(restoreMutation.error)
            ? `The server did not say how the restore ended (${restoreMutation.error.message}). It may have restored some or all of the backup. Check the configuration before you restore again.`
            : `Restore failed: ${restoreMutation.error.message}`}
        </Alert>
      )}

      {restoreResult && (
        <Box sx={{ mt: 2 }}>
          {/* A restore with errors left something out or changed it (#228): say so, and say what. */}
          <Alert severity={restoreResult.totalErrors > 0 ? 'warning' : 'success'} sx={{ mb: 2 }}>
            {restoreResult.totalErrors > 0 ? 'Restore partly done' : 'Restore complete'}:
            {' '}{restoreResult.totalCreated} created, {restoreResult.totalUpdated} updated,
            {' '}{restoreResult.totalSkipped} skipped, {restoreResult.totalErrors} errors
            {restoreResult.totalErrors > 0 ? '. Each item listed below was not restored, or not as it was in the backup.' : null}
          </Alert>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Section</TableCell>
                <TableCell align="right">Created</TableCell>
                <TableCell align="right">Updated</TableCell>
                <TableCell align="right">Skipped</TableCell>
                <TableCell align="right">Errors</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {restoreResult.sections.map((s) => (
                <TableRow key={s.section}>
                  <TableCell>{s.section}</TableCell>
                  <TableCell align="right">{s.created}</TableCell>
                  <TableCell align="right">{s.updated}</TableCell>
                  <TableCell align="right">{s.skipped}</TableCell>
                  <TableCell align="right">{s.errors.length}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <RestoreErrors sections={restoreResult.sections} />
          {notices.length > 0 ? (
            <Alert severity="info" sx={{ mt: 2 }}><MessageList messages={notices} /></Alert>
          ) : null}
        </Box>
      )}

      <Dialog open={restoreDialogOpen} onClose={closeRestoreDialog} maxWidth="sm" fullWidth>
        <DialogTitle>Restore from Backup</DialogTitle>
        <DialogContent inert={restoreMutation.isPending}>
          <Typography variant="body2" sx={{ mb: 2 }}>
            File: {fileName}
          </Typography>
          <FormControl fullWidth sx={{ mt: 1 }}>
            <InputLabel id="restore-collision-mode-label">Collision Mode</InputLabel>
            <Select labelId="restore-collision-mode-label"
              value={collisionMode}
              label="Collision Mode"
              onChange={(e: SelectChangeEvent) => setCollisionMode(e.target.value as 'SKIP' | 'OVERWRITE')}
            >
              <MenuItem value="SKIP">Skip existing items</MenuItem>
              <MenuItem value="OVERWRITE">Overwrite existing items</MenuItem>
            </Select>
          </FormControl>
        </DialogContent>
        <DialogActions>
          <Button onClick={closeRestoreDialog} disabled={restoreMutation.isPending}>Cancel</Button>
          <Button
            variant="contained"
            color="warning"
            onClick={handleRestore}
            disabled={restoreMutation.isPending}
          >
            {restoreMutation.isPending ? 'Restoring...' : 'Restore'}
          </Button>
        </DialogActions>
      </Dialog>
    </Paper>
  );
}
