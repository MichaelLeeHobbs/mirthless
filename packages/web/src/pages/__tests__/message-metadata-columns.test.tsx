// The metadata columns of a channel in its message list (#831, D-579).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { PERMISSIONS } from '@galvanigraph/core-models';
import { lightTheme } from '../../styles/theme.js';
import { useAuthStore } from '../../stores/auth.store.js';
import { MessageBrowserPage } from '../MessageBrowserPage.js';
import { storedChannel } from './support/stored-channel.js';

vi.mock('../../lib/socket.js', () => ({ getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }) }));

const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const THEME = createTheme(lightTheme, { transitions: { duration: { enteringScreen: 0, leavingScreen: 0 } } });
const ok = (data: unknown): Response => Response.json({ success: true, data });

const message = (messageId: number, metaData: Record<string, unknown>): Record<string, unknown> => ({
  messageId, correlationId: 'c', receivedAt: '2026-12-23T10:00:00Z', processed: true, processedAt: '2026-12-23T10:00:01Z', metaData,
  connectors: [{ metaDataId: 0, connectorName: 'Source', status: 'SENT', sendAttempts: 0 }],
});

let searches: URLSearchParams[];
let exports: URLSearchParams[];
let client: QueryClient;
let columnsOf: (names: readonly string[]) => void;

async function open(columns: readonly string[]): Promise<void> {
  let channel = {};
  columnsOf = (names) => { channel = { ...storedChannel(A, 'Orders'), metadataColumns: names.map((name) => ({ name, dataType: 'STRING', mappingExpression: name })) }; };
  columnsOf(columns);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const [path, query] = input.replace('/api/v1', '').split('?');
    if (path === `/channels/${A}`) return ok(channel);
    if (path === `/channels/${A}/messages/export`) { exports.push(new URLSearchParams(query)); return new Response('x'); }
    if (path === `/channels/${A}/reprocess-jobs/latest`) return ok(null);
    if (path !== `/channels/${A}/messages`) return ok([]);
    searches.push(new URLSearchParams(query));
    return ok({ items: [message(2, { MRN: 'E2E2', STAT: false, COUNT: 0 }), message(1, {})], channelDeleted: false, total: 60, limit: 25, offset: Number(new URLSearchParams(query).get('offset')) });
  }));
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={THEME}>
        <RouterProvider router={createMemoryRouter([{ path: '/channels/:id/messages', element: <MessageBrowserPage /> }], { initialEntries: [`/channels/${A}/messages`] })} />
      </ThemeProvider>
    </QueryClientProvider>,
  );
  await screen.findByRole('row', { name: /^Select message 2 / });
}

const last = (): Record<string, string> => Object.fromEntries(searches.at(-1)!);
const heads = (): string[] => screen.getAllByRole('columnheader').map((h) => h.textContent);
function chooseColumn(name: string): void {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Metadata column' }));
  fireEvent.click(screen.getByRole('option', { name }));
}

beforeEach(() => {
  searches = [];
  exports = [];
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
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

describe('MSG-SRCH-03: metadata columns in the message browser', () => {
  it('shows each column with its values, an empty cell where a message has none', async () => {
    await open(['MRN', 'STAT', 'COUNT']);
    await waitFor(() => { expect(heads().slice(1, 7)).toEqual(['Message ID', 'Status', 'Received', 'MRN', 'STAT', 'COUNT']); });

    const cells = (id: number): string[] => within(screen.getByRole('row', { name: new RegExp(`^Select message ${String(id)} `) })).getAllByRole('cell').slice(4, 7).map((c) => c.textContent);
    expect(cells(2)).toEqual(['E2E2', 'false', '0']);
    expect(cells(1)).toEqual(['', '', '']);
  });

  it('offers no filter by a column on a channel that has none', async () => {
    await open([]);
    expect(screen.queryByRole('combobox', { name: 'Metadata column' })).toBeNull();
  });

  it('finds messages by a value of a column, and an export has the same filter', async () => {
    await open(['MRN', 'STAT']);
    await screen.findByRole('columnheader', { name: 'MRN' });

    chooseColumn('MRN');
    await waitFor(() => { expect(last()).toMatchObject({ metaDataColumn: 'MRN' }); });
    expect(last()).not.toHaveProperty('metaDataValue');

    fireEvent.change(screen.getByLabelText('MRN is'), { target: { value: 'E2E2' } });
    await waitFor(() => { expect(last()).toMatchObject({ metaDataColumn: 'MRN', metaDataValue: 'E2E2' }); });

    fireEvent.click(screen.getByRole('button', { name: 'Export' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export as CSV' }));
    fireEvent.change(screen.getByLabelText(/Reason for this export/), { target: { value: 'Review' } });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Export' }));
    await waitFor(() => { expect(exports).toHaveLength(1); });
    expect(Object.fromEntries(exports[0]!)).toMatchObject({ metaDataColumn: 'MRN', metaDataValue: 'E2E2' });
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });

    chooseColumn('STAT');
    await waitFor(() => { expect(last()).toMatchObject({ metaDataColumn: 'STAT' }); });
    expect(searches.filter((s) => s.get('metaDataColumn') === 'STAT' && s.has('metaDataValue'))).toEqual([]);
  });

  it('orders by a column, turns the order round, and starts at the first page again', async () => {
    await open(['MRN']);
    fireEvent.click(await screen.findByRole('button', { name: 'Go to next page' }));
    await waitFor(() => { expect(last()).toMatchObject({ offset: '25', sort: 'receivedAt', sortDir: 'desc' }); });

    fireEvent.click(await screen.findByRole('button', { name: 'MRN' }));
    await waitFor(() => { expect(last()).toMatchObject({ offset: '0', sortMetaDataColumn: 'MRN', sortDir: 'asc' }); });
    expect((await screen.findByRole('columnheader', { name: 'MRN' })).getAttribute('aria-sort')).toBe('ascending');

    fireEvent.click(await screen.findByRole('button', { name: 'MRN' }));
    await waitFor(() => { expect(last()).toMatchObject({ sortMetaDataColumn: 'MRN', sortDir: 'desc' }); });

    fireEvent.click(await screen.findByRole('button', { name: 'Message ID' }));
    await waitFor(() => { expect(last()).toMatchObject({ sort: 'messageId', sortDir: 'desc' }); });
    expect(last()).not.toHaveProperty('sortMetaDataColumn');
  });

  it('stops filtering and ordering by a column that has left the channel', async () => {
    await open(['MRN', 'STAT']);
    fireEvent.click(await screen.findByRole('button', { name: 'MRN' }));
    chooseColumn('MRN');
    await waitFor(() => { expect(last()).toMatchObject({ metaDataColumn: 'MRN', sortMetaDataColumn: 'MRN' }); });

    columnsOf(['STAT']);
    await client.invalidateQueries();

    await waitFor(() => { expect(last()).toMatchObject({ sort: 'receivedAt', sortDir: 'desc' }); });
    expect(last()).not.toHaveProperty('metaDataColumn');
    expect(last()).not.toHaveProperty('sortMetaDataColumn');
    expect((await screen.findByRole('combobox', { name: 'Metadata column' })).textContent).not.toContain('MRN');
  });
});
