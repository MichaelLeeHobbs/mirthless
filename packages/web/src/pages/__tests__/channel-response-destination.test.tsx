// The destination that response mode Destination answers from: chosen in the editor, and a problem with it shown before a deploy (#711, D-512).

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
const FIELD = 'Response Destination';
const THEME = createTheme(lightTheme, { transitions: { duration: { enteringScreen: 0, leavingScreen: 0 } } });
const ok = (data: unknown): Response => Response.json({ success: true, data });

let stored: Json;
let sent: Json[];

/** What the server does with a save: it keeps what it is sent, and gives a new destination an id. */
function save(body: Json): Response {
  sent.push(body);
  const destinations = (body['destinations'] as Json[]).map((d, i) => ({
    ...d, id: String(d['id']).startsWith('new-') ? `given-${String(i)}` : d['id'], metaDataId: i + 1,
  }));
  stored = { ...stored, ...body, id: A, destinations, revision: Number(stored['revision']) + 1, filters: [], transformers: [], scripts: [] };
  return ok(stored);
}

const destination = (id: string, name: string, changes: Json = {}): Json =>
  ({ ...(storedChannel(A, '')['destinations'] as Json[])[0], id, name, ...changes });

async function open(changes: Json, address = `/channels/${A}`): Promise<void> {
  stored = { ...storedChannel(A, 'Orders'), destinations: [destination('d1', 'Lab'), destination('d2', 'Clinic')], ...changes };
  const router = createMemoryRouter(
    [{ path: '/channels/new', element: <ChannelEditorPage /> }, { path: '/channels/:id', element: <ChannelEditorPage /> }],
    { initialEntries: [address] },
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ThemeProvider theme={THEME}><RouterProvider router={router} /></ThemeProvider>
    </QueryClientProvider>,
  );
  await screen.findByRole('tab', { name: 'Source' });
}

const tab = (name: string): void => { fireEvent.click(screen.getByRole('tab', { name })); };
const press = (name: string): void => { fireEvent.click(screen.getByRole('button', { name })); };
/** The last: an MLLP source has a Response Mode of its own above the channel's. */
const select = (name: string): HTMLElement => screen.getAllByRole('combobox', { name }).at(-1)!;
const shown = (): string => select(FIELD).textContent;
const problem = (): string => screen.getByRole('alert').textContent;

function options(name: string): string[] {
  fireEvent.mouseDown(select(name));
  return within(screen.getByRole('listbox')).getAllByRole('option').map((o) => o.textContent);
}
function choose(name: string, option: string): void {
  options(name);
  fireEvent.click(screen.getByRole('option', { name: option }));
}
/** In the Destinations tab, whose first destination is selected when it opens. */
function rename(...typed: readonly string[]): void {
  for (const value of typed) fireEvent.change(screen.getByLabelText('Destination Name'), { target: { value } });
}
async function saved(): Promise<Json> {
  const before = sent.length;
  press('Save');
  await waitFor(() => { expect(sent).toHaveLength(before + 1); });
  await screen.findByText('Channel saved successfully.');
  return sent[before]!;
}

const FROM_LAB = { responseMode: 'DESTINATION', responseConnectorName: 'Lab' };
const DESTINATION_MODE = 'Destination (the answer that one destination got)';

