// A list that could not be read must not look like one with nothing in it (#625).

import type { ReactElement } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { RouterProvider, createMemoryRouter } from 'react-router';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme } from '../../styles/theme.js';
import { queryClient } from '../../providers/QueryProvider.js';
import { AlertsPage } from '../AlertsPage.js';
import { ApiKeysPage } from '../ApiKeysPage.js';
import { CertificatesPage } from '../CertificatesPage.js';
import { CodeTemplatePage } from '../CodeTemplatePage.js';
import { CollectionRecordsPage } from '../CollectionRecordsPage.js';
import { CollectionsPage } from '../CollectionsPage.js';
import { ConfigMapPage } from '../ConfigMapPage.js';
import { DashboardPage } from '../DashboardPage.js';
import { DataSourcesPage } from '../DataSourcesPage.js';
import { EventsPage } from '../EventsPage.js';
import { GlobalMapPage } from '../GlobalMapPage.js';
import { MessageBrowserPage } from '../MessageBrowserPage.js';
import { ResourcesPage } from '../ResourcesPage.js';
import { RolesPage } from '../RolesPage.js';
import { SettingsPage } from '../SettingsPage.js';
import { TagsPage } from '../TagsPage.js';
import { TrafficPage } from '../TrafficPage.js';
import { UsersPage } from '../UsersPage.js';
import { AccessTab } from '../../components/channels/AccessTab.js';
import { RevisionHistoryDialog } from '../../components/channels/RevisionHistoryDialog.js';
import { AccessRecords } from '../../components/events/AccessRecords.js';
import { DeletedChannelsSection } from '../../components/system/DeletedChannelsSection.js';
import { LogViewer } from '../../components/system/LogViewer.js';
import { UNIT_WAIT } from '../../../../test-limits.js';

const AT = '2026-10-27T12:00:00Z';
const ROW = 'the-one-row';
const COLLECTION = { id: 'k1', name: 'pending-orders', description: '', indexedFields: ['accession'], defaultTtlSeconds: null, createdAt: AT, updatedAt: AT };
const STATISTICS = {
  channelId: 'c1', channelName: ROW, enabled: true, sourceConnectorType: 'TCP_MLLP', inboundDataType: 'HL7V2', outboundDataType: 'HL7V2',
  revision: 1, updatedAt: AT, received: 5, filtered: 0, sent: 5, errored: 0, queued: 0,
};

const NAMED = { id: 'x1', name: ROW, description: null, createdAt: AT, updatedAt: AT };
const MESSAGE = { messageId: 4711, correlationId: 'x', receivedAt: AT, processed: true, processedAt: AT, connectors: [], channelId: 'c1', channelName: ROW, channelDeleted: false, status: 'ERROR', connectorName: null };
const RECORD = { id: 1, createdAt: AT, occurredAt: AT, level: 'INFO', name: 'USER_LOGIN', action: 'USER_LOGIN', outcome: 'SUCCESS', userId: null, channelId: null, ipAddress: ROW, attributes: null };

