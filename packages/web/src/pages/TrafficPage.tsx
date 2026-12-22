import { useState, useCallback, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import Box from '@mui/material/Box';
import Paper from '@mui/material/Paper';
import Tabs from '@mui/material/Tabs';
import Tab from '@mui/material/Tab';
import Badge from '@mui/material/Badge';
import TextField from '@mui/material/TextField';
import FormControl from '@mui/material/FormControl';
import InputLabel from '@mui/material/InputLabel';
import Select from '@mui/material/Select';
import MenuItem from '@mui/material/MenuItem';
import { MESSAGE_STATUS } from '@galvanigraph/core-models';
import { useCrossChannelSearch, SEARCH_KEYS, type CrossChannelFilters } from '../hooks/use-cross-channel-search.js';
import { useExistingPage } from '../hooks/use-existing-page.js';
import { useReprocessMessage } from '../hooks/use-message-actions.js';
import { PageHeader } from '../components/common/PageHeader.js';
import { ErrorState } from '../components/common/states/ErrorState.js';
import { TrafficSummary } from '../components/traffic/TrafficSummary.js';
import { MessageResultsTable } from '../components/traffic/MessageResultsTable.js';
import { useNotification } from '../stores/notification.store.js';
import { usePermissions } from '../hooks/use-permissions.js';
import { UNKNOWN_MESSAGE_ACTIONS, useChannelPermissions } from '../hooks/use-channel-permissions.js';
import { sentDateTimeLocal } from '../lib/datetime-local.js';
import { PERMISSION } from '../lib/permissions.js';

const STATUS_OPTIONS = Object.values(MESSAGE_STATUS);

export function TrafficPage(): ReactNode {
  const queryClient = useQueryClient();
  const { notify } = useNotification();
  const [tab, setTab] = useState(0);

  const [triageLimit, setTriageLimit] = useState(25);
  const [triageOffset, setTriageOffset] = useState(0);
  const triageFilters: CrossChannelFilters = { status: 'ERROR', limit: triageLimit, offset: triageOffset };
  const triage = useCrossChannelSearch(triageFilters);
  useExistingPage(
    { page: triageOffset / triageLimit, pageSize: triageLimit, total: triage.data?.total, queryKey: SEARCH_KEYS.search(triageFilters) },
    (page) => { setTriageOffset(page * triageLimit); },
  );

  const [status, setStatus] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [searchLimit, setSearchLimit] = useState(25);
  const [searchOffset, setSearchOffset] = useState(0);
  const fromIso = sentDateTimeLocal(dateFrom);
  const toIso = sentDateTimeLocal(dateTo);
  const searchFilters: CrossChannelFilters = {
    limit: searchLimit,
    offset: searchOffset,
    ...(status ? { status } : {}),
    ...(fromIso ? { dateFrom: fromIso } : {}),
    ...(toIso ? { dateTo: toIso } : {}),
  };
  const search = useCrossChannelSearch(searchFilters);
  useExistingPage(
    { page: searchOffset / searchLimit, pageSize: searchLimit, total: search.data?.total, queryKey: SEARCH_KEYS.search(searchFilters) },
    (page) => { setSearchOffset(page * searchLimit); },
  );

  const reprocess = useReprocessMessage();
  const [reprocessingKey, setReprocessingKey] = useState<string | null>(null);
  const { has } = usePermissions();
  // Gate on messages:reprocess, the permission the server's reprocess route checks.
  const canReprocess = has(PERMISSION.MESSAGES_REPROCESS);
  const { may, groupsError, retryGroups } = useChannelPermissions();
  const mayReprocess = (channelId: string): boolean | undefined => may(PERMISSION.MESSAGES_REPROCESS, channelId);
  const handleReprocess = useCallback(async (channelId: string, messageId: number): Promise<void> => {
    const key = `${channelId}-${String(messageId)}`;
    setReprocessingKey(key);
    try {
      await reprocess.mutateAsync({ channelId, messageId });
      notify(`Message ${String(messageId)} reprocessed`, 'success');
      await queryClient.invalidateQueries({ queryKey: SEARCH_KEYS.all });
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Reprocess failed', 'error');
    } finally {
      setReprocessingKey(null);
    }
  }, [reprocess, notify, queryClient]);

  const errorCount = triage.data?.total ?? 0;

  return (
    <Box>
      <PageHeader
        title="Traffic"
        description="Engine-wide message flow and error triage across every channel."
        isFetching={(triage.isFetching || search.isFetching) && !(triage.isLoading || search.isLoading)}
      />

      <TrafficSummary />

      <Tabs value={tab} onChange={(_e, v: number) => { setTab(v); }} sx={{ mb: 2, borderBottom: 1, borderColor: 'divider' }}>
        <Tab label={<Badge color="error" badgeContent={errorCount} max={999} sx={{ '& .MuiBadge-badge': { position: 'static', transform: 'none', ml: 1 } }}>Needs Attention</Badge>} />
        <Tab label="Search" />
      </Tabs>

      {tab === 0 ? (
        <>
          {triage.error ? (
            <ErrorState title="Couldn't load the triage feed" error={triage.error} onRetry={() => void triage.refetch()} sx={{ mb: 2 }} />
          ) : null}
          {groupsError && triage.data?.items.some((item) => mayReprocess(item.channelId) === undefined) ? (
            <ErrorState title={UNKNOWN_MESSAGE_ACTIONS} error={groupsError} onRetry={retryGroups} sx={{ mb: 2 }} />
          ) : null}
          {triage.error && !triage.data?.items.length ? null : <MessageResultsTable
            items={triage.data?.items ?? []}
            total={triage.data?.total ?? 0}
            limit={triageLimit}
            offset={triageOffset}
            isLoading={triage.isLoading}
            emptyTitle="Nothing needs attention"
            emptyDescription="No errored messages across any channel. Nice."
            onPageChange={(page) => { setTriageOffset(page * triageLimit); }}
            onRowsPerPageChange={(rows) => { setTriageLimit(rows); setTriageOffset(0); }}
            onReprocess={canReprocess ? (channelId, messageId) => { void handleReprocess(channelId, messageId); } : undefined}
            mayReprocess={mayReprocess}
            reprocessingKey={reprocessingKey}
          />}
        </>
      ) : (
        <>
          <Paper sx={{ p: 2, mb: 3 }}>
            <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap' }}>
              <FormControl sx={{ minWidth: 160 }}>
                <InputLabel id="traffic-status-label">Status</InputLabel>
                <Select labelId="traffic-status-label" value={status} label="Status" size="small" onChange={(e) => { setStatus(e.target.value); setSearchOffset(0); }}>
                  <MenuItem value="">All</MenuItem>
                  {STATUS_OPTIONS.map((s) => (<MenuItem key={s} value={s}>{s}</MenuItem>))}
                </Select>
              </FormControl>
              <TextField label="From" type="datetime-local" value={dateFrom} size="small" slotProps={{ inputLabel: { shrink: true } }} onChange={(e) => { setDateFrom(e.target.value); setSearchOffset(0); }} />
              <TextField label="To" type="datetime-local" value={dateTo} size="small" slotProps={{ inputLabel: { shrink: true } }} onChange={(e) => { setDateTo(e.target.value); setSearchOffset(0); }} />
            </Box>
          </Paper>

          {search.error ? (
            <ErrorState title="Couldn't search messages" error={search.error} onRetry={() => void search.refetch()} sx={{ mb: 2 }} />
          ) : null}
          {search.error && !search.data?.items.length ? null : <MessageResultsTable
            items={search.data?.items ?? []}
            total={search.data?.total ?? 0}
            limit={searchLimit}
            offset={searchOffset}
            isLoading={search.isLoading}
            emptyTitle="No messages found"
            emptyDescription="Try widening the date range or clearing the status filter."
            onPageChange={(page) => { setSearchOffset(page * searchLimit); }}
            onRowsPerPageChange={(rows) => { setSearchLimit(rows); setSearchOffset(0); }}
          />}
        </>
      )}
    </Box>
  );
}
