// The router keeps a page's component when only the id in the address changes, as the command palette's links do.
// What the page held for the first address must not be there at the second (#607).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import { createMemoryRouter, RouterProvider } from 'react-router';
import type { ReactElement } from 'react';
import { PERMISSIONS } from '@galvanigraph/core-models';
import { lightTheme } from '../../styles/theme.js';
import { useAuthStore } from '../../stores/auth.store.js';
import { AlertEditorPage } from '../AlertEditorPage.js';
import { ChannelEditorPage } from '../ChannelEditorPage.js';
import { CollectionRecordsPage } from '../CollectionRecordsPage.js';
import { MessageBrowserPage } from '../MessageBrowserPage.js';

vi.mock('../../lib/socket.js', () => ({ getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }) }));

const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const AT = '2026-11-25T12:00:00Z';

const ALERT = {
  id: A, name: 'Lab feed errors', description: 'For the lab team', enabled: true, revision: 1, channelIds: [A],
  actions: [{ id: 'x', actionType: 'EMAIL', recipients: ['lab@example.org'], properties: null }],
  trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: null, windowMinutes: null },
  subjectTemplate: null, bodyTemplate: null, reAlertIntervalMs: null, maxAlerts: null,
};
const channel = (id: string, name: string): Record<string, unknown> => ({
  id, name, description: '', enabled: true, revision: 3, inboundDataType: 'RAW', outboundDataType: 'RAW',
  sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];' }, createdAt: AT, updatedAt: AT,
  responseMode: 'AUTO_AFTER_DESTINATIONS', responseConnectorName: null, initialState: 'STOPPED', messageStorageMode: 'DEVELOPMENT',
  encryptData: false, removeContentOnCompletion: false, removeAttachmentsOnCompletion: false, pruningEnabled: false,
  pruningMaxAgeDays: null, pruningArchiveEnabled: false, scriptTimeoutSeconds: 30,
  scripts: [], metadataColumns: [], tags: [], filters: [], transformers: [],
  destinations: [{
    id: 'd1', metaDataId: 1, name: 'To the lab', enabled: true, connectorType: 'JAVASCRIPT', properties: { script: '' }, queueMode: 'NEVER',
    retryCount: 0, retryIntervalMs: 1000, rotateQueue: false, queueThreadCount: 1, waitForPrevious: false,
    responseTransformer: null, responseTransformerLanguage: 'JAVASCRIPT',
  }],
});
const collection = (id: string, name: string): Record<string, unknown> => (
  { id, name, description: '', indexedFields: ['accession'], defaultTtlSeconds: null, createdAt: AT, updatedAt: AT }
);

const ANSWERS: Readonly<Record<string, unknown>> = {
  [`/alerts/${A}`]: ALERT,
  '/channels': { data: [channel(A, 'ADT in'), channel(B, 'Orders out')], pagination: { page: 1, pageSize: 100, total: 2, totalPages: 1 } },
  '/channels/statistics': [],
  '/channels/status': [],
  '/channel-groups': [],
  '/channel-groups/memberships': [],
  [`/channels/${A}`]: channel(A, 'ADT in'),
  [`/channels/${B}`]: channel(B, 'Orders out'),
  [`/channels/${A}/messages`]: { items: [], total: 0, limit: 25, offset: 0 },
  [`/channels/${B}/messages`]: { items: [], total: 0, limit: 25, offset: 0 },
  [`/collections/${A}`]: collection(A, 'orders'),
  [`/collections/${B}`]: collection(B, 'results'),
  [`/collections/${A}/records`]: { items: [], total: 0 },
  [`/collections/${B}/records`]: { items: [], total: 0 },
};

function answer(input: string, init?: RequestInit): Promise<Response> {
  if (init?.method === 'POST' && input === '/api/v1/channels') {
    // Later than the page can show that it is saving, as over a network.
    return new Promise((resolve) => { setTimeout(() => { resolve(Response.json({ success: true, data: { id: A } }, { status: 201 })); }, 20); });
  }
  const data = ANSWERS[input.replace('/api/v1', '').split('?')[0] ?? ''];
  return Promise.resolve(data === undefined
    ? Response.json({ success: false, error: { code: 'NOT_FOUND', message: `No ${input}` } }, { status: 404 })
    : Response.json({ success: true, data }));
}

