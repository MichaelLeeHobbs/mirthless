// #639, #660: the message browser, Traffic and the channel editor offer what the server lets the reader do with that channel, not with some channel.

import type { ReactElement } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { ThemeProvider } from '@mui/material/styles';
import { ALL_CHANNELS } from '@galvanigraph/core-models';
import { darkTheme } from '../../styles/theme.js';
import { ChannelEditorPage } from '../ChannelEditorPage.js';
import { MessageBrowserPage } from '../MessageBrowserPage.js';
import { TrafficPage } from '../TrafficPage.js';
import { signIn, signOut } from './support/sign-in.js';
import { storedChannel } from './support/stored-channel.js';

vi.mock('../../components/editors/monaco.js', async () => (await import('../../components/editors/__tests__/fake-monaco.js')).fakeMonacoModule());
vi.mock('@monaco-editor/react', async () => (await import('../../components/editors/__tests__/fake-monaco.js')).fakeMonacoReact);
vi.mock('../../lib/socket.js', () => ({ getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }) }));

const MINE = 'aaaaaaaa-0000-4000-8000-00000000000a';
const OTHER = 'bbbbbbbb-0000-4000-8000-00000000000b';
const AT = '2026-10-27T12:00:00Z';
const MEMBERSHIPS = '/channel-groups/memberships';
const group = (id: string, name: string): object => ({ id, name, description: null, revision: 1, memberCount: 1, createdAt: AT, updatedAt: AT });
const message = (channelId: string, channelName: string, messageId: number): object => ({
  channelId, channelName, messageId, receivedAt: AT, processed: true, metaDataId: 1, connectorName: 'HL7 out', status: 'ERROR', channelDeleted: false,
  connectors: [{ metaDataId: 1, connectorName: 'HL7 out', status: 'ERROR' }],
});
const detail = { messageId: 7, receivedAt: AT, processedAt: null, processed: true, lineage: { original: null, later: [], moreLater: false }, connectors: [{ metaDataId: 1, connectorName: 'HL7 out', status: 'ERROR', sendAttempts: 1, content: {} }] };
const page = (items: readonly object[]): object => ({ items, total: items.length, limit: 25, offset: 0, channelDeleted: false });

const ANSWERS: Readonly<Record<string, unknown>> = {
  '/channel-groups': [group('g1', 'Lab'), group('g2', 'Billing')],
  [MEMBERSHIPS]: [{ channelGroupId: 'g1', channelId: MINE }, { channelGroupId: 'g2', channelId: OTHER }],
  '/messages': page([message(MINE, 'lab-feed', 7), message(OTHER, 'billing-feed', 8)]),
  ...Object.fromEntries([[MINE, 'lab-feed'], [OTHER, 'billing-feed']].flatMap(([id = '', name = '']) => [
    [`/channels/${id}`, { ...storedChannel(id, name), sourceConnectorType: 'HTTP', sourceConnectorProperties: {} }],
    [`/channels/${id}/messages`, page([message(id, name, 7)])],
    [`/channels/${id}/messages/7`, detail],
    [`/channels/${id}/reprocess-jobs/latest`, null],
  ])),
};
let failing: readonly string[] = [];
let asked: string[] = [];

function answer(input: string): Promise<Response> {
  const path = input.replace('/api/v1', '').split('?')[0] ?? '';
  asked.push(path);
  return Promise.resolve(failing.includes(path)
    ? Response.json({ success: false, error: { code: 'INTERNAL', message: 'The server failed.' } }, { status: 500 })
    : Response.json({ success: true, data: path in ANSWERS ? ANSWERS[path] : [] }));
}

function open(path: string, address: string, element: ReactElement): void {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ThemeProvider theme={darkTheme}><RouterProvider router={createMemoryRouter([{ path, element }], { initialEntries: [address] })} /></ThemeProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  failing = [];
  asked = [];
  vi.stubGlobal('fetch', vi.fn(answer));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); signOut(); });

const enabled = (name: string, within_ = screen as Pick<typeof screen, 'getByRole'>): boolean => !within_.getByRole<HTMLButtonElement>('button', { name }).disabled;
const UNKNOWN = "Couldn't load the channel groups, so what you may do with these messages is not known";