/** What each list reads, with one row; `none` empties it. */
const ANSWERS: Readonly<Record<string, readonly unknown[]>> = {
  '/api-keys': [{ ...NAMED, prefix: 'gk_1', permissions: ['channels:read'], groupIds: null, status: 'active', expiresAt: AT, lastUsedAt: null, issuedBy: { id: 'u1', username: 'admin' }, reason: null, revokedAt: null }],
  '/certificates': [{ ...NAMED, type: 'CA', fingerprint: 'AA', issuer: 'CN=a', subject: 'CN=a', notBefore: AT, notAfter: '2036-10-27T12:00:00Z', hasPrivateKey: false }],
  '/code-templates/libraries': [{ ...NAMED, revision: 1, channelIds: null }],
  '/collections': [{ ...COLLECTION, name: ROW }],
  '/config-map': [{ category: 'general', name: ROW, value: 'v' }],
  '/datasources': [{ ...NAMED, driver: 'postgres', host: 'db.test', port: 5432, database: 'd', user: 'u', readOnly: true, tls: false, maxConnections: 5, statementTimeoutMs: 1, maxRows: 1 }],
  '/global-map': [{ key: ROW, value: 'v', updatedAt: AT }],
  '/resources': [{ ...NAMED, mimeType: null, sizeBytes: 1 }],
  '/roles': [{ ...NAMED, description: '', builtIn: false, admin: false, permissions: ['channels:read'], holders: 0 }],
  '/settings': [{ id: 's1', key: 'smtp.host', value: ROW, type: 'string', description: null, category: 'smtp', updatedAt: AT }],
  '/tags': [{ ...NAMED, color: null, assignmentCount: 0 }],
  '/users': [{ id: 'u1', username: ROW, email: 'a@example.test', firstName: null, lastName: null, role: 'viewer', enabled: true, lastLoginAt: null, createdAt: AT, assignments: [] }],
  '/channels/statistics': [STATISTICS],
  '/channels/status': [{ channelId: 'c1', state: 'STARTED' }],
  '/channels/c1/revisions': [{ id: 'r1', channelId: 'c1', revision: 1, userId: null, comment: ROW, createdAt: AT }],
  '/admin/prune/deleted-channels': [{ channelId: 'c2', name: ROW, deletedAt: AT, messages: 1, undelivered: 0, firstReceivedAt: AT, lastReceivedAt: AT, prunedAfterDays: null }],
};

let empty = false;
/** The path whose read fails; the rest of the page's reads answer. */
let failing: string | null = null;
let denied: string | null = null;

function answer(path: string): unknown {
  const rows = <T,>(row: T): readonly T[] => (empty ? [] : [row]);
  const total = empty ? 0 : 1;
  const { pathname } = new URL(path, 'http://server.test');
  switch (pathname) {
    case '/collections/k1': return COLLECTION;
    case '/channels/c1': return { id: 'c1', name: 'ADT in', destinations: [], metadataColumns: [], encryptData: false };
    case '/messages':
    case '/channels/c1/messages': return { items: rows(MESSAGE), channelDeleted: false, total, limit: 25, offset: 0 };
    case '/events':
    case '/audit': return { data: rows(RECORD), pagination: { page: 1, pageSize: 25, total, totalPages: total } };
    case '/alerts': return { data: rows({ ...NAMED, triggerType: 'CHANNEL_ERROR', channelCount: 0, actionCount: 0, enabled: true, failures: [] }), pagination: { total } };
    case '/collections/k1/records': return { items: rows({ id: 'r1', fields: { accession: ROW }, payload: null, expireAt: null, createdAt: AT }), total };
    case '/system/logs': return { entries: rows({ timestamp: AT, level: 30, levelLabel: 'INFO', logger: 'server', message: ROW, seq: 1 }), total };
    case '/channels/c1/access': return {
      asOf: null, throughCode: [], throughSharedData: [],
      people: rows({ userId: 'u1', username: ROW, permissions: ['channels:read'], through: [{ role: 'viewer', permissions: ['channels:read'], groupIds: null, expiresAt: null }] }),
    };
    case '/channels/c1/reprocess-jobs/latest': return null;
    default: return empty ? [] : ANSWERS[pathname] ?? [];
  }
}

vi.mock('../../api/client.js', () => ({
  api: {
    get: (path: string) => Promise.resolve(failing !== null && new URL(path, 'http://server.test').pathname === failing
      ? { success: false, error: { code: 'INTERNAL', message: 'The server failed.' } }
      : { success: true, data: answer(path) }),
  },
}));
vi.mock('../../hooks/use-socket.js', () => ({ useSocketRoom: () => undefined, useSocketEvent: () => undefined, useThrottledSocketEvent: () => undefined }));
vi.mock('../../hooks/use-permissions.js', () => ({ usePermissions: () => ({ permissions: new Set(), has: (permission: string) => permission !== denied, hasEverywhere: () => true, hasOnGroups: () => true }) }));

