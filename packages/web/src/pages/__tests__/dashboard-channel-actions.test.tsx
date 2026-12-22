// #624: the dashboard offers what the server lets the reader do with that channel, not with some channel.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { ThemeProvider } from '@mui/material/styles';
import { ALL_CHANNELS, type ChannelGroupId, type GrantEntry, type Permission } from '@galvanigraph/core-models';
import { darkTheme } from '../../styles/theme.js';
import { useAuthStore } from '../../stores/auth.store.js';
import { DashboardPage } from '../DashboardPage.js';

const AT = '2026-10-27T12:00:00Z';
const MINE = 'lab-feed';
const OTHER = 'billing-feed';
const statistics = (channelId: string, channelName: string): object => ({
  channelId, channelName, enabled: true, sourceConnectorType: 'TCP_MLLP', inboundDataType: 'HL7V2', outboundDataType: 'HL7V2',
  revision: 1, updatedAt: AT, received: 0, filtered: 0, sent: 0, errored: 0, queued: 0,
});
const group = (id: string, name: string): object => ({ id, name, description: null, revision: 1, memberCount: 1, createdAt: AT, updatedAt: AT });

const ANSWERS: Readonly<Record<string, readonly object[]>> = {
  '/channels/statistics': [statistics('c1', MINE), statistics('c2', OTHER)],
  '/channels/status': [{ channelId: 'c1', state: 'STOPPED' }, { channelId: 'c2', state: 'STOPPED' }],
  '/channel-groups': [group('g1', 'Lab'), group('g2', 'Billing')],
  '/channel-groups/memberships': [{ channelGroupId: 'g1', channelId: 'c1' }, { channelGroupId: 'g2', channelId: 'c2' }],
};
/** The path whose read fails. */
let failing: string | null = null;
const post = vi.fn((_path: string) => Promise.resolve({ success: true, data: null }));

vi.mock('../../api/client.js', () => ({
  api: {
    get: (path: string) => Promise.resolve(path === failing
      ? { success: false, error: { code: 'INTERNAL', message: 'The server failed.' } }
      : { success: true, data: ANSWERS[path] ?? [] }),
    post: (path: string) => post(path),
  },
}));
vi.mock('../../hooks/use-socket.js', () => ({ useSocketRoom: () => undefined, useSocketEvent: () => undefined, useThrottledSocketEvent: () => undefined }));

type Scope = typeof ALL_CHANNELS | readonly string[];

/** Reads every channel, and holds the others where they are named. */
function signIn(held: Partial<Record<Permission, Scope>>): void {
  const grants = Object.entries({ 'channels:read': ALL_CHANNELS, ...held })
    .map(([permission, scope]) => ({ permission, scope }) as { permission: Permission; scope: typeof ALL_CHANNELS | readonly ChannelGroupId[] } satisfies GrantEntry);
  useAuthStore.setState({
    user: { id: 'u1', username: 'tester', email: 't@example.test', role: 'custom', permissions: grants.map((g) => g.permission), grants },
    accessToken: 'token', isAuthenticated: true,
  });
}

async function show(view: 'flat view' | 'grouped view'): Promise<void> {
  render(
    <ThemeProvider theme={darkTheme}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter><DashboardPage /></MemoryRouter>
      </QueryClientProvider>
    </ThemeProvider>,
  );
  await within(await screen.findByRole('table')).findByRole('button', { name: MINE });
  fireEvent.click(screen.getByRole('button', { name: view }));
  // The groups come with an answer of their own.
  if (view === 'grouped view') await screen.findByRole('button', { name: 'Collapse Lab' });
}

const rowOf = (channel: string): HTMLElement => within(screen.getByRole('table')).getByRole('button', { name: channel }).closest('tr')!;

async function menuOf(channel: string): Promise<readonly (string | null)[]> {
  fireEvent.contextMenu(rowOf(channel));
  const items = (await screen.findAllByRole('menuitem')).slice(1).map((i) => i.textContent);
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  await waitFor(() => { expect(screen.queryByRole('menu')).toBeNull(); });
  return items;
}

const EVERY_ACTION = ['Edit', 'Messages', 'Disable', 'Redeploy (apply saved config)', 'Start', 'Undeploy', 'Change Group', 'Clone', 'Export', 'Delete'];