describe('the message browser', () => {
  const ACTIONS = ['Reprocess matching', 'Reprocess', 'Delete', 'Delete message', 'Resend'];

  /** Opens message 7 of a channel and ticks it, and gives what is offered for it: at the top, in its details and for the selection. */
  async function offered(channelId: string): Promise<() => readonly boolean[]> {
    open('/channels/:id/messages', `/channels/${channelId}/messages`, <MessageBrowserPage />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select message 7' }));
    fireEvent.click(screen.getByRole('cell', { name: '7' }));
    await screen.findByRole('button', { name: 'Resend' });
    const selection = within(screen.getByRole('toolbar', { name: 'Bulk message actions' }));
    const outside = { getByRole: ((role: string, options: object) => screen.getAllByRole(role, options).find((b) => b.closest('[role="toolbar"]') === null)) as typeof screen.getByRole };
    return () => [...ACTIONS.map((name) => enabled(name, outside)), enabled('Reprocess', selection), enabled('Delete', selection)];
  }
  const all = (value: boolean): readonly boolean[] => [...ACTIONS, 'Reprocess', 'Delete'].map(() => value);

  it('offers the actions of someone who holds them on one group in the channels of that group', async () => {
    signIn({ 'messages:read': ALL_CHANNELS, 'messages:reprocess': ['g1'], 'messages:delete': ['g1'] });
    const now = await offered(MINE);
    await waitFor(() => { expect(now()).toEqual(all(true)); });
  });

  it('offers them none in the channels of another group, and says what is missing', async () => {
    signIn({ 'messages:read': ALL_CHANNELS, 'messages:reprocess': ['g1'], 'messages:delete': ['g1'] });
    const now = await offered(OTHER);
    expect(await screen.findAllByLabelText('Requires messages:reprocess permission on this channel')).toHaveLength(4);
    expect(screen.getAllByLabelText('Requires messages:delete permission on this channel')).toHaveLength(3);
    expect(now()).toEqual(all(false));
  });

  it('says that the groups could not be read, which leaves someone with access to some of them without actions, until Retry', async () => {
    signIn({ 'messages:read': ALL_CHANNELS, 'messages:reprocess': ['g1'], 'messages:delete': ['g1'] });
    failing = [MEMBERSHIPS];
    const now = await offered(MINE);
    expect(await screen.findByText(UNKNOWN)).toBeTruthy();
    expect(now()).toEqual(all(false));
    expect(screen.queryByLabelText(/^Requires /)).toBeNull();
    failing = [];
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => { expect(now()).toEqual(all(true)); });
    expect(screen.queryByText(UNKNOWN)).toBeNull();
  });

  it('needs no groups for someone who holds them everywhere', async () => {
    signIn({ 'messages:read': ALL_CHANNELS, 'messages:reprocess': ALL_CHANNELS, 'messages:delete': ALL_CHANNELS });
    failing = [MEMBERSHIPS];
    const now = await offered(OTHER);
    await waitFor(() => { expect(asked).toContain(MEMBERSHIPS); });
    expect(now()).toEqual(all(true));
    expect(screen.queryByText(UNKNOWN)).toBeNull();
  });
});

describe('Traffic', () => {
  const reprocess = (channel: string): boolean => enabled('Reprocess', within(screen.getByText(channel).closest('tr')!));

  it('offers to reprocess the messages of the channels where the reader may', async () => {
    signIn({ 'messages:read': ALL_CHANNELS, 'messages:reprocess': ['g1'] });
    open('/messages', '/messages', <TrafficPage />);
    await screen.findByText('lab-feed');
    await waitFor(() => { expect(reprocess('lab-feed')).toBe(true); });
    expect(reprocess('billing-feed')).toBe(false);
    expect(screen.getAllByLabelText('Requires messages:reprocess permission on this channel')).toHaveLength(1);
  });

  it('says that the groups could not be read', async () => {
    signIn({ 'messages:read': ALL_CHANNELS, 'messages:reprocess': ['g1'] });
    failing = [MEMBERSHIPS];
    open('/messages', '/messages', <TrafficPage />);
    expect(await screen.findByText(UNKNOWN)).toBeTruthy();
    expect([reprocess('lab-feed'), reprocess('billing-feed')]).toEqual([false, false]);
  });
});