beforeEach(() => {
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const path = input.replace('/api/v1', '').split('?')[0];
    if (path === `/channels/${A}`) return init?.method === 'PUT' ? save(JSON.parse(String(init.body)) as Json) : ok(stored);
    if (path === '/channels' && init?.method === 'POST') return save(JSON.parse(String(init.body)) as Json);
    return ok([]);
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

describe('CHAN-EDIT-08: choosing the destination a channel answers from', () => {
  it('is offered with the mode Destination only, lists the destinations of the channel, and is saved', async () => {
    await open({});
    tab('Source');
    expect(screen.queryByRole('combobox', { name: FIELD })).toBeNull();

    choose('Response Mode', DESTINATION_MODE);
    expect(screen.getByText(/Choose the destination whose answer the sender gets/)).toBeTruthy();
    expect(options(FIELD)).toEqual(['Lab', 'Clinic']);
    fireEvent.click(screen.getByRole('option', { name: 'Clinic' }));

    expect(shown()).toBe('Clinic');
    expect(screen.queryByText(/does not deploy/)).toBeNull();
    expect(await saved()).toMatchObject({ responseMode: 'DESTINATION', responseConnectorName: 'Clinic' });
    expect(shown()).toBe('Clinic');
  });

  it('is sent with a new channel', async () => {
    await open({}, '/channels/new');
    fireEvent.change(screen.getByLabelText(/^Channel Name/), { target: { value: 'Orders' } });
    tab('Destinations');
    press('add destination');
    rename('Lab');
    tab('Source');
    choose('Response Mode', DESTINATION_MODE);
    choose(FIELD, 'Lab');

    press('Create');

    await waitFor(() => { expect(sent).toHaveLength(1); });
    expect(sent[0]).toMatchObject({ responseMode: 'DESTINATION', responseConnectorName: 'Lab' });
  });

  it('shows the choice an import or the API made', async () => {
    await open({ responseMode: 'DESTINATION', responseConnectorName: 'Clinic' });
    tab('Source');
    expect(shown()).toBe('Clinic');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says that a channel without destinations has none to choose', async () => {
    await open({ responseMode: 'DESTINATION', destinations: [] });
    tab('Source');
    expect(screen.getByText(/add one on the Destinations tab/)).toBeTruthy();
  });
});

describe('CHAN-EDIT-09: a rename of that destination', () => {
  it('keeps the choice, also while the typed name is that of another one', async () => {
    await open(FROM_LAB);
    tab('Destinations');
    rename('Clinic', 'Clinic 2', '', 'Main lab');
    tab('Source');
    expect(shown()).toBe('Main lab');
    expect(await saved()).toMatchObject({ responseConnectorName: 'Main lab' });
    expect(shown()).toBe('Main lab');
  });

  it('keeps the choice after a save during which another one had its name', async () => {
    await open({ ...FROM_LAB, destinations: [destination('d2', 'Clinic'), destination('d1', 'Lab')] });
    tab('Destinations');
    rename('Lab');
    expect(await saved()).toMatchObject({ responseConnectorName: 'Lab' });

    rename('Clinic');

    tab('Source');
    expect(shown()).toBe('Lab');
    expect(await saved()).toMatchObject({ responseConnectorName: 'Lab', destinations: [{ id: 'd2', name: 'Clinic' }, { id: 'd1', name: 'Lab' }] });
  });

  it('is followed while another mode is set, so the choice is there when the mode comes back', async () => {
    await open({ ...FROM_LAB, responseMode: 'AUTO_AFTER_DESTINATIONS' });
    tab('Destinations');
    rename('Main lab');
    expect(await saved()).toMatchObject({ responseMode: 'AUTO_AFTER_DESTINATIONS', responseConnectorName: 'Main lab' });
    tab('Source');
    choose('Response Mode', DESTINATION_MODE);
    expect(shown()).toBe('Main lab');
  });

  it('keeps the choice of a new destination after the save that gives it its id', async () => {
    await open({ responseMode: 'DESTINATION', destinations: [] });
    tab('Destinations');
    press('add destination');
    tab('Source');
    choose(FIELD, 'Destination 1');
    await saved();

    tab('Destinations');
    rename('Lab');

    expect(await saved()).toMatchObject({ responseConnectorName: 'Lab', destinations: [{ id: 'given-0' }] });
  });
});

describe('CHAN-EDIT-10: a problem with that destination', () => {
  it('is shown at once when it is removed, on the tab where that is done and at the choice', async () => {
    await open(FROM_LAB);
    tab('Destinations');
    expect(screen.queryByRole('alert')).toBeNull();
    press('remove destination');
    expect(problem()).toContain('no destination "Lab"');

    press('Choose');

    expect(shown()).toBe('Lab (not in this channel)');
    expect(screen.getByText(/no destination "Lab".*does not deploy/)).toBeTruthy();
    choose(FIELD, 'Clinic');
    expect(screen.queryByText(/does not deploy/)).toBeNull();
    expect(await saved()).toMatchObject({ responseConnectorName: 'Clinic' });
  });

  it('is not passed on to a destination that has its name for a moment', async () => {
    await open(FROM_LAB);
    tab('Destinations');
    press('remove destination');
    rename('Lab', 'Lab 2');
    tab('Source');
    expect(shown()).toBe('Lab (not in this channel)');
    // Nothing else is saved in its place: the deploy refuses the name.
    expect(await saved()).toMatchObject({ responseConnectorName: 'Lab' });

    tab('Destinations');
    rename('Lab');
    tab('Source');
    expect(shown()).toBe('Lab');
    expect(screen.queryByText(/does not deploy/)).toBeNull();
  });

  it.each([
    ['is disabled', { enabled: false }, 'is disabled'],
    ['always queues', { queueMode: 'ALWAYS' }, 'always queues'],
  ])('is shown when it %s: it gets no answer in time', async (_what, changes, text) => {
    await open({ ...FROM_LAB, destinations: [destination('d1', 'Lab', changes), destination('d2', 'Clinic')] });
    expect(problem()).toContain(text);
    tab('Source');
    expect(shown()).toContain('Lab');
    expect(problem()).toContain(text);
    choose(FIELD, 'Clinic');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('is shown when two have its name, and the stored one is the first, which the server uses', async () => {
    await open({ ...FROM_LAB, destinations: [destination('d1', 'Lab', { enabled: false }), destination('d2', 'Lab')] });
    expect(problem()).toContain('More than one destination is named "Lab"');
    tab('Source');
    expect(shown()).toBe('Lab (disabled)');
  });

  it('is not shown with another response mode', async () => {
    await open({ responseMode: 'AUTO_AFTER_DESTINATIONS', responseConnectorName: 'Gone' });
    expect(screen.queryByRole('alert')).toBeNull();
    tab('Source');
    expect(screen.queryByText(/Gone/)).toBeNull();
  });
});

describe('the key of a rule and of a step', () => {
  it('goes back to the server with a save, so that their files keep their names in Git (#337)', async () => {
    const part = { sequenceNumber: 0, enabled: true, name: null, type: 'JAVASCRIPT', script: 'return true;', language: 'JAVASCRIPT' };
    const rule = { ...part, id: 'r', key: 'aa11', operator: 'AND', field: null, condition: null, values: null };
    const step = { ...part, id: 's', key: 'bb22', sourceField: null, targetField: null, defaultValue: null, targetMap: null, replacements: null };
    const types = { inboundDataType: 'RAW', outboundDataType: 'RAW', inboundProperties: {}, outboundProperties: {}, inboundTemplate: null, outboundTemplate: null };
    await open({
      filters: [{ id: 'f1', connectorId: null, rules: [rule] }, { id: 'f2', connectorId: 'd1', rules: [{ ...rule, key: 'cc33' }] }],
      transformers: [{ ...types, id: 't1', connectorId: null, steps: [step] }, { ...types, id: 't2', connectorId: 'd1', steps: [{ ...step, key: 'dd44' }] }],
    });
    tab('Destinations');
    rename('Lab 2');

    const body = await saved();
    expect(body['filters']).toMatchObject([{ rules: [{ key: 'aa11' }] }, { rules: [{ key: 'cc33' }] }]);
    expect(body['transformers']).toMatchObject([{ steps: [{ key: 'bb22' }] }, { steps: [{ key: 'dd44' }] }]);
  });
});