interface List {
  readonly list: string;
  /** What it reads, which is what fails. */
  readonly reads: string;
  readonly element: ReactElement;
  /** What it says of an empty list. */
  readonly says: string;
  readonly at?: string;
  readonly route?: string;
  /** The tab it is on. */
  readonly tab?: string;
}

const LISTS: readonly List[] = [
  { list: 'the messages that need attention', reads: '/messages', element: <TrafficPage />, says: 'Nothing needs attention' },
  { list: 'the messages that a search found', reads: '/messages', element: <TrafficPage />, says: 'No messages found', tab: 'Search' },
  { list: 'the messages of a channel', reads: '/channels/c1/messages', element: <MessageBrowserPage />, says: 'No messages', at: '/channels/c1/messages', route: '/channels/:id/messages' },
  { list: 'the events', reads: '/events', element: <EventsPage />, says: 'No events recorded' },
  { list: 'the access records', reads: '/audit', element: <AccessRecords />, says: 'No access records' },
  { list: 'the dashboard, without its statistics', reads: '/channels/statistics', element: <DashboardPage />, says: 'No channels configured.' },
  { list: 'the alerts', reads: '/alerts', element: <AlertsPage />, says: 'No alerts configured' },
  { list: 'the API keys', reads: '/api-keys', element: <ApiKeysPage />, says: 'No API keys' },
  { list: 'the certificates', reads: '/certificates', element: <CertificatesPage />, says: 'No certificates yet' },
  { list: 'the code template libraries', reads: '/code-templates/libraries', element: <CodeTemplatePage />, says: 'No libraries yet. Create one to get started.' },
  { list: 'the collections', reads: '/collections', element: <CollectionsPage />, says: 'No collections yet' },
  { list: 'the records of a collection', reads: '/collections/k1/records', element: <CollectionRecordsPage />, says: 'No records yet', at: '/collections/k1', route: '/collections/:id' },
  { list: 'the configuration map', reads: '/config-map', element: <ConfigMapPage />, says: 'No configuration entries' },
  { list: 'the data sources', reads: '/datasources', element: <DataSourcesPage />, says: 'No data sources yet' },
  { list: 'the global map', reads: '/global-map', element: <GlobalMapPage />, says: 'No global map entries' },
  { list: 'the resources', reads: '/resources', element: <ResourcesPage />, says: 'No resources yet' },
  { list: 'the roles', reads: '/roles', element: <RolesPage />, says: 'No roles yet' },
  { list: 'the settings', reads: '/settings', element: <SettingsPage />, says: 'No settings yet' },
  { list: 'the tags', reads: '/tags', element: <TagsPage />, says: 'No tags yet' },
  { list: 'the users', reads: '/users', element: <UsersPage />, says: 'No users yet' },
  { list: 'the people who can reach a channel', reads: '/channels/c1/access', element: <AccessTab channelId="c1" channelName="ADT in" />, says: 'Nobody has access through an assignment' },
  { list: 'the revisions of a channel', reads: '/channels/c1/revisions', element: <RevisionHistoryDialog channelId="c1" open onClose={() => undefined} />, says: 'No revisions found. The next change to the channel is kept as one.' },
  { list: 'the deleted channels', reads: '/admin/prune/deleted-channels', element: <DeletedChannelsSection />, says: 'No deleted channel has messages' },
  { list: 'the server log', reads: '/system/logs', element: <LogViewer />, says: 'No log entries' },
];

let client: QueryClient;
beforeEach(() => {
  empty = false;
  failing = null;
  denied = null;
  client = new QueryClient({ defaultOptions: { queries: { ...queryClient.getDefaultOptions().queries, retry: false } } });
});
afterEach(() => { cleanup(); onlineManager.setOnline(true); });

function show({ element, at = '/', route = '/', tab }: List): void {
  render(
    <ThemeProvider theme={darkTheme}>
      <QueryClientProvider client={client}>
        <RouterProvider router={createMemoryRouter([{ path: route, element }], { initialEntries: [at] })} />
      </QueryClientProvider>
    </ThemeProvider>,
  );
  if (tab !== undefined) fireEvent.click(screen.getByRole('tab', { name: tab }));
}

