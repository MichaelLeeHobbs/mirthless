import { useLeaveQuestion } from '../hooks/use-leave-question.js';
import { useState, useCallback, useEffect, useRef, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Paper from '@mui/material/Paper';
import Typography from '@mui/material/Typography';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import TextField from '@mui/material/TextField';
import AddIcon from '@mui/icons-material/Add';
import CreateNewFolderIcon from '@mui/icons-material/CreateNewFolder';
import { LibraryTree } from '../components/code-templates/LibraryTree.js';
import { TemplateEditor } from '../components/code-templates/TemplateEditor.js';
import { LibraryLinksField } from '../components/code-templates/LibraryLinksField.js';
import { ConfirmDialog } from '../components/common/ConfirmDialog.js';
import { useNotification } from '../stores/notification.store.js';
import { PageHeader } from '../components/common/PageHeader.js';
import { ErrorState } from '../components/common/states/ErrorState.js';
import { LoadingBlock } from '../components/common/states/LoadingState.js';
import {
  useCodeTemplateLibraries,
  useCodeTemplates,
  useCreateLibrary,
  useUpdateLibrary,
  useDeleteLibrary,
  useCreateTemplate,
  useUpdateTemplate,
  useDeleteTemplate,
} from '../hooks/use-code-templates.js';
import type { CodeTemplateLibrary, CodeTemplateDetail } from '../api/client.js';
import { usePermissions } from '../hooks/use-permissions.js';
import { PERMISSION } from '../lib/permissions.js';

type DialogMode = 'create-library' | 'edit-library' | 'create-template' | null;

interface ConfirmState {
  readonly open: boolean;
  readonly title: string;
  readonly message: string;
  readonly onConfirm: () => void;
}

const CLOSED_CONFIRM: ConfirmState = { open: false, title: '', message: '', onConfirm: () => {} };

/** Compares only the links the editor can see. */
function linksChanged(lib: CodeTemplateLibrary, links: readonly string[] | null | undefined): boolean {
  const before = lib.channelIds ?? null;
  const after = links ?? null;
  if (before === null || after === null) return before !== after;
  return before.length !== after.length || before.some((id) => !after.includes(id));
}

export function CodeTemplatePage(): ReactNode {
  const {
    data: libraries = [],
    isLoading: libLoading,
    isFetching: libFetching,
    error: libError,
    refetch: refetchLibraries,
  } = useCodeTemplateLibraries();
  const {
    data: templates = [],
    isLoading: tmplLoading,
    isFetching: tmplFetching,
    error: tmplError,
    refetch: refetchTemplates,
  } = useCodeTemplates();
  const loadError = libError ?? tmplError;

  const createLibrary = useCreateLibrary();
  const updateLibrary = useUpdateLibrary();
  const deleteLibrary = useDeleteLibrary();
  const createTemplate = useCreateTemplate();
  const updateTemplate = useUpdateTemplate();
  const deleteTemplate = useDeleteTemplate();
  const { has } = usePermissions();
  const canWrite = has(PERMISSION.CODE_TEMPLATES_WRITE);
  const canDelete = has(PERMISSION.CODE_TEMPLATES_DELETE);

  const { notify } = useNotification();

  const [selectedTemplate, setSelectedTemplate] = useState<CodeTemplateDetail | null>(null);
  const [dialogMode, setDialogMode] = useState<DialogMode>(null);
  const [editingLibrary, setEditingLibrary] = useState<CodeTemplateLibrary | null>(null);
  const [dialogName, setDialogName] = useState('');
  const [dialogDescription, setDialogDescription] = useState('');
  // undefined: a new library's links left to the server's default; null: every channel.
  const [dialogLinks, setDialogLinks] = useState<readonly string[] | null | undefined>(undefined);
  const [confirm, setConfirm] = useState<ConfirmState>(CLOSED_CONFIRM);
  const [editorDirty, setEditorDirty] = useState(false);
  // For a request that ends after more was typed.
  const editorDirtyRef = useRef(false);
  // undefined = no pending in-page switch; a value = switch target once confirmed.
  const [pendingSwitch, setPendingSwitch] = useState<CodeTemplateDetail | null | undefined>(undefined);

  const handleDirtyChange = useCallback((dirty: boolean): void => {
    editorDirtyRef.current = dirty;
    setEditorDirty(dirty);
  }, []);

  const requestSelectTemplate = useCallback((next: CodeTemplateDetail | null): void => {
    setSelectedTemplate((current) => {
      if (current && current.id !== next?.id && editorDirtyRef.current) {
        setPendingSwitch(next);
        return current;
      }
      return next;
    });
  }, []);

  /** The open one only if it is gone: another may have been opened while the delete ran. */
  const closeTemplates = (isGone: (template: CodeTemplateDetail) => boolean): void => {
    setSelectedTemplate((current) => (current && isGone(current) ? null : current));
    setPendingSwitch((next) => (next && isGone(next) ? undefined : next));
  };

  const handleDeselectTemplate = useCallback((): void => {
    requestSelectTemplate(null);
  }, [requestSelectTemplate]);

  const question = useLeaveQuestion(editorDirty);
  const unsavedOpen = pendingSwitch !== undefined || question.asked;

  // Also when a save that was running has worked: then nothing is left to ask about.
  useEffect(() => {
    if (editorDirty || pendingSwitch === undefined) return;
    setSelectedTemplate(pendingSwitch);
    setPendingSwitch(undefined);
  }, [editorDirty, pendingSwitch]);

  const handleUnsavedConfirm = (): void => {
    if (pendingSwitch !== undefined) handleDirtyChange(false);
    question.leave();
  };

  const handleUnsavedCancel = (): void => {
    question.stay();
    setPendingSwitch(undefined);
  };

  const handleCreateLibrary = async (): Promise<void> => {
    try {
      await createLibrary.mutateAsync({
        name: dialogName, description: dialogDescription,
        ...(dialogLinks === undefined ? {} : { channelIds: dialogLinks === null ? null : [...dialogLinks] }),
      });
      setDialogMode(null);
      setDialogName('');
      setDialogDescription('');
      notify('Library created', 'success');
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Failed to create library', 'error');
    }
  };

  const handleEditLibrary = async (): Promise<void> => {
    if (!editingLibrary) return;
    try {
      await updateLibrary.mutateAsync({
        id: editingLibrary.id,
        input: {
          name: dialogName, description: dialogDescription, revision: editingLibrary.revision,
          // Sent only when changed, so links outside the editor's access are never dropped.
          ...(linksChanged(editingLibrary, dialogLinks) ? { channelIds: dialogLinks === null || dialogLinks === undefined ? null : [...dialogLinks] } : {}),
        },
      });
      setDialogMode(null);
      setEditingLibrary(null);
      notify('Library updated', 'success');
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Failed to update library', 'error');
    }
  };

  const handleDeleteLibrary = (lib: CodeTemplateLibrary): void => {
    setConfirm({
      open: true,
      title: 'Delete Library',
      message: `Delete library "${lib.name}" and all its templates?`,
      onConfirm: () => {
        setConfirm(CLOSED_CONFIRM);
        void (async () => {
          try {
            await deleteLibrary.mutateAsync(lib.id);
            closeTemplates((t) => t.libraryId === lib.id);
            notify('Library deleted', 'success');
          } catch (e) {
            notify(e instanceof Error ? e.message : 'Failed to delete library', 'error');
          }
        })();
      },
    });
  };

  const handleCreateTemplate = async (libraryId: string): Promise<void> => {
    try {
      const result = await createTemplate.mutateAsync({
        libraryId,
        name: 'New Template',
        description: '',
        type: 'FUNCTION',
        language: 'JAVASCRIPT',
        code: '// Enter your code here\n',
        contexts: [],
      });
      requestSelectTemplate(result);
      notify('Template created', 'success');
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Failed to create template', 'error');
    }
  };

  const handleSaveTemplate = async (updates: {
    name: string;
    description: string;
    type: string;
    language: string;
    code: string;
    contexts: readonly string[];
    revision: number;
  }): Promise<void> => {
    if (!selectedTemplate) return;
    try {
      const result = await updateTemplate.mutateAsync({
        id: selectedTemplate.id,
        input: {
          name: updates.name,
          description: updates.description,
          type: updates.type as 'FUNCTION' | 'CODE_BLOCK',
          language: updates.language as 'JAVASCRIPT' | 'TYPESCRIPT',
          code: updates.code,
          contexts: updates.contexts as Array<typeof import('@galvanigraph/core-models').CODE_TEMPLATE_CONTEXTS[number]>,
          revision: updates.revision,
        },
      });
      setSelectedTemplate((current) => (current?.id === result.id ? result : current));
      notify('Template saved', 'success');
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Failed to save template', 'error');
    }
  };

  const handleDeleteTemplate = (id: string): void => {
    setConfirm({
      open: true,
      title: 'Delete Template',
      message: 'Delete this template? This action cannot be undone.',
      onConfirm: () => {
        setConfirm(CLOSED_CONFIRM);
        void (async () => {
          try {
            await deleteTemplate.mutateAsync(id);
            closeTemplates((t) => t.id === id);
            notify('Template deleted', 'success');
          } catch (e) {
            notify(e instanceof Error ? e.message : 'Failed to delete template', 'error');
          }
        })();
      },
    });
  };

  const openEditLibraryDialog = (lib: CodeTemplateLibrary): void => {
    setEditingLibrary(lib);
    setDialogName(lib.name);
    setDialogDescription(lib.description ?? '');
    setDialogLinks(lib.channelIds ?? null);
    setDialogMode('edit-library');
  };

  const openCreateLibraryDialog = (): void => {
    setDialogName('');
    setDialogDescription('');
    setDialogLinks(undefined);
    setDialogMode('create-library');
  };

  const isLoading = libLoading || tmplLoading;
  const savingLibrary = createLibrary.isPending || updateLibrary.isPending;
  const closeLibraryDialog = (): void => { if (!savingLibrary) setDialogMode(null); };

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: 'calc(100vh - 100px)' }}>
      <PageHeader
        title="Code Templates"
        description="Reusable JavaScript functions and code blocks shared across channels, organized into libraries."
        isFetching={(libFetching || tmplFetching) && !isLoading}
        actions={canWrite ? (
          <>
            <Button
              variant="outlined"
              startIcon={<CreateNewFolderIcon />}
              onClick={openCreateLibraryDialog}
              size="small"
            >
              Library
            </Button>
            <Button
              variant="contained"
              startIcon={<AddIcon />}
              onClick={() => {
                const targetId = selectedTemplate?.libraryId ?? libraries[0]?.id;
                if (targetId) { void handleCreateTemplate(targetId); }
                else { notify('Create a library first', 'warning'); }
              }}
              disabled={libraries.length === 0}
              size="small"
            >
              Template
            </Button>
          </>
        ) : null}
      />

      {loadError ? (
        <ErrorState
          title="Couldn't load code templates"
          error={loadError}
          onRetry={() => { void refetchLibraries(); void refetchTemplates(); }}
          sx={{ mb: 2 }}
        />
      ) : null}

      <Box sx={{ display: 'flex', flexGrow: 1, gap: 2, minHeight: 0 }}>
        <Paper
          variant="outlined"
          sx={{
            width: 280,
            minWidth: 280,
            overflow: 'auto',
          }}
        >
          {isLoading ? (
            <LoadingBlock label="Loading templates" />
          ) : libError && libraries.length === 0 ? null : (
            <LibraryTree
              libraries={libraries}
              templates={templates}
              selectedTemplateId={selectedTemplate?.id ?? null}
              onSelectTemplate={requestSelectTemplate}
              onCreateTemplate={(id) => { void handleCreateTemplate(id); }}
              onEditLibrary={openEditLibraryDialog}
              onDeleteLibrary={handleDeleteLibrary}
              readOnly={!canWrite}
              canDelete={canDelete}
              templatesFailed={tmplError !== null}
            />
          )}
        </Paper>

        <Paper
          variant="outlined"
          sx={{
            flexGrow: 1,
            p: 2,
            overflow: 'auto',
            minWidth: 0,
          }}
        >
          {selectedTemplate ? (
            <TemplateEditor
              template={selectedTemplate}
              onSave={handleSaveTemplate}
              onDelete={handleDeleteTemplate}
              onClose={handleDeselectTemplate}
              saving={updateTemplate.isPending}
              readOnly={!canWrite}
              canDelete={canDelete}
              onDirtyChange={handleDirtyChange}
            />
          ) : (
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
              <Typography sx={{
                color: 'text.secondary'
              }}>
                Select a template from the library tree to edit it.
              </Typography>
            </Box>
          )}
        </Paper>
      </Box>

      <Dialog
        open={dialogMode === 'create-library' || dialogMode === 'edit-library'}
        onClose={closeLibraryDialog}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>
          {dialogMode === 'create-library' ? 'Create Library' : 'Edit Library'}
        </DialogTitle>
        <DialogContent inert={savingLibrary}>
          <TextField
            label="Name"
            value={dialogName}
            onChange={(e) => { setDialogName(e.target.value); }}
            fullWidth
            sx={{ mt: 1, mb: 2 }}
            autoFocus
          />
          <TextField
            label="Description"
            value={dialogDescription}
            onChange={(e) => { setDialogDescription(e.target.value); }}
            fullWidth
            multiline
            minRows={2}
          />
          <Box sx={{ mt: 2 }}>
            {dialogLinks === undefined && dialogMode === 'create-library' ? (
              <Typography variant="body2" color="text.secondary">
                Linked to every channel, or to your own channels if your access covers some groups only.{' '}
                <Button size="small" onClick={() => { setDialogLinks([]); }}>Choose channels</Button>
              </Typography>
            ) : (
              <LibraryLinksField
                value={dialogLinks ?? null}
                outsideScopeCount={dialogMode === 'edit-library' ? (editingLibrary?.outsideScopeCount ?? 0) : 0}
                onChange={setDialogLinks}
              />
            )}
          </Box>
        </DialogContent>
        <DialogActions>
          <Button onClick={closeLibraryDialog} disabled={savingLibrary}>Cancel</Button>
          <Button
            variant="contained"
            onClick={dialogMode === 'create-library' ? handleCreateLibrary : handleEditLibrary}
            disabled={!dialogName.trim() || savingLibrary}
          >
            {dialogMode === 'create-library' ? 'Create' : 'Save'}
          </Button>
        </DialogActions>
      </Dialog>

      <ConfirmDialog
        open={confirm.open}
        title={confirm.title}
        message={confirm.message}
        confirmLabel="Delete"
        severity="error"
        onConfirm={confirm.onConfirm}
        onCancel={() => { setConfirm(CLOSED_CONFIRM); }}
      />

      <ConfirmDialog
        open={unsavedOpen}
        title="Unsaved Changes"
        message="You have unsaved template changes. Discard them?"
        confirmLabel="Discard"
        cancelLabel="Keep Editing"
        severity="warning"
        onConfirm={handleUnsavedConfirm}
        onCancel={handleUnsavedCancel}
      />
    </Box>
  );
}
