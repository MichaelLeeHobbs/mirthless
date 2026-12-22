import { useBeforeUnload } from '../hooks/use-beforeunload.js';
import { useState, useEffect, useCallback, useRef, type ReactNode } from 'react';
import { useNavigate, useBlocker } from 'react-router';
import { useForm, Controller } from 'react-hook-form';
import Box from '@mui/material/Box';
import Paper from '@mui/material/Paper';
import Typography from '@mui/material/Typography';
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import FormControlLabel from '@mui/material/FormControlLabel';
import Switch from '@mui/material/Switch';
import CircularProgress from '@mui/material/CircularProgress';
import Alert from '@mui/material/Alert';
import Skeleton from '@mui/material/Skeleton';
import Divider from '@mui/material/Divider';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogActions from '@mui/material/DialogActions';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import SaveIcon from '@mui/icons-material/Save';
import { useAddressId } from '../hooks/use-address-id.js';
import { useAlert, useCreateAlert, useUpdateAlert } from '../hooks/use-alerts.js';
import { TriggerSection, buildTriggerPayload, type TriggerFormValues } from '../components/alerts/TriggerSection.js';
import { ChannelsSection } from '../components/alerts/ChannelsSection.js';
import { ActionsSection, type ActionFormValues } from '../components/alerts/ActionsSection.js';
import { TemplatesSection, type TemplateFormValues } from '../components/alerts/TemplatesSection.js';
import { PageHeader } from '../components/common/PageHeader.js';
import { ErrorState } from '../components/common/states/ErrorState.js';

interface AlertFormData {
  name: string;
  description: string;
  enabled: boolean;
}

const DEFAULT_FORM: AlertFormData = {
  name: '',
  description: '',
  enabled: true,
};

const DEFAULT_TRIGGER: TriggerFormValues = {
  type: 'CHANNEL_ERROR',
  errorTypes: ['ANY'],
  regex: '',
  windowMinutes: 60,
};

const DEFAULT_TEMPLATES: TemplateFormValues = {
  subjectTemplate: '',
  bodyTemplate: '',
  reAlertIntervalMs: null,
  maxAlerts: null,
};

export function AlertEditorPage(): ReactNode {
  const id = useAddressId();
  return <AlertEditor key={id ?? 'new'} id={id} />;
}

