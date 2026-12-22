import { lazy, Suspense, useState, useMemo, useCallback, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Skeleton from '@mui/material/Skeleton';
import Button from '@mui/material/Button';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Tooltip from '@mui/material/Tooltip';
import ViewListIcon from '@mui/icons-material/ViewList';
import AccountTreeIcon from '@mui/icons-material/AccountTree';
import CreateNewFolderIcon from '@mui/icons-material/CreateNewFolder';
import AddIcon from '@mui/icons-material/Add';
import UploadIcon from '@mui/icons-material/Upload';
import { PageHeader } from '../components/common/PageHeader.js';
import { NewChannelDialog } from '../components/channels/NewChannelDialog.js';
import { ImportDialog } from '../components/channels/ImportDialog.js';
import { ExportButton } from '../components/channels/ExportButton.js';
import { usePermissions } from '../hooks/use-permissions.js';
import { PERMISSION } from '../lib/permissions.js';
import { ErrorState } from '../components/common/states/ErrorState.js';
import { useQueryClient } from '@tanstack/react-query';
import { useAllChannelStatistics, STATS_KEYS, type ChannelStatisticsSummary } from '../hooks/use-statistics.js';
import { useAllDeploymentStatuses, DEPLOYMENT_KEYS, type ChannelStatus } from '../hooks/use-deployment.js';
import { useTags, useTagAssignments, type TagSummary, type TagAssignment } from '../hooks/use-tags.js';
import { useKnownGroups } from '../hooks/use-known-groups.js';
import { SOCKET_EVENT } from '@galvanigraph/core-models';
import { useSocketEvent, useSocketRoom, useThrottledSocketEvent } from '../hooks/use-socket.js';
import { SummaryCards } from '../components/dashboard/SummaryCards.js';
import { NeedsAttention } from '../components/dashboard/NeedsAttention.js';
import { ChannelStatusTable } from '../components/dashboard/ChannelStatusTable.js';
import { TagFilter } from '../components/dashboard/TagFilter.js';
import { GroupedChannelTable } from '../components/dashboard/GroupedChannelTable.js';
import { BulkActionsToolbar } from '../components/dashboard/BulkActionsToolbar.js';
// The dialog's message editor is Monaco (several MB). The dashboard is the first
// page after sign-in, so the dialog loads only when someone opens it.
const SendMessageDialog = lazy(async () => ({ default: (await import('../components/common/SendMessageDialog.js')).SendMessageDialog }));
import { CreateGroupDialog } from '../components/dashboard/CreateGroupDialog.js';
import { ColumnsButton } from '../components/dashboard/ColumnsButton.js';
import { useChannelSelection } from '../hooks/use-channel-selection.js';
import { useChannelCrud } from '../hooks/use-channel-crud.js';
import { useDashboardColumns } from '../hooks/use-dashboard-columns.js';

const EMPTY_STATS: readonly ChannelStatisticsSummary[] = [];
const EMPTY_STATUSES: readonly ChannelStatus[] = [];
const EMPTY_TAGS: readonly TagSummary[] = [];
const EMPTY_ASSIGNMENTS: readonly TagAssignment[] = [];

type ViewMode = 'flat' | 'grouped';

export function DashboardPage(): ReactNode {
  const queryClient = useQueryClient();
  const statsQuery = useAllChannelStatistics();
  const deployQuery = useAllDeploymentStatuses();
  const tagsQuery = useTags();
  const assignmentsQuery = useTagAssignments();
  const knownGroups = useKnownGroups();

  const [selectedTagIds, setSelectedTagIds] = useState<readonly string[]>([]);
  const [viewMode, setViewMode] = useState<ViewMode>('grouped');
  const [sendMessageTarget, setSendMessageTarget] = useState<{ id: string; name: string } | null>(null);
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [newChannelOpen, setNewChannelOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const selection = useChannelSelection();
  const crud = useChannelCrud();
  const columns = useDashboardColumns();
  const { has, hasEverywhere } = usePermissions();
  const canWrite = has(PERMISSION.CHANNELS_WRITE);

  const statistics = statsQuery.data ?? EMPTY_STATS;
  const deploymentStatuses = deployQuery.data ?? EMPTY_STATUSES;
  const tags = tagsQuery.data ?? EMPTY_TAGS;
  const assignments = assignmentsQuery.data ?? EMPTY_ASSIGNMENTS;

  useSocketRoom('join:dashboard', 'leave:dashboard');

  const handleChannelState = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: DEPLOYMENT_KEYS.all });
  }, [queryClient]);

  useSocketEvent('channel:state', handleChannelState);

  const handleStatsUpdate = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: STATS_KEYS.all });
  }, [queryClient]);

  useThrottledSocketEvent(SOCKET_EVENT.STATS_UPDATE, handleStatsUpdate);

  const tagsByChannel = useMemo(() => {
    const tagMap = new Map(tags.map((t) => [t.id, t]));
    const byChannel = new Map<string, TagSummary[]>();
    for (const a of assignments) {
      const tag = tagMap.get(a.tagId);
      if (!tag) continue;
      const list = byChannel.get(a.channelId);
      if (list) list.push(tag);
      else byChannel.set(a.channelId, [tag]);
    }
    return byChannel;
  }, [tags, assignments]);

  const filteredStatistics = useMemo(() => {
    if (selectedTagIds.length === 0) return statistics;

    const selectedSet = new Set(selectedTagIds);
    const channelIdsWithSelectedTags = new Set<string>();
    for (const a of assignments) {
      if (selectedSet.has(a.tagId)) {
        channelIdsWithSelectedTags.add(a.channelId);
      }
    }

    return statistics.filter((s) => channelIdsWithSelectedTags.has(s.channelId));
  }, [statistics, assignments, selectedTagIds]);

  const { deployedCount, stoppedCount, erroredCount } = useMemo(() => {
    const deployMap = new Map<string, string>();
    for (const s of deploymentStatuses) {
      deployMap.set(s.channelId, s.state);
    }

    let deployed = 0;
    let stopped = 0;
    let errored = 0;

    for (const stat of filteredStatistics) {
      const state = deployMap.get(stat.channelId);
      if (state === 'STARTED' || state === 'PAUSED') deployed++;
      if (state === 'STOPPED') stopped++;
      if (stat.errored > 0) errored++;
    }

    return { deployedCount: deployed, stoppedCount: stopped, erroredCount: errored };
  }, [filteredStatistics, deploymentStatuses]);

  const handleSendMessage = useCallback((channelId: string, channelName: string): void => {
    setSendMessageTarget({ id: channelId, name: channelName });
  }, []);

  const isLoading = statsQuery.isLoading || deployQuery.isLoading;
  const error = statsQuery.error ?? deployQuery.error;
  // The list of tags needs settings:read, which most readers of this page do not hold.
  const mayReadTags = has(PERMISSION.SETTINGS_READ);
  const tagsError = assignmentsQuery.error ?? (mayReadTags ? tagsQuery.error : null);

  return (
    <Box>
      <PageHeader
        title="Dashboard"
        description="Live channel health across the engine."
        isFetching={(statsQuery.isFetching || deployQuery.isFetching) && !isLoading}
        actions={
          <>
            <Tooltip title={canWrite ? '' : 'Requires channels:write permission'}>
              <span>
                <Button
                  size="small"
                  startIcon={<UploadIcon />}
                  onClick={() => { setImportOpen(true); }}
                  disabled={!canWrite}
                >
                  Import
                </Button>
              </span>
            </Tooltip>
            <ExportButton />
            <Tooltip title={canWrite ? '' : 'Requires channels:write permission'}>
              <span>
                <Button
                  variant="contained"
                  size="small"
                  startIcon={<AddIcon />}
                  onClick={() => { setNewChannelOpen(true); }}
                  disabled={!canWrite}
                >
                  New Channel
                </Button>
              </span>
            </Tooltip>
          </>
        }
      />

      {error && (
        <ErrorState
          title="Couldn't load dashboard data"
          error={error}
          onRetry={() => { void statsQuery.refetch(); void deployQuery.refetch(); }}
          sx={{ mb: 2 }}
        />
      )}

      {isLoading ? (
        <Box>
          <Box sx={{ display: 'flex', gap: 2, mb: 3, flexWrap: 'wrap' }}>
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} variant="rounded" height={92} sx={{ flex: '1 1 140px', minWidth: 132, borderRadius: 3 }} />
            ))}
          </Box>
          <Skeleton variant="rounded" height={320} sx={{ borderRadius: 3 }} />
        </Box>
      ) : !statsQuery.data || !deployQuery.data || (error && statistics.length === 0) ? null : (
        <>
          <NeedsAttention statistics={filteredStatistics} statuses={deploymentStatuses} />
          <SummaryCards
            statistics={filteredStatistics}
            deployedCount={deployedCount}
            stoppedCount={stoppedCount}
            erroredCount={erroredCount}
          />
          <Box sx={{ mb: 2, display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            <Box sx={{ flex: '1 1 260px', minWidth: 0 }}>
              {tagsQuery.data && assignmentsQuery.data ? (
                <TagFilter
                  tags={tags}
                  selectedTagIds={selectedTagIds}
                  onChangeTagIds={setSelectedTagIds}
                />
              ) : null}
            </Box>
            {hasEverywhere(PERMISSION.CHANNELS_WRITE) ? (
              <Button
                size="small"
                startIcon={<CreateNewFolderIcon />}
                onClick={() => { setCreateGroupOpen(true); }}
              >
                New Group
              </Button>
            ) : null}
            <ColumnsButton columns={columns} />
            <ToggleButtonGroup
              value={viewMode}
              exclusive
              onChange={(_, v: ViewMode | null) => { if (v) setViewMode(v); }}
              size="small"
            >
              <ToggleButton value="flat" aria-label="flat view">
                <ViewListIcon fontSize="small" />
              </ToggleButton>
              <ToggleButton value="grouped" aria-label="grouped view">
                <AccountTreeIcon fontSize="small" />
              </ToggleButton>
            </ToggleButtonGroup>
          </Box>
          {tagsError ? (
            <ErrorState
              title="Couldn't load the channels' tags"
              error={tagsError}
              onRetry={() => { void assignmentsQuery.refetch(); if (mayReadTags) void tagsQuery.refetch(); }}
              sx={{ mb: 2 }}
            />
          ) : null}
          {knownGroups.error ? (
            <ErrorState title="Couldn't load the channel groups" error={knownGroups.error} onRetry={knownGroups.retry} sx={{ mb: 2 }} />
          ) : null}
          {viewMode === 'grouped' ? (
            <GroupedChannelTable
              statistics={filteredStatistics}
              deploymentStatuses={deploymentStatuses}
              known={knownGroups.known}
              onRefreshGroups={knownGroups.retry}
              onSendMessage={handleSendMessage}
              tagsByChannel={tagsByChannel}
              visibleColumns={columns.visible}
              onClone={crud.onClone}
              onDelete={crud.onDelete}
              onExport={crud.onExport}
            />
          ) : (
            <ChannelStatusTable
              statistics={filteredStatistics}
              deploymentStatuses={deploymentStatuses}
              known={knownGroups.known}
              selectedIds={selection.selectedIds}
              onToggleSelect={selection.toggle}
              onSelectAll={(ids) => {
                if (selection.isAllSelected(ids)) selection.clearAll();
                else selection.selectAll(ids);
              }}
              isAllSelected={selection.isAllSelected(filteredStatistics.map((s) => s.channelId))}
              onSendMessage={handleSendMessage}
              tagsByChannel={tagsByChannel}
              visibleColumns={columns.visible}
              onClone={crud.onClone}
              onDelete={crud.onDelete}
              onExport={crud.onExport}
            />
          )}
        </>
      )}
      <BulkActionsToolbar selectedIds={selection.selectedIds} known={knownGroups.known} onClear={selection.clearAll} />
      {sendMessageTarget ? (
        <Suspense fallback={null}>
          <SendMessageDialog
            open
            onClose={() => { setSendMessageTarget(null); }}
            channelId={sendMessageTarget.id}
            channelName={sendMessageTarget.name}
          />
        </Suspense>
      ) : null}
      <CreateGroupDialog
        open={createGroupOpen}
        onClose={() => { setCreateGroupOpen(false); }}
      />
      <NewChannelDialog open={newChannelOpen} onClose={() => { setNewChannelOpen(false); }} />
      <ImportDialog open={importOpen} onClose={() => { setImportOpen(false); }} onSuccess={knownGroups.retry} />
      {crud.dialogs}
    </Box>
  );
}
