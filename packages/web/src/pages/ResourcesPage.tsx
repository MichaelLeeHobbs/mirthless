import { useState, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Paper from '@mui/material/Paper';
import Button from '@mui/material/Button';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import Alert from '@mui/material/Alert';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import TextField from '@mui/material/TextField';
import AddIcon from '@mui/icons-material/Add';
import EditIcon from '@mui/icons-material/Edit';
import DeleteIcon from '@mui/icons-material/Delete';
import FolderIcon from '@mui/icons-material/Folder';
import {
  useResources,
  useResource,
  useCreateResource,
  useUpdateResource,
  useDeleteResource,
  type ResourceSummary,
} from '../hooks/use-resources.js';
import { ConfirmDialog } from '../components/common/ConfirmDialog.js';
import { PageHeader } from '../components/common/PageHeader.js';
import { EmptyState } from '../components/common/states/EmptyState.js';
import { ErrorState } from '../components/common/states/ErrorState.js';
import { TableSkeleton } from '../components/common/states/LoadingState.js';
import { usePermissions } from '../hooks/use-permissions.js';
import { PERMISSION } from '../lib/permissions.js';
import { changesTo } from '../lib/changes-to.js';
import { MIXED_LINE_ENDS_NOTE, mixesLineEnds, typedOver } from '../lib/line-ends.js';
import { formatBytes } from '../lib/system-health.js';
import { FONT_FAMILY_MONO } from '../styles/tokens.js';

interface ResourceForm {
  readonly name: string;
  readonly description: string;
  readonly mimeType: string;
}

function formOf(resource: ResourceSummary | null): ResourceForm {
  return { name: resource?.name ?? '', description: resource?.description ?? '', mimeType: resource?.mimeType ?? 'text/plain' };
}

export function ResourcesPage(): ReactNode {
  const { data: resources, isLoading, error, isFetching, refetch } = useResources();
  const createResource = useCreateResource();
  const updateResource = useUpdateResource();
  const deleteResource = useDeleteResource();

  const [dialogOpen, setDialogOpen] = useState(false);
  /** The row the dialog was opened from; null while adding a resource. */
  const [editing, setEditing] = useState<ResourceSummary | null>(null);
  const [form, setForm] = useState<ResourceForm>(formOf(null));
  /** Null until someone types it. An update leaves out what nobody typed: the content may not have been read (#634). */
  const [typedContent, setTypedContent] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ResourceSummary | null>(null);
  const { has } = usePermissions();
  const canWrite = has(PERMISSION.RESOURCES_WRITE);
  const canDelete = has(PERMISSION.RESOURCES_DELETE);

  const { data: editingDetail, error: detailError, refetch: readDetail } = useResource(editing?.id ?? '');
  const contentUnread = editing !== null && !editingDetail;
  const storedContent = editingDetail?.content ?? '';
  const changes = { ...changesTo(formOf(editing), form), ...(typedContent === null ? {} : { content: typedOver(storedContent, typedContent) }) };
  const dirty = Object.keys(changes).length > 0;

  const openDialog = (resource: ResourceSummary | null): void => {
    setEditing(resource);
    setForm(formOf(resource));
    setTypedContent(null);
    setDialogError(null);
    setDialogOpen(true);
  };

  const handleClose = (): void => {
    setDialogOpen(false);
    setEditing(null);
    setForm(formOf(null));
    setTypedContent(null);
    setDialogError(null);
  };

  // Held as an edit, content put back would hide a newer version and be saved over it.
  const typeContent = (text: string): void => {
    setTypedContent(typedOver(storedContent, text) === storedContent ? null : text);
  };

  const handleRequestClose = (): void => {
    if (dirty) {
      setConfirmDiscardOpen(true);
      return;
    }
    handleClose();
  };

  const saving = createResource.isPending || updateResource.isPending;

  const handleSave = (): void => {
    if (editing) {
      updateResource.mutate(
        { id: editing.id, input: changes },
        {
          onSuccess: () => { handleClose(); },
          onError: (err) => { setDialogError(err.message); },
        },
      );
    } else {
      createResource.mutate(
        { ...form, content: typedContent ?? '' },
        {
          onSuccess: () => { handleClose(); },
          onError: (err) => { setDialogError(err.message); },
        },
      );
    }
  };

  const handleConfirmDelete = (): void => {
    if (!deleteTarget) return;
    deleteResource.mutate(deleteTarget.id);
    setDeleteTarget(null);
  };

  return (
    <Box>
      <PageHeader
        title="Resources"
        description="Shared files and libraries available to channel scripts."
        isFetching={isFetching && !isLoading}
        actions={
          <Tooltip title={canWrite ? '' : 'Requires resources:write permission'}>
            <span>
              <Button variant="contained" startIcon={<AddIcon />} onClick={() => { openDialog(null); }} disabled={!canWrite}>
                Create Resource
              </Button>
            </span>
          </Tooltip>
        }
      />

      {error && (
        <ErrorState title="Couldn't load resources" error={error} onRetry={() => void refetch()} sx={{ mb: 2 }} />
      )}

      <TableContainer component={Paper}>
        <Table>
          <TableHead>
            <TableRow>
              <TableCell>Name</TableCell>
              <TableCell>Description</TableCell>
              <TableCell>MIME Type</TableCell>
              <TableCell align="right">Size</TableCell>
              <TableCell align="right">Actions</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {isLoading ? (
              <TableSkeleton rows={6} columns={5} />
            ) : resources && resources.length > 0 ? (
              resources.map((resource) => (
                  <TableRow key={resource.id} hover>
                    <TableCell>
                      <Typography variant="body2" sx={{ fontWeight: 500 }}>{resource.name}</Typography>
                    </TableCell>
                    <TableCell>{resource.description || '-'}</TableCell>
                    <TableCell>{resource.mimeType || '-'}</TableCell>
                    <TableCell align="right">{formatBytes(resource.sizeBytes)}</TableCell>
                    <TableCell align="right">
                      <Tooltip title={canWrite ? 'Edit' : 'Requires resources:write permission'}>
                        <span>
                          <IconButton aria-label="Edit resource" size="small" onClick={() => { openDialog(resource); }} disabled={!canWrite}>
                            <EditIcon fontSize="small" />
                          </IconButton>
                        </span>
                      </Tooltip>
                      <Tooltip title={canDelete ? 'Delete' : 'Requires resources:delete permission'}>
                        <span>
                          <IconButton aria-label="Delete resource" size="small" onClick={() => { setDeleteTarget(resource); }} disabled={!canDelete}>
                            <DeleteIcon fontSize="small" />
                          </IconButton>
                        </span>
                      </Tooltip>
                    </TableCell>
                  </TableRow>
                ))
            ) : error ? null : (
              <TableRow>
                <TableCell colSpan={5}>
                  <EmptyState
                    dense
                    icon={<FolderIcon />}
                    title="No resources yet"
                    description="Create a resource to share files or libraries with your channel scripts."
                  />
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </TableContainer>

      <Dialog open={dialogOpen} onClose={() => { if (!saving) handleRequestClose(); }} maxWidth="md" fullWidth>
        <DialogTitle>{editing ? 'Edit Resource' : 'Create Resource'}</DialogTitle>
        <DialogContent inert={saving}>
          {dialogError && <Alert severity="error" sx={{ mb: 2 }}>{dialogError}</Alert>}
          <TextField
            autoFocus
            margin="dense"
            label="Name"
            fullWidth
            value={form.name}
            onChange={(e) => { setForm({ ...form, name: e.target.value }); }}
          />
          <TextField
            margin="dense"
            label="Description"
            fullWidth
            value={form.description}
            onChange={(e) => { setForm({ ...form, description: e.target.value }); }}
          />
          <TextField
            margin="dense"
            label="MIME Type"
            fullWidth
            value={form.mimeType}
            onChange={(e) => { setForm({ ...form, mimeType: e.target.value }); }}
          />
          {detailError ? (
            <ErrorState
              title={contentUnread ? "Couldn't load the content" : "Couldn't check for newer content"}
              error={detailError}
              onRetry={() => void readDetail()}
              sx={{ mt: 1 }}
            />
          ) : null}
          {contentUnread && detailError ? null : (
            <TextField
              margin="dense"
              label="Content"
              fullWidth
              multiline
              rows={12}
              value={typedContent ?? storedContent}
              onChange={(e) => { typeContent(e.target.value); }}
              helperText={mixesLineEnds(storedContent) ? MIXED_LINE_ENDS_NOTE : undefined}
              disabled={contentUnread}
              placeholder={contentUnread ? 'Loading content...' : ''}
              sx={{ fontFamily: FONT_FAMILY_MONO }}
            />
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={handleRequestClose} disabled={saving}>Cancel</Button>
          <Button
            onClick={handleSave}
            variant="contained"
            disabled={!form.name.trim() || !canWrite || saving || (editing !== null && !dirty)}
          >
            {editing ? 'Update' : 'Create'}
          </Button>
        </DialogActions>
      </Dialog>

      <ConfirmDialog
        open={confirmDiscardOpen}
        title="Unsaved Changes"
        message="You have unsaved changes to this resource. Discard them?"
        confirmLabel="Discard"
        cancelLabel="Keep Editing"
        severity="warning"
        onConfirm={() => { setConfirmDiscardOpen(false); handleClose(); }}
        onCancel={() => { setConfirmDiscardOpen(false); }}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete Resource"
        message={`Delete resource "${deleteTarget?.name ?? ''}"? This cannot be undone.`}
        confirmLabel="Delete"
        severity="error"
        isPending={deleteResource.isPending}
        onConfirm={handleConfirmDelete}
        onCancel={() => { setDeleteTarget(null); }}
      />
    </Box>
  );
}