function AlertEditor({ id }: { readonly id: string | undefined }): ReactNode {
  const navigate = useNavigate();
  const isEditMode = id !== undefined;

  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);

  /** Of the alert the form was filled from. */
  const [revision, setRevision] = useState(0);
  const [trigger, setTrigger] = useState<TriggerFormValues>(DEFAULT_TRIGGER);
  // null: every channel. The API says that with an empty list, which here means that none is chosen yet.
  const [channelIds, setChannelIds] = useState<readonly string[] | null>(null);
  const [actions, setActions] = useState<readonly ActionFormValues[]>([]);
  const [templates, setTemplates] = useState<TemplateFormValues>(DEFAULT_TEMPLATES);
  const [extraDirty, setExtraDirty] = useState(false);

  const { data: alert, isLoading, error: loadError, refetch } = useAlert(isEditMode ? id : null);
  const createAlert = useCreateAlert();
  const updateAlert = useUpdateAlert();
  const isSaving = createAlert.isPending || updateAlert.isPending;

  const {
    control,
    handleSubmit,
    reset,
    watch,
    formState: { errors, isDirty: formDirty },
  } = useForm<AlertFormData>({ defaultValues: DEFAULT_FORM });

  const isDirty = formDirty || extraDirty;
  const nameValue = watch('name');

  // Unsaved edits stay, with the revision they were made on: their save then gets the server's conflict instead of undoing
  // someone else's change unseen (D-441).
  useEffect(() => {
    if (alert && !isDirty && alert.revision >= revision) {
      reset({
        name: alert.name,
        description: alert.description ?? '',
        enabled: alert.enabled,
      });

      setTrigger({
        type: alert.trigger.type === 'NO_MESSAGES' ? 'NO_MESSAGES' : 'CHANNEL_ERROR',
        errorTypes: alert.trigger.errorTypes.length > 0 ? [...alert.trigger.errorTypes] : ['ANY'],
        regex: alert.trigger.regex ?? '',
        windowMinutes: alert.trigger.windowMinutes ?? DEFAULT_TRIGGER.windowMinutes,
      });

      setRevision(alert.revision);
      setChannelIds(alert.channelIds.length > 0 ? alert.channelIds : null);

      setActions(alert.actions.map((a) => ({
        type: a.actionType as 'EMAIL' | 'CHANNEL',
        recipients: [...a.recipients],
        channelId: a.properties && typeof a.properties === 'object' && 'channelId' in a.properties
          ? String(a.properties['channelId'])
          : '',
      })));

      setTemplates({
        subjectTemplate: alert.subjectTemplate ?? '',
        bodyTemplate: alert.bodyTemplate ?? '',
        reAlertIntervalMs: alert.reAlertIntervalMs,
        maxAlerts: alert.maxAlerts,
      });

      setExtraDirty(false);
    }
  }, [alert, isDirty, revision, reset]);

  const created = useRef(false);
  const blocker = useBlocker(() => isDirty && !created.current);
  useBeforeUnload(isDirty);

  // Asked while a save ran, the question is answered once the save worked.
  useEffect(() => {
    if (blocker.state === 'blocked' && !isDirty) blocker.proceed();
  }, [blocker, isDirty]);

  useEffect(() => {
    if (!saveSuccess) return;
    const timer = setTimeout(() => { setSaveSuccess(false); }, 3000);
    return () => { clearTimeout(timer); };
  }, [saveSuccess]);

  const handleTriggerChange = useCallback((updated: TriggerFormValues): void => {
    setTrigger(updated);
    setExtraDirty(true);
  }, []);

  const handleChannelIdsChange = useCallback((updated: readonly string[] | null): void => {
    setChannelIds(updated);
    setExtraDirty(true);
  }, []);

  const handleActionsChange = useCallback((updated: readonly ActionFormValues[]): void => {
    setActions(updated);
    setExtraDirty(true);
  }, []);

  const handleTemplatesChange = useCallback((updated: TemplateFormValues): void => {
    setTemplates(updated);
    setExtraDirty(true);
  }, []);

  const buildActionsPayload = (): Array<
    | { type: 'EMAIL'; recipients: string[] }
    | { type: 'CHANNEL'; channelId: string; recipients: string[] }
  > => {
    return actions.map((a) => {
      if (a.type === 'EMAIL') {
        return { type: 'EMAIL' as const, recipients: [...a.recipients] };
      }
      return {
        type: 'CHANNEL' as const,
        channelId: a.channelId,
        recipients: [...a.recipients],
      };
    });
  };

  const onSubmit = async (data: AlertFormData): Promise<void> => {
    setSaveError(null);
    setSaveSuccess(false);

    if (channelIds?.length === 0) {
      setSaveError('Choose the channels this alert watches, or set it to every channel.');
      return;
    }

    const triggerPayload = buildTriggerPayload(trigger);

    try {
      if (isEditMode) {
        const updated = await updateAlert.mutateAsync({
          id,
          input: {
            name: data.name,
            description: data.description,
            enabled: data.enabled,
            trigger: triggerPayload,
            channelIds: [...(channelIds ?? [])],
            actions: buildActionsPayload(),
            subjectTemplate: templates.subjectTemplate || null,
            bodyTemplate: templates.bodyTemplate || null,
            reAlertIntervalMs: templates.reAlertIntervalMs,
            maxAlerts: templates.maxAlerts,
            revision,
          },
        });
        setRevision(updated.revision);
        reset(data);
        setExtraDirty(false);
        setSaveSuccess(true);
      } else {
        const newAlert = await createAlert.mutateAsync({
          name: data.name,
          description: data.description,
          enabled: data.enabled,
          trigger: triggerPayload,
          channelIds: [...(channelIds ?? [])],
          actions: buildActionsPayload(),
          subjectTemplate: templates.subjectTemplate || null,
          bodyTemplate: templates.bodyTemplate || null,
          reAlertIntervalMs: templates.reAlertIntervalMs,
          maxAlerts: templates.maxAlerts,
        });
        created.current = true;
        navigate(`/alerts/${newAlert.id}`, { replace: true });
      }
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save alert');
    }
  };

  if (isEditMode && isLoading) {
    return (
      <Box>
        <Skeleton variant="text" width={300} height={48} sx={{ mb: 2 }} />
        <Skeleton variant="rectangular" height={400} />
      </Box>
    );
  }

  const failedRead = loadError
    ? <ErrorState title="Couldn't load the alert" error={loadError} onRetry={() => void refetch()} sx={{ mb: 2 }} />
    : null;

  if (isEditMode && !alert) {
    return (
      <Box>
        {failedRead}
        <Button startIcon={<ArrowBackIcon />} onClick={() => { navigate('/alerts'); }}>
          Back to Alerts
        </Button>
      </Box>
    );
  }

  const pageTitle = isEditMode ? (nameValue || 'Alert') : 'New Alert';

  return (
    <Box>
      <PageHeader
        title={pageTitle}
        description="Choose what triggers the alert, which channels it watches and who it notifies."
        actions={
          <Button
            variant="contained"
            startIcon={isSaving ? <CircularProgress size={16} /> : <SaveIcon />}
            disabled={isSaving || (!isDirty && isEditMode)}
            onClick={handleSubmit(onSubmit)}
          >
            {isEditMode ? 'Save' : 'Create'}
          </Button>
        }
      />

      {failedRead}
      {saveError ? (
        <Alert severity="error" sx={{ mb: 2 }} onClose={() => { setSaveError(null); }}>
          {saveError}
        </Alert>
      ) : null}
      {saveSuccess ? (
        <Alert severity="success" sx={{ mb: 2 }}>
          Alert saved successfully.
        </Alert>
      ) : null}

      {/* What was typed during a save would be lost with it: the form then takes what was sent as its saved state. */}
      <Paper sx={{ p: 3 }} inert={isSaving}>
        <Typography variant="h6" gutterBottom>General</Typography>
        <Controller
          name="name"
          control={control}
          rules={{ required: 'Name is required' }}
          render={({ field }) => (
            <TextField
              {...field}
              label="Name"
              fullWidth
              size="small"
              error={!!errors.name}
              helperText={errors.name?.message}
              sx={{ mb: 2 }}
            />
          )}
        />
        <Controller
          name="description"
          control={control}
          render={({ field }) => (
            <TextField
              {...field}
              label="Description"
              fullWidth
              size="small"
              multiline
              rows={2}
              sx={{ mb: 2 }}
            />
          )}
        />
        <Controller
          name="enabled"
          control={control}
          render={({ field }) => (
            <FormControlLabel
              control={<Switch checked={field.value} onChange={field.onChange} />}
              label="Enabled"
              sx={{ mb: 2 }}
            />
          )}
        />

        <Divider sx={{ my: 3 }} />
        <TriggerSection values={trigger} onChange={handleTriggerChange} />

        <Divider sx={{ my: 3 }} />
        <ChannelsSection channelIds={channelIds} onChange={handleChannelIdsChange} />

        <Divider sx={{ my: 3 }} />
        <ActionsSection actions={actions} onChange={handleActionsChange} />

        <Divider sx={{ my: 3 }} />
        <TemplatesSection values={templates} onChange={handleTemplatesChange} />
      </Paper>

      <Dialog open={blocker.state === 'blocked'}>
        <DialogTitle>Unsaved Changes</DialogTitle>
        <DialogContent>
          <DialogContentText>
            You have unsaved changes. Are you sure you want to leave this page?
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => { blocker.reset?.(); }}>Stay</Button>
          <Button color="error" onClick={() => { blocker.proceed?.(); }}>Leave</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
