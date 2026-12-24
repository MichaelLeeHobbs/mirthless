// The last page of every list that the server pages, after its only row is gone (#599, #612, #616), with the real query cache: what it keeps of a page decides what a second visit shows.

import type { ReactElement } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Routes, Route } from 'react-router';
import { ThemeProvider } from '@mui/material/styles';
import { REPROCESS_ITEMS_PAGE, type ReprocessJobView } from '@galvanigraph/core-models';
import { darkTheme } from '../../styles/theme.js';
import { AlertsPage } from '../AlertsPage.js';
import { CollectionRecordsPage } from '../CollectionRecordsPage.js';
import { EventsPage } from '../EventsPage.js';
import { MessageBrowserPage } from '../MessageBrowserPage.js';
import { TrafficPage } from '../TrafficPage.js';
import { AccessRecords } from '../../components/events/AccessRecords.js';

const AT = '2026-10-27T12:00:00Z';
let rows: readonly string[] = [];
let failing = false;

const COLLECTION = {
  id: 'k1', name: 'pending-orders', description: '', indexedFields: ['accession'], defaultTtlSeconds: null,
  createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z',
};

const JOB: ReprocessJobView = {
  id: 'j1', state: 'DONE', endReason: null, startedBy: 'kim', startedAt: AT, endedAt: AT, destinations: null, ratePerMinute: 60,
  total: 51, done: 51, failed: 0, ended: { error: 0, underWay: 0 }, waitsFor: null,
};

const messageId = (name: string): number => 1000 + rows.indexOf(name);

function answer(path: string): unknown {
  if (path === '/collections/k1') return COLLECTION;
  if (path === '/channels/c1') return { id: 'c1', name: 'ADT in', destinations: [], metadataColumns: [], encryptData: false };
  if (path === '/channels/statistics') return [];
  if (path === '/channels/c1/reprocess-jobs/latest') return JOB;
  const url = new URL(path, 'http://server.test');
  const number = (name: string): number => Number(url.searchParams.get(name));
  if (url.pathname === '/messages' || url.pathname === '/channels/c1/messages') {
    const [limit, offset] = [number('limit'), number('offset')];
    const items = rows.slice(offset, offset + limit).map((name) => ({
      messageId: messageId(name), correlationId: name, receivedAt: AT, processed: true, processedAt: AT, connectors: [],
      channelId: 'c1', channelName: name, channelDeleted: false, status: 'ERROR', connectorName: null,
    }));
    return { items, channelDeleted: false, total: rows.length, limit, offset };
  }
  if (url.pathname.startsWith('/channels/c1/messages/')) {
    return { messageId: 1025, correlationId: 'x', receivedAt: AT, processed: true, processedAt: AT, serverId: null, lineage: { original: null, later: [], moreLater: false }, connectors: [] };
  }
  if (url.pathname === '/channels/c1/reprocess-jobs/j1/items') {
    const start = (number('page') - 1) * REPROCESS_ITEMS_PAGE;
    return { items: rows.slice(start, start + REPROCESS_ITEMS_PAGE).map((name) => ({ messageId: messageId(name), metaDataId: null, state: 'WAITING', newMessageId: null, reason: null })), total: rows.length };
  }
  const [page, pageSize] = [number('page'), number('pageSize')];
  const shown = rows.slice((page - 1) * pageSize, page * pageSize);
  if (url.pathname === '/events' || url.pathname === '/audit') {
    return {
      data: shown.map((name) => ({
        id: messageId(name), createdAt: AT, occurredAt: AT, level: 'INFO', name: 'USER_LOGIN', action: 'USER_LOGIN', outcome: 'SUCCESS',
        userId: null, channelId: null, ipAddress: name, attributes: null,
      })),
      pagination: { page, pageSize, total: rows.length, totalPages: Math.ceil(rows.length / pageSize) },
    };
  }
  if (url.pathname === '/alerts') {
    return {
      data: shown.map((name) => ({ id: name, name, description: null, triggerType: 'CHANNEL_ERROR', channelCount: 0, actionCount: 0, enabled: true, failures: [] })),
      pagination: { total: rows.length },
    };
  }
  return {
    items: shown.map((name) => ({ id: name, fields: { accession: name }, payload: null, expireAt: null, createdAt: AT })),
    total: rows.length,
  };
}

