// The page sets which channels a library reaches (ROADMAP N12, D-249).

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { PERMISSIONS } from '@galvanigraph/core-models';
import { lightTheme } from '../../../styles/theme.js';
import { useAuthStore } from '../../../stores/auth.store.js';
import { CodeTemplatePage } from '../../../pages/CodeTemplatePage.js';

const ADT = 'aaaaaaaa-0000-4000-8000-00000000000a';
const ORDERS = 'bbbbbbbb-0000-4000-8000-00000000000b';
const LIBRARY = { id: 'cccccccc-0000-4000-8000-00000000000c', name: 'HL7 helpers', description: '', channelIds: [ADT], revision: 7 };
const PAGE = { page: 1, pageSize: 100, total: 2, totalPages: 1 };

const ANSWERS: Readonly<Record<string, unknown>> = {
  '/code-templates': [],
  '/channels': { data: [{ id: ADT, name: 'ADT in' }, { id: ORDERS, name: 'Orders out' }], pagination: PAGE },
};

let library: Record<string, unknown>;
let sent: Array<{ readonly route: string; readonly body: unknown }>;

beforeEach(() => {
  sent = [];
  library = LIBRARY;
  vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
    const path = input.replace('/api/v1', '').split('?')[0] ?? '';
    if (init?.method === 'POST' || init?.method === 'PUT') {
      sent.push({ route: `${init.method} ${path}`, body: JSON.parse(init.body as string) });
      return Promise.resolve(Response.json({ success: true, data: LIBRARY }));
    }
    return Promise.resolve(Response.json({ success: true, data: path === '/code-templates/libraries' ? [library] : ANSWERS[path] ?? [] }));
  }));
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

async function openPage(): Promise<void> {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ThemeProvider theme={lightTheme}>
        <RouterProvider router={createMemoryRouter([{ path: '/', element: <CodeTemplatePage /> }])} />
      </ThemeProvider>
    </QueryClientProvider>,
  );
  await screen.findByText('HL7 helpers');
}

const press = (name: string): void => { fireEvent.click(screen.getByRole('button', { name })); };

async function choose(channel: string): Promise<void> {
  fireEvent.mouseDown(await screen.findByRole('combobox', { name: 'Linked channels' }));
  fireEvent.click(await screen.findByRole('option', { name: channel }));
}

it('links a new library to the chosen channels only', async () => {
  await openPage();
  press('Library');
  fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Lab helpers' } });
  press('Choose channels');
  await choose('Orders out');
  press('Create');

  await waitFor(() => { expect(sent).toHaveLength(1); });
  expect(sent[0]).toMatchObject({ route: 'POST /code-templates/libraries', body: { name: 'Lab helpers', channelIds: [ORDERS] } });
});

it('shows the channels of a library and changes them', async () => {
  await openPage();
  press('Edit library');
  expect(await screen.findByRole('button', { name: 'ADT in' })).toBeTruthy();
  await choose('Orders out');
  press('Save');

  await waitFor(() => { expect(sent).toHaveLength(1); });
  expect(sent[0]).toMatchObject({ route: `PUT /code-templates/libraries/${LIBRARY.id}`, body: { revision: 7, channelIds: [ADT, ORDERS] } });
});

it('leaves the channels out of a rename, so that those the person cannot see stay linked', async () => {
  library = { ...LIBRARY, outsideScopeCount: 1 };
  await openPage();
  press('Edit library');
  fireEvent.change(await screen.findByLabelText(/^Name/), { target: { value: 'HL7 tools' } });
  press('Save');

  await waitFor(() => { expect(sent).toHaveLength(1); });
  expect(sent[0]).toMatchObject({ route: `PUT /code-templates/libraries/${LIBRARY.id}`, body: { name: 'HL7 tools' } });
  expect(sent[0]?.body).not.toHaveProperty('channelIds');
});
