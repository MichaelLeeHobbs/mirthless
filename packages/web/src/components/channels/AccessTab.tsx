import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TextField from '@mui/material/TextField';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import Typography from '@mui/material/Typography';
import DownloadIcon from '@mui/icons-material/Download';
import type { ChannelAccessView } from '@galvanigraph/core-models';
import { api } from '../../api/client.js';
import { useChannelGroups } from '../../hooks/use-channel-groups.js';
import { accessCsv, describePath, groupNamer, permissionLabel } from '../../lib/channel-access.js';
import { saveFile } from '../../lib/download.js';
import { fromDateTimeLocal } from '../../lib/datetime-local.js';
import { formatTimestamp } from '../../lib/format.js';
import { definedSearchParams } from '../../lib/search-params.js';
import { EmptyState } from '../common/states/EmptyState.js';
import { ErrorState } from '../common/states/ErrorState.js';
import { LoadingBlock } from '../common/states/LoadingState.js';

interface AccessTabProps {
  readonly channelId: string;
  readonly channelName: string;
}

/** `asOf`: an ISO time, or undefined for now. */
function useChannelAccess(channelId: string, asOf: string | undefined): ReturnType<typeof useQuery<ChannelAccessView>> {
  return useQuery({
    queryKey: ['channel-access', channelId, asOf ?? 'now'],
    queryFn: async () => {
      const query = definedSearchParams({ asOf }).toString();
      const result = await api.get<ChannelAccessView>(`/channels/${channelId}/access${query ? `?${query}` : ''}`);
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
  });
}

function OtherWays({ title, note, people }: { readonly title: string; readonly note: string; readonly people: ChannelAccessView['throughCode'] }): ReactNode {
  return (
    <Box>
      <Typography variant="subtitle2">{title}</Typography>
      <Typography variant="body2" color="text.secondary">
        {people.length === 0 ? 'Nobody.' : `${String(people.length)} ${people.length === 1 ? 'person' : 'people'} ${note}: ${people.map((p) => p.username).join(', ')}`}
      </Typography>
    </Box>
  );
}

function AsOfField({ value, onChange }: { readonly value: string; readonly onChange: (value: string) => void }): ReactNode {
  return (
    <Stack direction="row" sx={{ alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
      <TextField
        label="As of" type="datetime-local" size="small" value={value}
        onChange={(e) => { onChange(e.target.value); }}
        // To the second: grants change seconds apart, and an audit question names the moment.
        slotProps={{ inputLabel: { shrink: true }, htmlInput: { step: 1 } }}
        helperText={value === '' ? 'Now. Pick a past time to see who had access then.' : 'Rebuilt from the audit log.'}
      />
      {value !== '' && <Button size="small" onClick={() => { onChange(''); }}>Now</Button>}
    </Stack>
  );
}

export function AccessTab({ channelId, channelName }: AccessTabProps): ReactNode {
  const [asOfInput, setAsOfInput] = useState('');
  // Unreadable or partly typed: keep asking for now until it reads as a time.
  const asOf = fromDateTimeLocal(asOfInput) ?? undefined;
  const { data, isLoading, error, refetch, dataUpdatedAt } = useChannelAccess(channelId, asOf);
  // The live answer is as of when it was fetched, not when Export is clicked.
  const fetchedAt = new Date(dataUpdatedAt).toISOString();
  const { data: groups } = useChannelGroups();
  const groupName = groupNamer(groups);
  const time = (iso: string): string => formatTimestamp(iso);

  return (
    <Stack spacing={2}>
      <AsOfField value={asOfInput} onChange={setAsOfInput} />
      <AccessBody {...{ data, isLoading, error, groupName, time, channelName, fetchedAt }} onRetry={() => { void refetch(); }} />
    </Stack>
  );
}

interface AccessBodyProps {
  readonly data: ChannelAccessView | undefined;
  readonly isLoading: boolean;
  readonly error: Error | null;
  readonly groupName: (id: string) => string;
  readonly time: (iso: string) => string;
  readonly channelName: string;
  readonly onRetry: () => void;
  /** When the shown answer was fetched: the As of of a live answer's CSV. */
  readonly fetchedAt: string;
}

function AccessBody({ data, isLoading, error, groupName, time, channelName, fetchedAt, onRetry }: AccessBodyProps): ReactNode {
  if (isLoading) return <LoadingBlock label="Loading access" />;
  const failed = error || !data ? <ErrorState title="Access could not load" error={error} onRetry={onRetry} /> : null;
  if (!data) return failed;
  const stamp = data.asOf === null ? 'now' : data.asOf.replace(/[:.]/g, '-');

  return (
    <Stack spacing={2}>
      {failed}
      <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1, flexWrap: 'wrap' }}>
        <Typography variant="subtitle1">
          {data.asOf === null ? 'Through GalvaniGraph (message reads are recorded)' : `Through GalvaniGraph, as of ${time(data.asOf)}`}
        </Typography>
        <Button size="small" startIcon={<DownloadIcon />} onClick={() => { saveFile(`access-${channelName}-${stamp}.csv`, accessCsv(data, groupName, fetchedAt), 'text/csv'); }}>
          Export CSV
        </Button>
      </Stack>
      {data.people.length === 0 ? (failed ? null : (
        <EmptyState title={data.asOf === null ? 'Nobody has access through an assignment' : 'Nobody had access through an assignment then'} description="Give a role on a group this channel is in, or on every channel, from the Users page." />
      )) : (
        <TableContainer>
          <Table size="small">
            <TableHead>
              <TableRow><TableCell>Person</TableCell><TableCell>Permissions</TableCell><TableCell>Through</TableCell></TableRow>
            </TableHead>
            <TableBody>
              {data.people.map((p) => (
                <TableRow key={p.userId}>
                  <TableCell>{p.username}</TableCell>
                  <TableCell>{p.permissions.map(permissionLabel).join(', ')}</TableCell>
                  {/* Identical assignments are allowed, so a path is keyed by its place. */}
                  <TableCell>{p.through.map((path, i) => <Box key={i}>{describePath(path, groupName, time)}</Box>)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}
      {failed && data.throughCode.length === 0 ? null : <OtherWays title="Through channel code (not recorded)" note="can change or deploy code in some scope, and code reaches every channel" people={data.throughCode} />}
      {failed && data.throughSharedData.length === 0 ? null : <OtherWays title="Through shared data and logs" note="read the server log, the maps or collections every channel shares" people={data.throughSharedData} />}
    </Stack>
  );
}