vi.mock('../../api/client.js', () => ({
  api: {
    get: (path: string) => Promise.resolve(failing
      ? { success: false, error: { code: 'INTERNAL', message: 'The server failed.' } }
      : { success: true, data: answer(path) }),
    delete: (path: string) => {
      // The oldest events are last in the list, and the purge takes one.
      rows = path.startsWith('/events?olderThanDays=') ? rows.slice(0, -1) : rows.filter((name) => !path.endsWith(`/${name}`));
      return Promise.resolve({ success: true, data: { deleted: 1 } });
    },
  },
  apiFetch: (_path: string, { body }: { readonly body: { readonly messageIds: readonly number[] } }) => {
    rows = rows.filter((name) => !body.messageIds.includes(messageId(name)));
    return Promise.resolve({ success: true, data: { deletedCount: body.messageIds.length, refusedIds: [] } });
  },
}));

vi.mock('../../hooks/use-socket.js', () => ({ useSocketRoom: () => undefined, useSocketEvent: () => undefined, useThrottledSocketEvent: () => undefined }));

vi.mock('../../hooks/use-permissions.js', () => ({ usePermissions: () => ({ has: () => true, hasEverywhere: () => true, hasOnGroups: () => true }) }));

const row = (n: number): string => `row-${String(n).padStart(2, '0')}`;

let client: QueryClient;
beforeEach(() => {
  rows = Array.from({ length: 26 }, (_, i) => row(i + 1));
  failing = false;
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
});
afterEach(() => { cleanup(); });

/** Presses Delete in the dialog that is open. */
function confirmDelete(): void {
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
}

async function deleteWith(label: string): Promise<void> {
  await waitFor(() => { expect(screen.getAllByRole('button', { name: label })).toHaveLength(1); });
  fireEvent.click(screen.getByRole('button', { name: label }));
  confirmDelete();
}

/** Someone else, or the retention, takes the row, and the list is read again. */
async function goneMeanwhile(): Promise<void> {
  rows = rows.slice(0, -1);
  await act(async () => { await client.refetchQueries({ type: 'active' }); });
}

function deleteOpenMessage(): void {
  fireEvent.click(screen.getByText('1025'));
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  confirmDelete();
}

function deleteCheckedMessages(): void {
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select all messages on this page' }));
  fireEvent.click(within(screen.getByLabelText('Bulk message actions')).getByRole('button', { name: 'Delete' }));
  confirmDelete();
}

