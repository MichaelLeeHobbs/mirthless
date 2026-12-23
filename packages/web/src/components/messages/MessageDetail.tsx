import { useState, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Paper from '@mui/material/Paper';
import Button from '@mui/material/Button';
import Tabs from '@mui/material/Tabs';
import Tab from '@mui/material/Tab';
import Typography from '@mui/material/Typography';
import Chip from '@mui/material/Chip';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import CircularProgress from '@mui/material/CircularProgress';
import Accordion from '@mui/material/Accordion';
import AccordionSummary from '@mui/material/AccordionSummary';
import AccordionDetails from '@mui/material/AccordionDetails';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import DeleteIcon from '@mui/icons-material/Delete';
import ReplayIcon from '@mui/icons-material/Replay';
import { useMessageDetail, useDeleteMessage, type ConnectorDetail } from '../../hooks/use-messages.js';
import { useDeleteWarning } from '../../hooks/use-delete-warning.js';
import { useResendDestination } from '../../hooks/use-message-actions.js';
import { isHl7 } from '../../lib/hl7-view.js';
import { ContentViewer } from './ContentViewer.js';
import { FIRST_HL7_VIEW, Hl7Content } from './Hl7Content.js';
import { MessageLineage } from './MessageLineage.js';
import { ScriptLogView } from './ScriptLogView.js';
import { StageComparison, type ComparedStage } from './StageComparison.js';
import { ConfirmDialog } from '../common/ConfirmDialog.js';
import { missingOnChannel, useChannelPermissions } from '../../hooks/use-channel-permissions.js';
import { PERMISSION } from '../../lib/permissions.js';

interface MessageDetailProps {
  readonly channelId: string;
  readonly messageId: number;
  readonly channelDeleted: boolean;
  /** The channel's HL7 setting for hex escapes (D-392). */
  readonly codePoints?: boolean;
  readonly onOpenMessage: (messageId: number) => void;
}

const CONTENT_TABS = [
  { key: 'raw', label: 'Raw' },
  { key: 'transformed', label: 'Transformed' },
  { key: 'encoded', label: 'Encoded' },
  { key: 'sent', label: 'Sent' },
  { key: 'response', label: 'Response' },
  { key: 'responseError', label: 'Response Error' },
  { key: 'responseTransformed', label: 'Transformed Response' },
  { key: 'error', label: 'Error' },
  { key: 'processingError', label: 'Processing Error' },
  { key: 'scriptLog', label: 'Script Log' },
] as const;

type StageKey = typeof CONTENT_TABS[number]['key'];

/** The others say in our words what went wrong. */
const MESSAGE_STAGES: ReadonlySet<StageKey> = new Set(['raw', 'transformed', 'encoded', 'sent', 'response', 'responseTransformed']);

/** From another system than the channel's sender, so read without the sender's settings (DATA-HL7-13). */
const RESPONSE_STAGES: ReadonlySet<StageKey> = new Set(['response', 'responseTransformed']);

const MAP_KEYS = ['sourceMap', 'channelMap', 'connectorMap', 'responseMap', 'destinationMaps'] as const;

function connectorLabel({ connectorName, metaDataId }: ConnectorDetail): string {
  return connectorName ?? (metaDataId === 0 ? 'Source' : `Destination ${String(metaDataId)}`);
}

interface Stage extends ComparedStage {
  readonly id: string;
}

const stageId = ({ metaDataId }: ConnectorDetail, key: StageKey): string => `${String(metaDataId)} ${key}`;

/** What is stored of the message itself: the source's stages, then those of each destination. */
function messageStages(connectors: readonly ConnectorDetail[]): Stage[] {
  return connectors.flatMap((c) => CONTENT_TABS.flatMap(({ key, label }) => {
    const content = c.content[key];
    return content === undefined || !MESSAGE_STAGES.has(key) ? [] : [{ id: stageId(c, key), label: `${connectorLabel(c)}: ${label}`, content }];
  }));
}

interface CompareWithProps {
  /** The shown stage among them. */
  readonly stages: readonly Stage[];
  readonly shownId: string;
  readonly value: string;
  readonly onChange: (id: string) => void;
}

function CompareWith({ stages, shownId, value, onChange }: CompareWithProps): ReactNode {
  return (
    <TextField select size="small" label="Compare with" value={value} sx={{ minWidth: 220, maxWidth: '100%', mt: 1, mb: 1 }}
      onChange={(e) => { onChange(e.target.value); }}>
      <MenuItem value="">Nothing</MenuItem>
      {stages.filter((s) => s.id !== shownId).map((s) => <MenuItem key={s.id} value={s.id}>{s.label}</MenuItem>)}
    </TextField>
  );
}

interface ConnectorContentTabsProps {
  readonly connector: ConnectorDetail;
  readonly stages: readonly Stage[];
  /** This and `comparedId` are kept by the caller, so that they go along to the next message: this unmounts while it loads. */
  readonly chosen: StageKey | null;
  readonly onChoose: (stage: StageKey) => void;
  readonly comparedId: string;
  readonly onCompare: (id: string) => void;
  readonly showComparison: (before: Stage, after: Stage) => ReactNode;
  readonly showHl7: (content: string, stage: StageKey) => ReactNode;
}

function ConnectorContentTabs({ connector, stages, chosen, onChoose, comparedId, onCompare, showComparison, showHl7 }: ConnectorContentTabsProps): ReactNode {
  const availableTabs = CONTENT_TABS.filter(t => connector.content[t.key] !== undefined);

  if (availableTabs.length === 0) {
    return (
      <Typography
        variant="body2"
        sx={{
          color: 'text.secondary',
          py: 2
        }}>No content stored for this connector.
              </Typography>
    );
  }

  const activeTab = availableTabs.find((t) => t.key === chosen) ?? availableTabs[0]!;
  const content = connector.content[activeTab.key] ?? '';
  const shownAt = stages.findIndex((s) => s.id === stageId(connector, activeTab.key));
  const comparedAt = stages.findIndex((s) => s.id === comparedId);
  const compares = shownAt >= 0 && comparedAt >= 0 && shownAt !== comparedAt;

  return (
    <Box>
      <Tabs
        value={activeTab.key}
        onChange={(_e, key: typeof activeTab.key) => { onChoose(key); }}
        variant="scrollable"
        scrollButtons="auto"
        sx={{ mb: 1, minHeight: 36, '& .MuiTab-root': { minHeight: 36, py: 0.5 } }}
      >
        {availableTabs.map((t) => (
          <Tab key={t.key} value={t.key} label={t.label} />
        ))}
      </Tabs>
      {shownAt >= 0 && stages.length > 1
        ? <CompareWith stages={stages} shownId={stages[shownAt]!.id} value={compares ? comparedId : ''} onChange={onCompare} />
        : null}
      {compares ? showComparison(stages[Math.min(shownAt, comparedAt)]!, stages[Math.max(shownAt, comparedAt)]!)
        : activeTab.key === 'scriptLog' ? <ScriptLogView content={content} />
          : MESSAGE_STAGES.has(activeTab.key) && isHl7(content) ? showHl7(content, activeTab.key) : <ContentViewer content={content} />}

      {MAP_KEYS.some(k => connector.content[k] !== undefined) && (
        <Accordion disableGutters sx={{ mt: 1 }}>
          <AccordionSummary expandIcon={<ExpandMoreIcon />}>
            <Typography variant="body2">Maps</Typography>
          </AccordionSummary>
          <AccordionDetails>
            {MAP_KEYS.filter(k => connector.content[k] !== undefined).map((k) => (
              <ContentViewer key={k} content={connector.content[k]!} label={k} />
            ))}
          </AccordionDetails>
        </Accordion>
      )}
    </Box>
  );
}

function resendTitle(mayResend: boolean | undefined, channelDeleted: boolean): string {
  if (channelDeleted) return 'The channel is deleted: its messages cannot be sent again';
  return mayResend === true
    ? 'Resend to this destination (queue-enabled destinations only; use Reprocess for others)'
    : missingOnChannel(PERMISSION.MESSAGES_REPROCESS, mayResend);
}

export function MessageDetailPanel({ channelId, messageId, channelDeleted, codePoints = false, onOpenMessage }: MessageDetailProps): ReactNode {
  const { data: detail, isLoading, error } = useMessageDetail(channelId, messageId);
  const deleteMutation = useDeleteMessage();
  const deleteWarning = useDeleteWarning(channelId);
  const resendMutation = useResendDestination();
  const [connectorTab, setConnectorTab] = useState(0);
  const [hl7View, setHl7View] = useState(FIRST_HL7_VIEW);
  const [chosenStage, setChosenStage] = useState<StageKey | null>(null);
  const [comparedId, setComparedId] = useState('');
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [resendTarget, setResendTarget] = useState<number | null>(null);
  const { may } = useChannelPermissions();
  const mayDelete = may(PERMISSION.MESSAGES_DELETE, channelId);
  const mayResend = may(PERMISSION.MESSAGES_REPROCESS, channelId);

  if (isLoading) {
    return (
      <Paper sx={{ p: 3, mt: 2, display: 'flex', justifyContent: 'center' }}>
        <CircularProgress size={24} />
      </Paper>
    );
  }

  if (error) {
    return (
      <Paper sx={{ p: 3, mt: 2 }}>
        <Typography color="error">Failed to load message: {error.message}</Typography>
      </Paper>
    );
  }

  if (!detail) return null;

  const connectors = detail.connectors;
  const activeConnector = connectors[connectorTab] ?? connectors[0];

  const handleConfirmDelete = (): void => {
    setConfirmDeleteOpen(false);
    deleteMutation.mutate({ channelId, messageId });
  };

  const handleConfirmResend = (): void => {
    if (resendTarget === null) return;
    setResendTarget(null);
    resendMutation.mutate({ channelId, messageId, metaDataId: resendTarget });
  };

  return (
    <Paper sx={{ p: 2, mt: 2 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
            Message #{String(messageId)}
          </Typography>
          <Chip
            label={detail.processed ? 'Processed' : 'Pending'}
            size="small"
            color={detail.processed ? 'success' : 'warning'}
            variant="outlined"
          />
          <Typography variant="body2" sx={{
            color: 'text.secondary'
          }}>
            {new Date(detail.receivedAt).toLocaleString()}
            {detail.processedAt ? ` (${String(new Date(detail.processedAt).getTime() - new Date(detail.receivedAt).getTime())}ms)` : ''}
          </Typography>
        </Box>
        <Tooltip title={mayDelete === true ? 'Delete message' : missingOnChannel(PERMISSION.MESSAGES_DELETE, mayDelete)}>
          <span>
            <IconButton
              size="small"
              color="error"
              aria-label="Delete message"
              onClick={() => { setConfirmDeleteOpen(true); }}
              disabled={deleteMutation.isPending || mayDelete !== true}
            >
              <DeleteIcon fontSize="small" />
            </IconButton>
          </span>
        </Tooltip>
      </Box>

      <MessageLineage lineage={detail.lineage} onOpen={onOpenMessage} />

      <ConfirmDialog
        open={confirmDeleteOpen}
        title="Delete Message"
        message={`Delete message #${String(messageId)}? ${deleteWarning}`}
        confirmLabel="Delete"
        severity="error"
        isPending={deleteMutation.isPending}
        onConfirm={handleConfirmDelete}
        onCancel={() => { setConfirmDeleteOpen(false); }}
      />

      {connectors.length > 1 && (
        <Tabs
          value={connectorTab < connectors.length ? connectorTab : 0}
          onChange={(_e, val: number) => setConnectorTab(val)}
          variant="scrollable"
          scrollButtons="auto"
          sx={{ mb: 1, borderBottom: 1, borderColor: 'divider' }}
        >
          {connectors.map((c) => (
            <Tab
              key={c.metaDataId}
              label={c.connectorName ?? (c.metaDataId === 0 ? 'Source' : `Dest ${String(c.metaDataId)}`)}
            />
          ))}
        </Tabs>
      )}

      {activeConnector && (
        <Box>
          <Box sx={{ display: 'flex', gap: 1, mb: 1, alignItems: 'center' }}>
            <Typography variant="body2" sx={{
              color: 'text.secondary'
            }}>
              {connectorLabel(activeConnector)}
            </Typography>
            <Chip label={activeConnector.status} size="small" variant="outlined" />
            {activeConnector.sendAttempts > 0 && (
              <Typography variant="body2" sx={{
                color: 'text.secondary'
              }}>
                {String(activeConnector.sendAttempts)} attempt{activeConnector.sendAttempts !== 1 ? 's' : ''}
              </Typography>
            )}
            <Box sx={{ flexGrow: 1 }} />
            {activeConnector.metaDataId > 0 && (
              <Tooltip title={resendTitle(mayResend, channelDeleted)}>
                <span>
                  <Button
                    size="small"
                    startIcon={<ReplayIcon />}
                    disabled={resendMutation.isPending || channelDeleted || mayResend !== true}
                    onClick={() => { setResendTarget(activeConnector.metaDataId); }}
                  >
                    Resend
                  </Button>
                </span>
              </Tooltip>
            )}
          </Box>
          <ConnectorContentTabs
            connector={activeConnector}
            stages={messageStages(connectors)}
            chosen={chosenStage}
            onChoose={setChosenStage}
            comparedId={comparedId}
            onCompare={setComparedId}
            showComparison={(before, after) => (
              <StageComparison before={before} after={after} view={hl7View} onViewChange={setHl7View} />
            )}
            showHl7={(content, stage) => (
              <Hl7Content content={content} view={hl7View} onViewChange={setHl7View} codePoints={codePoints && !RESPONSE_STAGES.has(stage)} />
            )}
          />
        </Box>
      )}

      <ConfirmDialog
        open={resendTarget !== null}
        title="Resend to Destination"
        message={`Resend message #${String(messageId)} to destination ${resendTarget !== null ? String(resendTarget) : ''}?`}
        confirmLabel="Resend"
        severity="warning"
        isPending={resendMutation.isPending}
        onConfirm={handleConfirmResend}
        onCancel={() => { setResendTarget(null); }}
      />
    </Paper>
  );
}
