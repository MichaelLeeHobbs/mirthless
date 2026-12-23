// The metadata columns of a channel, defined in its editor (#831, D-579).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { PERMISSIONS } from '@galvanigraph/core-models';
import { lightTheme } from '../../styles/theme.js';
import { useAuthStore } from '../../stores/auth.store.js';
import { ChannelEditorPage } from '../ChannelEditorPage.js';
import { storedChannel } from './support/stored-channel.js';

vi.mock('../../lib/socket.js', () => ({ getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }) }));
vi.mock('../../components/editors/ScriptEditor.js', () => ({ ScriptEditor: () => null }));

type Json = Record<string, unknown>;

const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const THEME = createTheme(lightTheme, { transitions: { duration: { enteringScreen: 0, leavingScreen: 0 } } });
const ok = (data: unknown): Response => Response.json({ success: true, data });
const MRN = { name: 'MRN', dataType: 'STRING', mappingExpression: 'mrn' };

let stored: Json;
let sent: Json[];

async function open(changes: Json): Promise<void> {
  stored = { ...storedChannel(A, 'Orders'), ...changes };
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ThemeProvider theme={THEME}>
        <RouterProvider router={createMemoryRouter([{ path: '/channels/:id', element: <ChannelEditorPage /> }], { initialEntries: [`/channels/${A}`] })} />
      </ThemeProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: /^Metadata Columns/ }));
}

const press = (name: string): void => { fireEvent.click(screen.getByRole('button', { name })); };
const row = (number: number): HTMLElement => screen.getByRole('group', { name: `Metadata column ${String(number)}` });
function type(number: number, field: string, value: string): void {
  const input = within(row(number)).getByLabelText(field);
  fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);
}

beforeEach(() => {
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    if (input.replace('/api/v1', '').split('?')[0] !== `/channels/${A}`) return ok([]);
    if (init?.method !== 'PUT') return ok(stored);
    const body = JSON.parse(String(init.body)) as Json;
    sent.push(body);
    stored = { ...stored, metadataColumns: body['metadataColumns'], revision: Number(stored['revision']) + 1 };
    return ok(stored);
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

describe('MSG-SRCH-03: metadata columns in the channel editor', () => {
  it('a column is added, another removed, and what is saved is what is on screen', async () => {
    await open({ metadataColumns: [{ name: 'OLD', dataType: 'STRING', mappingExpression: 'old' }] });
    expect(screen.getByRole('button', { name: 'Metadata Columns (1)' })).toBeTruthy();

    press('Add column');
    type(2, 'Column Name', ' MRN ');
    type(2, 'Variable', ' mrn ');
    fireEvent.mouseDown(within(row(2)).getByRole('combobox', { name: 'Type' }));
    fireEvent.click(screen.getByRole('option', { name: 'Number' }));
    press('Remove column OLD');
    press('Save');

    await waitFor(() => { expect(sent).toHaveLength(1); });
    expect(sent[0]!['metadataColumns']).toEqual([{ ...MRN, dataType: 'NUMBER' }]);
  });

  it.each([['', 'Give the column a name.'], ['MRN', 'Another column has this name.']])('a column named %j is not saved, and is shown from another tab', async (name, problem) => {
    await open({ metadataColumns: [MRN] });
    press('Add column');
    type(2, 'Column Name', name);
    type(2, 'Variable', 'visit');

    fireEvent.click(screen.getByRole('tab', { name: 'Scripts' }));
    press('Save');

    expect(await screen.findByText('Not saved: each metadata column needs a name of its own.')).toBeTruthy();
    expect(within(row(2)).getByText(problem)).toBeTruthy();
    expect(sent).toEqual([]);

    type(2, 'Column Name', 'VISIT');
    expect(within(row(2)).queryByText(problem)).toBeNull();
    expect(screen.getByRole('button', { name: /^Metadata Columns/ }).getAttribute('aria-expanded')).toBe('true');
  });

  it('says that an encrypting channel stores the values as readable text', async () => {
    await open({ metadataColumns: [MRN], encryptData: true });
    expect(screen.getByText(/the database holds them as readable text/)).toBeTruthy();
  });

  it('does not say it of a channel that does not encrypt', async () => {
    await open({ metadataColumns: [MRN] });
    expect(screen.queryByText(/the database holds them as readable text/)).toBeNull();
  });
});