/** Settings are fields; every other row is text. */
const row = async (): Promise<readonly HTMLElement[]> => vi.waitFor(() => {
  const found = [...screen.queryAllByText(new RegExp(`${ROW}|4711`)), ...screen.queryAllByDisplayValue(ROW)];
  expect(found.length).toBeGreaterThan(0);
  return found;
}, UNIT_WAIT);
const refetch = (): Promise<void> => act(async () => { await client.refetchQueries({ type: 'active' }); });
const NOTHING = /\b0 entries|of 0\b/;

describe.each(LISTS)('$list', (list) => {
  it('say so when there is nothing in it', async () => {
    empty = true;
    show(list);
    expect(await screen.findByText(list.says)).toBeTruthy();
  });

  it('do not say so when the read failed', async () => {
    failing = list.reads;
    show(list);
    expect(await screen.findByText('The server failed.')).toBeTruthy();
    expect(screen.queryByText(list.says)).toBeNull();
    expect(document.body.textContent).not.toMatch(NOTHING);
  });

  it('do not say so when the browser is offline', async () => {
    failing = list.reads;
    onlineManager.setOnline(false);
    show(list);
    expect(await screen.findByText('The server failed.')).toBeTruthy();
    expect(screen.queryByText(list.says)).toBeNull();
  });

  it('stop saying so when a later read fails', async () => {
    empty = true;
    show(list);
    await screen.findByText(list.says);
    failing = list.reads;
    await refetch();
    expect(await screen.findByText('The server failed.')).toBeTruthy();
    expect(screen.queryByText(list.says)).toBeNull();
    expect(document.body.textContent).not.toMatch(NOTHING);
  });

  it('keep the rows of an earlier read, under the error', async () => {
    show(list);
    await row();
    failing = list.reads;
    await refetch();
    expect(await screen.findByText('The server failed.')).toBeTruthy();
    await row();
  });
});

it('the dashboard shows no channel as stopped or undeployed when their states could not be read', async () => {
  failing = '/channels/status';
  show({ list: '', reads: '', says: '', element: <DashboardPage /> });
  expect(await screen.findByText('The server failed.')).toBeTruthy();
  expect(screen.queryByText(ROW)).toBeNull();
  expect(screen.queryByText('Stopped')).toBeNull();
});

it('a code template library does not look empty when the templates could not be read', async () => {
  show({ list: '', reads: '', says: '', element: <CodeTemplatePage /> });
  await row();
  expect(screen.getByText('No templates')).toBeTruthy();
  failing = '/code-templates';
  await refetch();
  expect(await screen.findByText('The server failed.')).toBeTruthy();
  await row();
  expect(screen.queryByText('No templates')).toBeNull();
});

it('Traffic counts nothing while the statistics are not known', async () => {
  failing = '/channels/statistics';
  show({ list: '', reads: '', says: '', element: <TrafficPage /> });
  await row();
  expect(screen.getByText('Errored').parentElement?.textContent).toBe('Errored—');
});

it.each(['/tags', '/tags/assignments'])('the dashboard says that it could not read %s, and offers no filter that would hide every channel', async (path) => {
  failing = path;
  show({ list: '', reads: '', says: '', element: <DashboardPage /> });
  await row();
  expect(await screen.findByText('The server failed.')).toBeTruthy();
  expect(screen.queryByPlaceholderText('Filter by tags...')).toBeNull();
});

it('the dashboard also tells a reader without settings:read that the tags could not be read (#637)', async () => {
  denied = 'settings:read';
  failing = '/tags';
  show({ list: '', reads: '', says: '', element: <DashboardPage /> });
  await row();
  expect(await screen.findByText('The server failed.')).toBeTruthy();
});

it('the server log does not say that it is empty before it was read', () => {
  show({ list: '', reads: '', says: '', element: <LogViewer /> });
  expect(screen.queryByText('No log entries')).toBeNull();
  expect(document.body.textContent).not.toMatch(NOTHING);
});
