// An export has a limit; the page says when the file does not hold all that matched (#842).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { PERMISSIONS } from '@galvanigraph/core-models';
import { lightTheme } from '../../styles/theme.js';
import { useAuthStore } from '../../stores/auth.store.js';
import { EventsPage } from '../EventsPage.js';
import { MessageBrowserPage } from '../MessageBrowserPage.js';
import { storedChannel } from './support/stored-channel.js';

vi.mock('../../lib/socket.js', () => ({ getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }) }));
const saved = vi.hoisted(() => vi.fn());
vi.mock('../../lib/download.js', () => ({ saveBlob: saved }));

const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const THEME = createTheme(lightTheme, { transitions: { duration: { enteringScreen: 0, leavingScreen: 0 } } });
const ok = (data: unknown): Response => Response.json({ success: true, data });
const CUT = { 'X-Export-Truncated': 'true', 'X-Export-Count': '10000', 'X-Export-Matched': '23456' };
const WHOLE = { 'X-Export-Truncated': 'false', 'X-Export-Count': '3', 'X-Export-Matched': '3' };

let answers: Record<string, string>[];

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const path = input.replace('/api/v1', '').split('?')[0]!;
    if (path.endsWith('/export')) return new Response('x', { headers: answers.shift()! });
    if (path === `/channels/${A}`) return ok({ ...storedChannel(A, 'Orders'), metadataColumns: [] });
    if (path === `/channels/${A}/messages`) return ok({ items: [], channelDeleted: false, total: 0, limit: 25, offset: 0 });
    if (path.endsWith('/reprocess-jobs/latest')) return ok(null);
    if (path === '/events') return ok({ data: [], pagination: { page: 1, pageSize: 25, total: 0 } });
    return ok([]);
  }));
  useAuthStore.setState({
    user: { id: 'u1', username: 'admin', email: 'admin@example.org', role: 'admin', permissions: Object.values(PERMISSIONS) },
    accessToken: 'token', isAuthenticated: true,
  });
});

afterEach(() => {
  cleanup();
  saved.mockReset();
  vi.unstubAllGlobals();
  useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });
});

function open(path: string): void {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ThemeProvider theme={THEME}>
        <RouterProvider router={createMemoryRouter([
          { path: '/channels/:id/messages', element: <MessageBrowserPage /> }, { path: '/events', element: <EventsPage /> },
        ], { initialEntries: [path] })} />
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

async function exportOnce(times: number): Promise<void> {
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  fireEvent.click(screen.getByText('Export'));
  const format = screen.queryByRole('menuitem', { name: 'Export as CSV' });
  if (format) fireEvent.click(format);
  const dialog = within(await screen.findByRole('dialog'));
  fireEvent.change(dialog.getByLabelText(/^Reason/), { target: { value: 'Review' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Export' }));
  await waitFor(() => { expect(saved).toHaveBeenCalledTimes(times); });
}

describe('MSG-EXP-02: an export that does not hold all that matched', () => {
  it.each([['messages', `/channels/${A}/messages`], ['events', '/events']])('is said on the page of %s, until the next one that does', async (what, path) => {
    answers = [CUT, WHOLE];
    open(path);

    await exportOnce(1);
    expect(await screen.findByText(new RegExp(`the newest 10,000 of the 23,456 ${what} that matched`))).toBeTruthy();

    await exportOnce(2);
    await waitFor(() => { expect(screen.queryByText(/that matched/)).toBeNull(); });
  });
});