describe('the channel editor', () => {
  const GROUP = { name: 'Channel Group' };
  async function edit(channelId: string): Promise<void> {
    open('/channels/:id', `/channels/${channelId}`, <ChannelEditorPage />);
    const name = await screen.findByRole('textbox', { name: /^Channel Name/ });
    fireEvent.change(name, { target: { value: 'renamed' } });
    await screen.findByRole('heading', { name: 'renamed' });
  }
  const groupChanges = (): boolean => screen.getByRole('combobox', GROUP).getAttribute('aria-disabled') !== 'true';

  it('saves, and changes the group of, a channel of the group where the reader may change channels', async () => {
    signIn({ 'channels:write': ['g1'] });
    await edit(MINE);
    await waitFor(() => { expect(enabled('Save')).toBe(true); });
    expect(groupChanges()).toBe(true);
  });

  it('does neither for a channel of another group, and says what is missing', async () => {
    signIn({ 'channels:write': ['g1'] });
    await edit(OTHER);
    expect(await screen.findByLabelText('Requires channels:write permission on this channel')).toBeTruthy();
    expect([enabled('Save'), groupChanges()]).toEqual([false, false]);
    expect(screen.getByRole('combobox', GROUP).textContent).toBe('Billing');
  });

  /** Opens the channel, or a new one, and gives what is offered on its Source and Scripts tabs. */
  async function tests(channelId?: string): Promise<{ readonly connection: () => boolean; readonly run: () => Promise<boolean> }> {
    if (channelId === undefined) open('/channels/new', '/channels/new', <ChannelEditorPage />);
    else await edit(channelId);
    fireEvent.click(await screen.findByRole('tab', { name: 'Source' }));
    await screen.findByRole('button', { name: 'Test Connection' });
    return {
      connection: () => enabled('Test Connection'),
      run: async () => {
        fireEvent.click(screen.getByRole('tab', { name: 'Scripts' }));
        fireEvent.click(await screen.findByRole('button', { name: /^Preprocessor/ }));
        await screen.findByRole('button', { name: 'Test run' });
        return enabled('Test run');
      },
    };
  }

  it('tests the connection and runs the scripts of a channel of the group where the reader may', async () => {
    signIn({ 'channels:write': ['g1'], 'channels:deploy': ['g1'] });
    const offered = await tests(MINE);
    await waitFor(() => { expect(offered.connection()).toBe(true); });
    expect(await offered.run()).toBe(true);
  });

  it('does neither for a channel of another group, and names the permission that each takes', async () => {
    signIn({ 'channels:write': ['g1'], 'channels:deploy': ['g1'] });
    const offered = await tests(OTHER);
    expect(await screen.findByLabelText('Requires channels:deploy permission on this channel')).toBeTruthy();
    expect(offered.connection()).toBe(false);
    expect(await offered.run()).toBe(false);
    // Save, and the test run of each of the four scripts.
    expect(screen.getAllByLabelText('Requires channels:write permission on this channel')).toHaveLength(5);
  });

  it('says why it can do neither when the groups could not be read', async () => {
    signIn({ 'channels:write': ['g1'], 'channels:deploy': ['g1'] });
    failing = [MEMBERSHIPS];
    const offered = await tests(MINE);
    expect(await screen.findByLabelText("Couldn't load the channel groups, so it is not known whether you may test a connection of this channel")).toBeTruthy();
    expect(offered.connection()).toBe(false);
    expect(await offered.run()).toBe(false);
    expect(screen.getAllByLabelText("Couldn't load the channel groups, so it is not known whether you may run a script of this channel")).toHaveLength(4);
  });

  it.each([
    ['everywhere', { 'channels:deploy': ALL_CHANNELS } as const, true, null],
    ['on some channels', { 'channels:deploy': ['g1'] } as const, false, 'Save the channel first: you hold channels:deploy on some channels only'],
    ['nowhere', {}, false, 'Requires channels:deploy permission'],
  ])('decides whether someone who may deploy %s tests a connection of a new channel, and names what is missing', async (_where, held, allowed, reason) => {
    signIn({ 'channels:write': ['g1'], ...held });
    const offered = await tests();
    expect(offered.connection()).toBe(allowed);
    if (reason !== null) expect(screen.getByLabelText(reason)).toBeTruthy();
    expect(await offered.run()).toBe(true);
  });

  it('says why it cannot save when the groups could not be read', async () => {
    signIn({ 'channels:write': ['g1'] });
    failing = [MEMBERSHIPS];
    await edit(MINE);
    expect(await screen.findByLabelText("Couldn't load the channel groups, so it is not known whether you may save this channel")).toBeTruthy();
    expect(enabled('Save')).toBe(false);
  });
});
