import type { ReactNode } from 'react';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TableSortLabel from '@mui/material/TableSortLabel';
import TablePagination from '@mui/material/TablePagination';
import Paper from '@mui/material/Paper';
import Checkbox from '@mui/material/Checkbox';
import { MessageStatusChip } from '../common/StatusChip.js';
import { EmptyState } from '../common/states/EmptyState.js';
import InboxIcon from '@mui/icons-material/Inbox';
import type { MessageSort, MessageSummary } from '../../hooks/use-messages.js';
import { FONT_FAMILY_MONO } from '../../styles/tokens.js';
import { HIDE_ON_PHONE } from '../../lib/responsive.js';
import { messageStatusLevel } from '../../lib/status.js';
import { formatTimestamp } from '../../lib/format.js';

interface MessageTableProps {
  readonly items: readonly MessageSummary[];
  readonly metaDataColumns: readonly string[];
  readonly sort: MessageSort;
  readonly onSortChange: (sort: MessageSort) => void;
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly selectedId: number | null;
  readonly onSelect: (messageId: number) => void;
  readonly onPageChange: (offset: number) => void;
  readonly onLimitChange: (limit: number) => void;
  readonly checkedIds: ReadonlySet<number>;
  readonly onToggleChecked: (messageId: number) => void;
  readonly onToggleCheckedAll: () => void;
}

function getWorstStatus(connectors: readonly { readonly status: string }[]): string {
  if (connectors.some(c => c.status === 'ERROR')) return 'ERROR';
  if (connectors.some(c => c.status === 'QUEUED')) return 'QUEUED';
  if (connectors.some(c => c.status === 'FILTERED')) return 'FILTERED';
  if (connectors.every(c => c.status === 'SENT')) return 'SENT';
  return connectors[0]?.status ?? 'PENDING';
}

function formatDuration(receivedAt: string, processedAt: string | null): string {
  if (!processedAt) return '-';
  const ms = new Date(processedAt).getTime() - new Date(receivedAt).getTime();
  if (ms < 1000) return `${String(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

interface SortHeaderProps {
  readonly by: MessageSort['by'];
  readonly sort: MessageSort;
  readonly onSortChange: (sort: MessageSort) => void;
  readonly children: string;
}

const sameColumn = (a: MessageSort['by'], b: MessageSort['by']): boolean =>
  typeof a === 'string' || typeof b === 'string' ? a === b : a.column === b.column;

function SortHeader({ by, sort, onSortChange, children }: SortHeaderProps): ReactNode {
  const active = sameColumn(by, sort.by);
  // The newest message first, but the first of a list of names or numbers.
  const first = typeof by === 'string' ? 'desc' : 'asc';
  const other = sort.dir === 'asc' ? 'desc' : 'asc';
  return (
    <TableCell sortDirection={active ? sort.dir : false} sx={{ whiteSpace: 'nowrap' }}>
      <TableSortLabel active={active} direction={active ? sort.dir : first} onClick={() => { onSortChange({ by, dir: active ? other : first }); }}>
        {children}
      </TableSortLabel>
    </TableCell>
  );
}

function MetaDataCell({ value }: { readonly value: unknown }): ReactNode {
  const text = value === undefined ? '' : String(value);
  return (
    <TableCell title={text} sx={{ maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{text}</TableCell>
  );
}

export function MessageTable({
  items,
  metaDataColumns,
  sort,
  onSortChange,
  total,
  limit,
  offset,
  selectedId,
  onSelect,
  onPageChange,
  onLimitChange,
  checkedIds,
  onToggleChecked,
  onToggleCheckedAll,
}: MessageTableProps): ReactNode {
  const page = Math.floor(offset / limit);
  const allChecked = items.length > 0 && items.every((m) => checkedIds.has(m.messageId));
  const someChecked = items.some((m) => checkedIds.has(m.messageId));

  return (
    <Paper>
      <TableContainer>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell padding="checkbox" sx={HIDE_ON_PHONE}>
                <Checkbox
                  size="small"
                  checked={allChecked}
                  indeterminate={!allChecked && someChecked}
                  onChange={onToggleCheckedAll}
                  slotProps={{
                    input: { 'aria-label': 'Select all messages on this page' }
                  }}
                />
              </TableCell>
              <SortHeader by="messageId" sort={sort} onSortChange={onSortChange}>Message ID</SortHeader>
              <TableCell>Status</TableCell>
              <SortHeader by="receivedAt" sort={sort} onSortChange={onSortChange}>Received</SortHeader>
              {metaDataColumns.map((column) => <SortHeader key={column} by={{ column }} sort={sort} onSortChange={onSortChange}>{column}</SortHeader>)}
              <TableCell align="right" sx={HIDE_ON_PHONE}>Duration</TableCell>
              <TableCell align="right" sx={HIDE_ON_PHONE}>Connectors</TableCell>
              <TableCell align="right" sx={HIDE_ON_PHONE}>Send Attempts</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {items.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7 + metaDataColumns.length} sx={{ border: 0 }}>
                  <EmptyState
                    dense
                    icon={<InboxIcon />}
                    title="No messages"
                    description="No messages match the current filters yet."
                  />
                </TableCell>
              </TableRow>
            ) : (
              items.map((msg) => {
                const worstStatus = getWorstStatus(msg.connectors);
                const totalAttempts = msg.connectors.reduce((sum, c) => sum + c.sendAttempts, 0);

                return (
                  <TableRow
                    key={msg.messageId}
                    hover
                    selected={selectedId === msg.messageId}
                    onClick={() => onSelect(msg.messageId)}
                    sx={(t) => ({
                      cursor: 'pointer',
                      boxShadow: messageStatusLevel(worstStatus) === 'critical' ? `inset 3px 0 0 ${t.palette.status.critical}` : 'none',
                    })}
                  >
                    <TableCell padding="checkbox" sx={HIDE_ON_PHONE}>
                      <Checkbox
                        size="small"
                        checked={checkedIds.has(msg.messageId)}
                        onClick={(e) => { e.stopPropagation(); }}
                        onChange={() => onToggleChecked(msg.messageId)}
                        slotProps={{
                          input: { 'aria-label': `Select message ${String(msg.messageId)}` }
                        }}
                      />
                    </TableCell>
                    <TableCell sx={{ fontFamily: FONT_FAMILY_MONO, fontSize: '0.8125rem' }}>{msg.messageId}</TableCell>
                    <TableCell>
                      <MessageStatusChip status={worstStatus} />
                    </TableCell>
                    <TableCell>{formatTimestamp(msg.receivedAt)}</TableCell>
                    {metaDataColumns.map((column) => <MetaDataCell key={column} value={msg.metaData[column]} />)}
                    <TableCell align="right" sx={HIDE_ON_PHONE}>{formatDuration(msg.receivedAt, msg.processedAt)}</TableCell>
                    <TableCell align="right" sx={HIDE_ON_PHONE}>{msg.connectors.length}</TableCell>
                    <TableCell align="right" sx={HIDE_ON_PHONE}>{totalAttempts}</TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </TableContainer>
      <TablePagination
        component="div"
        count={total}
        page={page}
        onPageChange={(_e, newPage) => onPageChange(newPage * limit)}
        rowsPerPage={limit}
        onRowsPerPageChange={(e) => onLimitChange(Number(e.target.value))}
        rowsPerPageOptions={[25, 50, 100]}
      />
    </Paper>
  );
}