/** Opens the page at an address, on the routes the app has for it, and gives what goes to another one. */
function open(routes: readonly string[], address: string, element: ReactElement): (to: string) => Promise<void> {
  const router = createMemoryRouter(routes.map((path) => ({ path, element })), { initialEntries: [address] });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ThemeProvider theme={lightTheme}><RouterProvider router={router} /></ThemeProvider>
    </QueryClientProvider>,
  );
  return async (to) => { await act(async () => { await router.navigate(to); }); };
}

const valueOf = (label: string | RegExp): string => screen.getByLabelText<HTMLInputElement>(label).value;

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(answer));
  useAuthStore.setState({
    user: { id: 'u1', username: 'admin', email: 'admin@example.org', role: 'admin', permissions: Object.values(PERMISSIONS) },
    accessToken: 'token', isAuthenticated: true,
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });
});

describe('a page opened from the same page at another address', () => {
  it('starts a new alert empty, without the channels and recipients of the open one', async () => {
    const go = open(['/alerts/new', '/alerts/:id'], `/alerts/${A}`, <AlertEditorPage />);
    await screen.findByRole('heading', { name: 'Lab feed errors' });
    expect(screen.getByDisplayValue('lab@example.org')).toBeTruthy();

    await go('/alerts/new');

    expect(screen.getByRole('heading', { name: 'New Alert' })).toBeTruthy();
    expect([valueOf(/^Name/), valueOf('Description')]).toEqual(['', '']);
    expect(screen.getByRole('combobox', { name: 'Channels' }).textContent).toBe('Every channel');
    expect(screen.getByText(/No actions configured/)).toBeTruthy();
  });

  it('starts a new channel empty, without the destinations of the open one', async () => {
    const go = open(['/channels/new', '/channels/:id'], `/channels/${A}`, <ChannelEditorPage />);
    await screen.findByRole('heading', { name: 'ADT in' });
    fireEvent.click(screen.getByRole('tab', { name: 'Destinations' }));
    expect(screen.getAllByText('To the lab').length).toBeGreaterThan(0);

    await go('/channels/new');

    expect(screen.getByRole('heading', { name: 'New Channel' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Destinations' }));
    expect(screen.queryAllByText('To the lab')).toHaveLength(0);
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(valueOf(/^Channel Name/)).toBe('');
  });

  it('stays on the tab a channel was created from', async () => {
    open(['/channels/new', '/channels/:id'], '/channels/new', <ChannelEditorPage />);
    fireEvent.change(await screen.findByLabelText(/^Channel Name/), { target: { value: 'ADT in' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Destinations' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await screen.findByRole('heading', { name: 'ADT in' });

    expect(screen.getByRole('tab', { name: 'Destinations' }).getAttribute('aria-selected')).toBe('true');
  });

  it("does not search one channel's messages with what was typed for another", async () => {
    const go = open(['/channels/:id/messages'], `/channels/${A}/messages`, <MessageBrowserPage />);
    await screen.findByRole('heading', { name: 'ADT in messages' });
    fireEvent.change(screen.getByLabelText('Message ID'), { target: { value: '42' } });

    await go(`/channels/${B}/messages`);

    await screen.findByRole('heading', { name: 'Orders out messages' });
    expect(valueOf('Message ID')).toBe('');
  });

  it("does not search one collection's records with what was typed for another", async () => {
    const go = open(['/collections/:id/records'], `/collections/${A}/records`, <CollectionRecordsPage />);
    await screen.findByRole('heading', { name: 'orders' });
    // Cached, the second collection is there at once, with no loading page between that would clear the first one's.
    await go(`/collections/${B}/records`);
    await screen.findByRole('heading', { name: 'results' });
    fireEvent.change(screen.getByRole('textbox', { name: 'Search records' }), { target: { value: 'A100' } });

    await go(`/collections/${A}/records`);

    await screen.findByRole('heading', { name: 'orders' });
    expect(valueOf('Search records')).toBe('');
  });
});
