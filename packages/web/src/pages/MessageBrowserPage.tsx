import { useState, useCallback, useEffect, useMemo, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Tooltip from '@mui/material/Tooltip';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import CircularProgress from '@mui/material/CircularProgress';
import ReplayIcon from '@mui/icons-material/Replay';
import DeleteIcon from '@mui/icons-material/Delete';
import DownloadIcon from '@mui/icons-material/Download';
import { useQueryClient } from '@tanstack/react-query';
import { useAddressId } from '../hooks/use-address-id.js';
import { useChannel, type ChannelDetail } from '../hooks/use-channels.js';
import { hl7OptionsSchema, SOCKET_EVENT } from '@galvanigraph/core-models';
import { useMessageSearch, MESSAGE_KEYS, type MessageSearchParams, type MessageSort } from '../hooks/use-messages.js';
import { useSettled } from '../hooks/use-settled.js';
import type { MessageFilters } from '../lib/message-filter-query.js';
import { useExistingPage } from '../hooks/use-existing-page.js';
import { useThrottledSocketEvent, useSocketRoom } from '../hooks/use-socket.js';
import { MessageSearchBar } from '../components/messages/MessageSearchBar.js';
import { MessageTable } from '../components/messages/MessageTable.js';
import { MessageDetailPanel } from '../components/messages/MessageDetail.js';
import { BulkMessageActionsToolbar } from '../components/messages/BulkMessageActionsToolbar.js';
import { ReprocessDialog } from '../components/messages/ReprocessDialog.js';
import { ReprocessJobPanel } from '../components/messages/ReprocessJobPanel.js';
import { useReprocessMessage, useBulkDeleteMessages } from '../hooks/use-message-actions.js';
import { useMessageExport, type ExportFormat } from '../hooks/use-message-export.js';
import { PageHeader } from '../components/common/PageHeader.js';
import { ErrorState } from '../components/common/states/ErrorState.js';
import { LoadingBlock } from '../components/common/states/LoadingState.js';
import { ConfirmDialog } from '../components/common/ConfirmDialog.js';
import { useNotification } from '../stores/notification.store.js';
import { missingOnChannel, UNKNOWN_MESSAGE_ACTIONS, useChannelPermissions } from '../hooks/use-channel-permissions.js';
import { sentDateTimeLocal } from '../lib/datetime-local.js';
import { PERMISSION } from '../lib/permissions.js';
import { useDeleteWarning } from '../hooks/use-delete-warning.js';
import { plural } from '../lib/format.js';
import { reprocessFilter, type ReprocessSelection } from '../lib/reprocess-job.js';

const SEARCH_DELAY_MS = 500;
const NEWEST_FIRST: MessageSort = { by: 'receivedAt', dir: 'desc' };

/** As a deploy reads it: only for an HL7 v2 channel. */
function hexCodePoints(channel: ChannelDetail | undefined): boolean {
  if (channel?.inboundDataType !== 'HL7V2') return false;
  const source = channel.transformers.find((t) => t.connectorId === null);
  const settings = hl7OptionsSchema.safeParse(source?.inboundProperties['hl7'] ?? {});
  return settings.success && settings.data.hexCodePoints;
}

export function MessageBrowserPage(): ReactNode {
  const channelId = useAddressId() ?? '';
  return <MessageBrowser key={channelId} channelId={channelId} />;
}

function MessageBrowser({ channelId }: { readonly channelId: string }): ReactNode {
  const queryClient = useQueryClient();
  const [searchParamsUrl] = useSearchParams();

  const { data: channel } = useChannel(channelId.length > 0 ? channelId : null);

  const initialStatus = searchParamsUrl.get('status');

  const [receivedFrom, setReceivedFrom] = useState('');
  const [receivedTo, setReceivedTo] = useState('');
  const [statuses, setStatuses] = useState<readonly string[]>(initialStatus ? [initialStatus] : []);
  const [metaDataId, setMetaDataId] = useState('');
  const [messageIdSearch, setMessageIdSearch] = useState('');
  const [contentSearch, setContentSearch] = useState('');
  const settledContentSearch = useSettled(contentSearch, SEARCH_DELAY_MS);
  const [metaData, setMetaData] = useState({ column: '', value: '' });
  const settledMetaData = useSettled(metaData, SEARCH_DELAY_MS);
  const [chosenSort, setSort] = useState<MessageSort>(NEWEST_FIRST);
  // A column can leave the channel while the page is open: then nothing on screen would show that it still filters or orders.
  const metaDataColumns = channel?.metadataColumns.map((c) => c.name) ?? [];
  const filterColumn = metaDataColumns.includes(metaData.column) ? metaData.column : '';
  const sort = typeof chosenSort.by === 'string' || metaDataColumns.includes(chosenSort.by.column) ? chosenSort : NEWEST_FIRST;
  const [limit, setLimit] = useState(25);
  const [offset, setOffset] = useState(0);
  const [selectedMessageId, setSelectedMessageId] = useState<number | null>(null);
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<number>>(new Set());
  const [confirmReprocessOpen, setConfirmReprocessOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [exportAnchor, setExportAnchor] = useState<HTMLElement | null>(null);
  const { notify } = useNotification();
  const { may, groupsError, retryGroups } = useChannelPermissions();
  // The same permissions the server checks on the reprocess and delete routes.
  const mayDelete = may(PERMISSION.MESSAGES_DELETE, channelId);
  const mayReprocess = may(PERMISSION.MESSAGES_REPROCESS, channelId);
  // A job goes by a search, so it needs both.
  const mayRead = may(PERMISSION.MESSAGES_READ, channelId);
  const mayRunJob = mayReprocess === true && mayRead !== true ? mayRead : mayReprocess;
  const [toReprocess, setToReprocess] = useState<{ readonly selection: ReprocessSelection; readonly selected: string } | null>(null);
  const reprocessMutation = useReprocessMessage();
  const bulkDeleteMutation = useBulkDeleteMessages();
  const deleteWarning = useDeleteWarning(channelId);
  const { exportMessages, isExporting, cut, clearCut } = useMessageExport();

  const handleReprocessConfirm = useCallback((): void => {
    if (selectedMessageId === null) return;
    setConfirmReprocessOpen(false);
    reprocessMutation.mutate({ channelId, messageId: selectedMessageId });
  }, [channelId, selectedMessageId, reprocessMutation]);

  const handleDeleteConfirm = useCallback((): void => {
    if (selectedMessageId === null) return;
    setConfirmDeleteOpen(false);
    bulkDeleteMutation.mutate({ channelId, messageIds: [selectedMessageId] }, { onSuccess: () => { setSelectedMessageId(null); } });
  }, [channelId, selectedMessageId, bulkDeleteMutation]);

  useSocketRoom('join:channel', 'leave:channel', channelId);

  // The list only (#231, D-306): refetching an open message's detail on every
  // event re-reads PHI content, so the detail can lag its row until its cache
  // goes stale (30 s) or it is reselected.
  const handleNewMessage = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: MESSAGE_KEYS.channelSearches(channelId) });
  }, [queryClient, channelId]);

  useThrottledSocketEvent(SOCKET_EVENT.MESSAGE_NEW, handleNewMessage, channelId);

  const fromIso = sentDateTimeLocal(receivedFrom);
  const toIso = sentDateTimeLocal(receivedTo);
  const filters: MessageFilters = {
    ...(statuses.length > 0 ? { status: statuses } : {}),
    ...(fromIso ? { receivedFrom: fromIso } : {}),
    ...(toIso ? { receivedTo: toIso } : {}),
    ...(metaDataId.length > 0 ? { metaDataId: Number(metaDataId) } : {}),
    ...(messageIdSearch.length > 0 ? { messageId: Number(messageIdSearch) } : {}),
    ...(settledContentSearch.length > 0 ? { contentSearch: settledContentSearch } : {}),
    ...(metaDataColumns.includes(settledMetaData.column) ? { metaDataColumn: settledMetaData.column, metaDataValue: settledMetaData.value } : {}),
  };
  const searchParams: MessageSearchParams = { ...filters, channelId, limit, offset, sort };

  const { data: searchResult, isLoading, error, refetch } = useMessageSearch(searchParams);
  useExistingPage(
    { page: offset / limit, pageSize: limit, total: searchResult?.total, queryKey: MESSAGE_KEYS.search(channelId, searchParams) },
    (page) => { setOffset(page * limit); },
  );
  const channelDeleted = searchResult?.channelDeleted ?? false;
  const total = searchResult?.total ?? 0;
  const isSettled = contentSearch === settledContentSearch && metaData === settledMetaData;
  const reprocessMatching = (): void => {
    const filter = reprocessFilter(filters);
    setToReprocess({ selection: { filter }, selected: Object.keys(filter).length === 0 ? `All messages of this channel: ${plural(total, 'message')} now.` : `The messages that match the filters of the page: ${plural(total, 'message')} now.` });
  };

  const handlePageChange = useCallback((newOffset: number) => {
    setOffset(newOffset);
    setSelectedMessageId(null);
  }, []);

  const handleLimitChange = useCallback((newLimit: number) => {
    setLimit(newLimit);
    setOffset(0);
    setSelectedMessageId(null);
  }, []);

  const handleSelect = useCallback((messageId: number) => {
    setSelectedMessageId((prev) => (prev === messageId ? null : messageId));
  }, []);

  const items = useMemo(() => searchResult?.items ?? [], [searchResult]);

  const handleToggleChecked = useCallback((messageId: number) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  }, []);

  const handleToggleCheckedAll = useCallback(() => {
    setCheckedIds((prev) => {
      const allChecked = items.length > 0 && items.every((m) => prev.has(m.messageId));
      if (allChecked) return new Set();
      return new Set(items.map((m) => m.messageId));
    });
  }, [items]);

  const clearChecked = useCallback(() => { setCheckedIds(new Set()); }, []);

  // Choosing a format asks for the reason first (D-312); the export runs on confirm.
  const [pendingExport, setPendingExport] = useState<ExportFormat | null>(null);
  const chooseExport = useCallback((format: ExportFormat) => {
    setExportAnchor(null);
    setPendingExport(format);
  }, []);

  const handleExport = (format: ExportFormat, reason: string): void => {
    setPendingExport(null);
    void exportMessages({
      channelId,
      channelName: channel?.name ?? 'channel',
      format,
      reason,
      filters,
    }).catch(() => { notify('Failed to export messages', 'error'); });
  };

  useEffect(() => {
    setOffset(0);
    setCheckedIds(new Set());
  }, [statuses, receivedFrom, receivedTo, metaDataId, messageIdSearch, settledContentSearch, settledMetaData, chosenSort]);

  return (
    <Box>
      <ConfirmDialog
        open={pendingExport !== null}
        title="Export messages"
        message="The export holds message metadata, and content when it is included. It is recorded in the audit log with your reason and every exported message id, and the file names that record."
        confirmLabel="Export"
        severity="info"
        reasonLabel="Reason for this export"
        isPending={isExporting}
        onConfirm={(reason) => { if (pendingExport !== null) handleExport(pendingExport, reason ?? ''); }}
        onCancel={() => { setPendingExport(null); }}
      />
      <PageHeader
        title={channel ? `${channel.name} messages` : 'Messages'}
        description="Search, inspect, reprocess and export what this channel received."
        actions={<>
        <Tooltip title={channelDeleted ? '' : missingOnChannel(PERMISSION.MESSAGES_REPROCESS, mayRunJob)}>
          <span>
            <Button variant="outlined" startIcon={<ReplayIcon />} disabled={channelDeleted || mayRunJob !== true || total === 0 || !isSettled} onClick={reprocessMatching}>
              Reprocess matching
            </Button>
          </span>
        </Tooltip>
        <Button
          variant="outlined"
          startIcon={isExporting ? <CircularProgress size={16} /> : <DownloadIcon />}
          disabled={isExporting}
          aria-haspopup="menu"
          onClick={(e) => { setExportAnchor(e.currentTarget); }}
        >
          Export
        </Button>
        <Menu
          open={exportAnchor !== null}
          anchorEl={exportAnchor}
          onClose={() => { setExportAnchor(null); }}
        >
          <MenuItem onClick={() => { chooseExport('csv'); }}>Export as CSV</MenuItem>
          <MenuItem onClick={() => { chooseExport('json'); }}>Export as JSON</MenuItem>
        </Menu>
        {selectedMessageId !== null ? (
          <>
            <Tooltip title={channelDeleted ? '' : missingOnChannel(PERMISSION.MESSAGES_REPROCESS, mayReprocess)}>
              <span>
                <Button
                  variant="outlined"
                  startIcon={<ReplayIcon />}
                  disabled={reprocessMutation.isPending || channelDeleted || mayReprocess !== true}
                  onClick={() => { setConfirmReprocessOpen(true); }}
                >
                  Reprocess
                </Button>
              </span>
            </Tooltip>
            <Tooltip title={missingOnChannel(PERMISSION.MESSAGES_DELETE, mayDelete)}>
              <span>
                <Button
                  variant="outlined"
                  color="error"
                  startIcon={<DeleteIcon />}
                  disabled={bulkDeleteMutation.isPending || mayDelete !== true}
                  onClick={() => { setConfirmDeleteOpen(true); }}
                >
                  Delete
                </Button>
              </span>
            </Tooltip>
          </>
        ) : null}
        </>}
      />

      {channelDeleted ? (
        <Alert severity="info" sx={{ mb: 2 }}>This channel is deleted. Its messages are kept; they cannot be reprocessed or sent again.</Alert>
      ) : null}

      {cut !== null ? <Alert severity="warning" onClose={clearCut} sx={{ mb: 2 }}>{cut}</Alert> : null}

      {groupsError && (mayDelete === undefined || mayReprocess === undefined) ? (
        <ErrorState title={UNKNOWN_MESSAGE_ACTIONS} error={groupsError} onRetry={retryGroups} sx={{ mb: 2 }} />
      ) : null}

      <ReprocessJobPanel channelId={channelId} enabled={mayRunJob === true && !channelDeleted} destinations={channel?.destinations ?? []} onOpenMessage={setSelectedMessageId} />
      {toReprocess !== null ? (
        <ReprocessDialog
          channelId={channelId}
          selection={toReprocess.selection}
          selected={toReprocess.selected}
          destinations={channel?.destinations ?? []}
          onClose={() => { setToReprocess(null); }}
          onStarted={() => { setToReprocess(null); clearChecked(); }}
        />
      ) : null}

      <MessageSearchBar
        receivedFrom={receivedFrom}
        receivedTo={receivedTo}
        statuses={statuses}
        metaDataId={metaDataId}
        messageId={messageIdSearch}
        contentSearch={contentSearch}
        contentEncrypted={channel?.encryptData ?? false}
        connectors={channel?.destinations ?? []}
        onReceivedFromChange={setReceivedFrom}
        onReceivedToChange={setReceivedTo}
        onStatusesChange={setStatuses}
        onMetaDataIdChange={setMetaDataId}
        onMessageIdChange={setMessageIdSearch}
        onContentSearchChange={setContentSearch}
        metaDataColumns={metaDataColumns}
        metaDataColumn={filterColumn}
        metaDataValue={metaData.value}
        onMetaDataColumnChange={(column) => { setMetaData({ column, value: '' }); }}
        onMetaDataValueChange={(value) => { setMetaData((now) => ({ ...now, value })); }}
      />

      {error && (
        <ErrorState
          title="Couldn't search messages"
          error={error}
          onRetry={() => void refetch()}
          sx={{ mb: 2 }}
        />
      )}

      {isLoading ? (
        <LoadingBlock label="Loading messages" py={4} />
      ) : error && !searchResult?.items.length ? null : (
        <MessageTable
          items={searchResult?.items ?? []}
          metaDataColumns={metaDataColumns}
          sort={sort}
          onSortChange={setSort}
          total={searchResult?.total ?? 0}
          limit={searchResult?.limit ?? limit}
          offset={searchResult?.offset ?? offset}
          selectedId={selectedMessageId}
          onSelect={handleSelect}
          onPageChange={handlePageChange}
          onLimitChange={handleLimitChange}
          checkedIds={checkedIds}
          onToggleChecked={handleToggleChecked}
          onToggleCheckedAll={handleToggleCheckedAll}
        />
      )}

      {selectedMessageId !== null && (
        <MessageDetailPanel channelId={channelId} messageId={selectedMessageId} channelDeleted={channelDeleted} codePoints={hexCodePoints(channel)} onOpenMessage={setSelectedMessageId} />
      )}

      <BulkMessageActionsToolbar
        channelId={channelId}
        selectedIds={checkedIds}
        channelDeleted={channelDeleted}
        mayReprocess={mayRunJob}
        onReprocess={() => { setToReprocess({ selection: { messageIds: [...checkedIds] }, selected: `${plural(checkedIds.size, 'selected message')}.` }); }}
        onClear={clearChecked}
      />

      <ConfirmDialog
        open={confirmReprocessOpen}
        title="Reprocess Message"
        message={`Re-inject message #${selectedMessageId !== null ? String(selectedMessageId) : ''} into this channel's pipeline?`}
        confirmLabel="Reprocess"
        severity="warning"
        isPending={reprocessMutation.isPending}
        onConfirm={handleReprocessConfirm}
        onCancel={() => { setConfirmReprocessOpen(false); }}
      />

      <ConfirmDialog
        open={confirmDeleteOpen}
        title="Delete Message"
        message={`Delete message #${selectedMessageId !== null ? String(selectedMessageId) : ''}? ${deleteWarning}`}
        confirmLabel="Delete"
        severity="error"
        isPending={bulkDeleteMutation.isPending}
        onConfirm={handleDeleteConfirm}
        onCancel={() => { setConfirmDeleteOpen(false); }}
      />
    </Box>
  );
}