function purge(): void {
  fireEvent.click(screen.getByRole('button', { name: 'Purge old events' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Purge' }));
}

interface PagedList {
  readonly list: string;
  readonly path: string;
  readonly route: string;
  readonly element: ReactElement;
  readonly key: readonly string[];
  /** Takes the one row of the last page away. */
  readonly empty: () => void | Promise<void>;
  readonly none: string;
  readonly failed: string;
  /** What the page shows of a row, when that is not its name. */
  readonly shown?: (n: number) => string;
  /** The tab that has the list, when it is not the first. */
  readonly tab?: string;
}

const MESSAGES = {
  path: '/channels/c1/messages', element: <MessageBrowserPage />, route: '/channels/:id/messages', key: ['messages'],
  none: 'No messages', failed: "Couldn't search messages", shown: (n: number) => String(999 + n),
} as const;

const LISTS: readonly PagedList[] = [
  { list: "a channel's messages, by deleting the open one", ...MESSAGES, empty: deleteOpenMessage },
  { list: "a channel's messages, by deleting the checked ones", ...MESSAGES, empty: deleteCheckedMessages },
  {
    list: 'events, by a purge', path: '/events', element: <EventsPage />, route: '/events', key: ['events'],
    empty: purge, none: 'No events recorded', failed: "Couldn't load events",
  },
  {
    list: 'access records', path: '/events', element: <AccessRecords />, route: '/events', key: ['audit'],
    empty: goneMeanwhile, none: 'No access records', failed: "Couldn't load access records",
  },
  {
    list: 'messages that need attention', path: '/traffic', element: <TrafficPage />, route: '/traffic', key: ['cross-channel-search'],
    empty: goneMeanwhile, none: 'Nothing needs attention', failed: "Couldn't load the triage feed",
  },
  {
    list: "every channel's messages", path: '/traffic', element: <TrafficPage />, route: '/traffic', key: ['cross-channel-search'], tab: 'Search',
    empty: goneMeanwhile, none: 'No messages found', failed: "Couldn't search messages",
  },
  {
    list: 'alerts, by a delete', path: '/alerts', element: <AlertsPage />, route: '/alerts', key: ['alerts'],
    empty: () => deleteWith('Delete alert'), none: 'No alerts configured', failed: "Couldn't load alerts",
  },
  {
    list: "a collection's records, by a delete", path: '/collections/k1/records', element: <CollectionRecordsPage />, route: '/collections/:id/records', key: ['collections', 'records'],
    empty: () => deleteWith('Delete record'), none: 'No records yet', failed: "Couldn't load records",
  },
];

const textOf = (list: PagedList, n: number): string => (list.shown ?? row)(n);

function open({ path, route, element, tab }: Pick<PagedList, 'path' | 'route' | 'element' | 'tab'>): void {
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={darkTheme}>
        <MemoryRouter initialEntries={[path]}><Routes><Route path={route} element={element} /></Routes></MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  if (tab !== undefined) fireEvent.click(screen.getByRole('tab', { name: tab }));
}

const nextPage = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Go to next page' })); };

/** Opens the second page and takes its one row away. */
async function emptyLastPage(list: PagedList): Promise<void> {
  open(list);
  await screen.findByText(textOf(list, 1));
  nextPage();
  await screen.findByText(textOf(list, 26));
  await list.empty();
  await screen.findByText(textOf(list, 1));
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
}

/** What the page shows of the row that is added after the 25 that are left. */
const newRow = (list: PagedList): string => list.shown?.(26) ?? 'row-new';

/** Whether the text is on the page at any moment from here on, however short. */
function watchFor(text: string): () => boolean {
  let seen = false;
  const observer = new MutationObserver(() => { seen ||= screen.queryByText(text) !== null; });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return () => { observer.disconnect(); return seen; };
}

describe.each(LISTS)('the emptied last page of $list', (list) => {
  it('gives way to the page before it, and never says that there are none', async () => {
    const saidNone = watchFor(list.none);
    await emptyLastPage(list);

    expect(screen.getByText(textOf(list, 25))).toBeTruthy();
    expect(saidNone()).toBe(false);
  });

  it('is read again once a new row brings it back', async () => {
    await emptyLastPage(list);
    rows = [...rows, 'row-new'];
    await client.refetchQueries({ queryKey: list.key, type: 'active' });
    await screen.findByText('1–25 of 26');

    const saidNone = watchFor(list.none);
    nextPage();

    expect(await screen.findByText(newRow(list))).toBeTruthy();
    expect(saidNone()).toBe(false);
  });

  it('shows the error when it is opened again and cannot be read', async () => {
    await emptyLastPage(list);
    rows = [...rows, 'row-new'];
    await client.refetchQueries({ queryKey: list.key, type: 'active' });
    await screen.findByText('1–25 of 26');

    failing = true;
    nextPage();

    expect(await screen.findByText(list.failed)).toBeTruthy();
  });
});

it('shows the last page left of what a reprocess job has to do, once the page on screen is done', async () => {
  rows = Array.from({ length: REPROCESS_ITEMS_PAGE + 1 }, (_, i) => row(i + 1));
  open({ path: '/channels/c1/messages', route: '/channels/:id/messages', element: <MessageBrowserPage /> });
  fireEvent.click(await screen.findByRole('button', { name: 'Show messages' }));
  await screen.findByText('1–50 of 51');
  nextPage();
  await screen.findByText('#1050');

  await goneMeanwhile();

  expect(await screen.findByText('1–50 of 50')).toBeTruthy();
  expect(screen.getByText('#1049')).toBeTruthy();
});

it('shows the first page of the events that a filter leaves', async () => {
  rows = Array.from({ length: 80 }, (_, i) => row(i + 1));
  open({ path: '/events', route: '/events', element: <EventsPage /> });
  await screen.findByText(row(1));
  nextPage();
  await screen.findByText(row(26));

  fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Level' }));
  fireEvent.click(screen.getByRole('option', { name: 'Error' }));

  expect(await screen.findByText('1–25 of 80')).toBeTruthy();
});