beforeEach(() => { post.mockClear(); failing = null; });
afterEach(() => { cleanup(); useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false }); });

describe.each(['flat view', 'grouped view'] as const)('the channel menu in the %s', (view) => {
  it('has the actions of someone who holds them on one group on the channels of that group only', async () => {
    signIn({ 'channels:write': ['g1'], 'channels:deploy': ['g1'], 'channels:delete': ['g1'] });
    await show(view);
    await waitFor(async () => { expect(await menuOf(MINE)).toEqual(EVERY_ACTION); });
    expect(await menuOf(OTHER)).toEqual(['Edit', 'Messages', 'Export']);
  });

  it('has every action on every channel for someone who holds them everywhere', async () => {
    signIn({ 'channels:write': ALL_CHANNELS, 'channels:deploy': ALL_CHANNELS, 'channels:delete': ALL_CHANNELS });
    await show(view);
    expect(await menuOf(MINE)).toEqual(EVERY_ACTION);
    expect(await menuOf(OTHER)).toEqual(EVERY_ACTION);
  });
});

it('the flat view says that the groups could not be read, which leaves someone with access to some of them without actions', async () => {
  signIn({ 'channels:deploy': ['g1'] });
  failing = '/channel-groups/memberships';
  await show('flat view');
  expect(await screen.findByText("Couldn't load the channel groups")).toBeTruthy();
  expect(await menuOf(MINE)).toEqual(['Edit', 'Messages', 'Export']);
  fireEvent.click(within(rowOf(MINE)).getByRole('checkbox'));
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Start' }).disabled).toBe(true);
  expect(screen.queryByText('You cannot deploy every selected channel: that requires channels:deploy on each')).toBeNull();
});

describe('the drag handle', () => {
  it('is on the channels that the reader may change', async () => {
    signIn({ 'channels:write': ['g1'] });
    await show('grouped view');
    expect(within(rowOf(MINE)).queryByRole('button', { name: 'Drag to change group' })).not.toBeNull();
    expect(within(rowOf(OTHER)).queryByRole('button', { name: 'Drag to change group' })).toBeNull();
  });
});

describe('the toolbar for selected channels', () => {
  const REFUSAL = 'You cannot deploy every selected channel: that requires channels:deploy on each';
  const select = (channel: string): void => { fireEvent.click(within(rowOf(channel)).getByRole('checkbox')); };
  const action = (name: string): HTMLButtonElement => screen.getByRole('button', { name });

  it('acts when the reader may deploy each of them', async () => {
    signIn({ 'channels:deploy': ['g1'] });
    await show('flat view');
    select(MINE);
    await waitFor(() => { expect(action('Start').disabled).toBe(false); });
    expect(screen.queryByText(REFUSAL)).toBeNull();
    fireEvent.click(action('Start'));
    await waitFor(() => { expect(post.mock.calls).toEqual([['/channels/c1/start']]); });
  });

  it('says why it does nothing when one of them is out of reach, and is itself again without it', async () => {
    signIn({ 'channels:deploy': ['g1'] });
    await show('flat view');
    select(MINE);
    select(OTHER);
    expect(await screen.findByText(REFUSAL)).toBeTruthy();
    for (const name of ['Deploy', 'Start', 'Stop', 'Undeploy']) expect(action(name).disabled).toBe(true);
    select(OTHER);
    await waitFor(() => { expect(action('Deploy').disabled).toBe(false); });
  });

  it('is not there for someone who may deploy nothing', async () => {
    signIn({ 'channels:write': ALL_CHANNELS });
    await show('flat view');
    select(MINE);
    expect(screen.queryByText('1 selected')).toBeNull();
  });
});

describe('Import', () => {
  it('needs channels:write, as New Channel does', async () => {
    signIn({ 'channels:deploy': ALL_CHANNELS });
    await show('flat view');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Import' }).disabled).toBe(true);
    expect(screen.getAllByLabelText('Requires channels:write permission')).toHaveLength(2);
  });

  it('is there for someone who may change the channels of one group', async () => {
    signIn({ 'channels:write': ['g1'] });
    await show('flat view');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Import' }).disabled).toBe(false);
  });
});
