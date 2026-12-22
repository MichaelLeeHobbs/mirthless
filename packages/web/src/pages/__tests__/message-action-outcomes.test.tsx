// #685, #687: a message can have been sent again although no answer says so. #689: what became of a change is said after the page was left too. Each is said once.

import type { ReactElement } from 'react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { ThemeProvider } from '@mui/material/styles';
import { ALL_CHANNELS } from '@galvanigraph/core-models';
import { darkTheme } from '../../styles/theme.js';
import { QueryProvider, queryClient } from '../../providers/QueryProvider.js';
import { useNotificationStore } from '../../stores/notification.store.js';
import { MessageBrowserPage } from '../MessageBrowserPage.js';
import { TrafficPage } from '../TrafficPage.js';
import { signIn, signOut } from './support/sign-in.js';
import { storedChannel } from './support/stored-channel.js';

vi.mock('../../lib/socket.js', () => ({ getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }) }));

const CHANNEL = 'aaaaaaaa-0000-4000-8000-00000000000a';
const AT = '2026-10-27T12:00:00Z';
const connector = { metaDataId: 1, connectorName: 'HL7 out', status: 'ERROR' };
const message = (messageId: number): object => ({ channelId: CHANNEL, channelName: 'lab-feed', messageId, receivedAt: AT, processed: true, ...connector, channelDeleted: false, connectors: [connector] });
const FOUND = { items: [message(7), message(8), message(9)], total: 3, limit: 25, offset: 0, channelDeleted: false };
const READS: Readonly<Record<string, unknown>> = {
  '/messages': FOUND,
  [`/channels/${CHANNEL}`]: storedChannel(CHANNEL, 'lab-feed'),
  [`/channels/${CHANNEL}/messages`]: FOUND,
  [`/channels/${CHANNEL}/messages/7`]: { messageId: 7, receivedAt: AT, processedAt: null, processed: true, connectors: [{ ...connector, sendAttempts: 1, content: {} }] },
};

const refusal = (code: string, text: string, status: number): (() => Promise<Response>) => () => Promise.resolve(Response.json({ success: false, error: { code, message: text } }, { status }));
const FAILED = refusal('INTERNAL', 'The server failed.', 500);
const REFUSED = refusal('CONFLICT', 'Channel is STOPPED.', 409);
const LOST = (): Promise<Response> => Promise.reject(new TypeError('Failed to fetch'));

let change: () => Promise<Response>;
let reads: string[];

beforeEach(() => {
  // The store takes the same text within 1.5 s for a repeat of it.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2000 });
  reads = [];
  signIn({ 'messages:read': ALL_CHANNELS, 'messages:reprocess': ALL_CHANNELS, 'messages:delete': ALL_CHANNELS });
  vi.stubGlobal('fetch', (input: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === 'POST' || init?.method === 'DELETE') return change();
    const path = input.replace('/api/v1', '').split('?')[0] ?? '';
    reads.push(path);
    return Promise.resolve(Response.json({ success: true, data: READS[path] ?? [] }));
  });
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  signOut();
  useNotificationStore.setState({ notifications: [] });
});
afterAll(() => { vi.useRealTimers(); });

function open(path: string, address: string, element: ReactElement): void {
  render(
    <QueryProvider>
      <ThemeProvider theme={darkTheme}><RouterProvider router={createMemoryRouter([{ path, element }], { initialEntries: [address] })} /></ThemeProvider>
    </QueryProvider>,
  );
}

async function confirm(name: string): Promise<void> {
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name }));
}

async function openBrowser(): Promise<void> {
  open('/channels/:id/messages', `/channels/${CHANNEL}/messages`, <MessageBrowserPage />);
  await screen.findByRole('checkbox', { name: 'Select message 7' });
}

async function pressForMessage7(name: string): Promise<void> {
  await openBrowser();
  fireEvent.click(screen.getByRole('cell', { name: '7' }));
  fireEvent.click((await screen.findAllByRole('button', { name }))[0]!);
  await confirm(name);
}

const fromTheBrowser = (): Promise<void> => pressForMessage7('Reprocess');
const deleteMessage7 = (): Promise<void> => pressForMessage7('Delete');
const resend = (): Promise<void> => pressForMessage7('Resend');

async function pressInTraffic(messageId: number): Promise<void> {
  fireEvent.click(within((await screen.findByRole('cell', { name: String(messageId) })).closest('tr')!).getByRole('button', { name: 'Reprocess' }));
}

async function fromTraffic(): Promise<void> {
  open('/messages', '/messages', <TrafficPage />);
  await pressInTraffic(7);
}

async function pressForTheSelection(name: string): Promise<void> {
  await openBrowser();
  for (const id of [7, 8, 9]) fireEvent.click(screen.getByRole('checkbox', { name: `Select message ${String(id)}` }));
  fireEvent.click(within(screen.getByRole('toolbar', { name: 'Bulk message actions' })).getByRole('button', { name }));
  await confirm(name);
}

const fromTheSelection = (): Promise<void> => pressForTheSelection('Reprocess');
const deleteTheSelection = (): Promise<void> => pressForTheSelection('Delete');

const said = (): readonly string[] => useNotificationStore.getState().notifications.map((n) => `${n.severity}: ${n.message}`);
/** What is said, once whatever else would be said has had its time. */
async function saidInAll(): Promise<readonly string[]> {
  await waitFor(() => { expect(said()).not.toEqual([]); });
  await act(async () => { await Promise.resolve(); });
  return said();
}

const NOT_KNOWN = 'error: It is not known whether message 7 was reprocessed. Look for a new message in the channel before you reprocess it again.';
const NONE_KNOWN = 'error: It is not known which of the 3 messages were reprocessed. Look for new messages in the channel before you reprocess them again.';

describe.each([
  ['the message browser', fromTheBrowser, `/channels/${CHANNEL}/messages`, NOT_KNOWN, 'error: Message 7 was not reprocessed: Channel is STOPPED.'],
  ['Traffic', fromTraffic, '/messages', NOT_KNOWN, 'error: Message 7 was not reprocessed: Channel is STOPPED.'],
  ['a selection', fromTheSelection, `/channels/${CHANNEL}/messages`, NONE_KNOWN, 'error: Bulk reprocess failed: Channel is STOPPED.'],
])('reprocessing from %s', (_from, start, list, notKnown, refused) => {
  it.each([['the server failed', FAILED], ['nobody answered', LOST]])('says that it is not known, and reads the list again, when %s', async (_when, answer) => {
    change = (): Promise<Response> => { reads = []; return answer(); };
    await start();

    expect(await saidInAll()).toEqual([notKnown]);
    await waitFor(() => { expect(reads).toContain(list); });
  });

  it('says that it was not done when it was refused', async () => {
    change = REFUSED;
    await start();

    expect(await saidInAll()).toEqual([refused]);
  });
});

/** Answers each request when told to. */
function heldAnswers(data: unknown): () => void {
  const release: Array<() => void> = [];
  change = (): Promise<Response> => new Promise((resolve) => { release.push(() => { resolve(Response.json({ success: true, data })); }); });
  return () => { for (const answer of release) answer(); };
}

it.each([['is still open', false], ['was left before the answer', true]])('names the messages of a selection of which it is not known, apart from those that failed, when the page %s', async (_when, left) => {
  const results = [{ messageId: 7, newMessageId: 10 }, { messageId: 8, error: 'The server failed.', code: 'INTERNAL' }, { messageId: 9, error: 'Raw content not found', code: 'NOT_FOUND' }];
  const answer = heldAnswers({ requested: 3, reprocessed: 1, results });
  await fromTheSelection();
  if (left) cleanup();
  await act(async () => { answer(); await Promise.resolve(); });

  expect(await saidInAll()).toEqual(['warning: Reprocessed 1/3; 1 failed. It is not known whether these were reprocessed: #8. Look for new messages in the channel before you reprocess them again.']);
});

it('says of each of two messages reprocessed at once in Traffic that it was', async () => {
  const answer = heldAnswers({ messageId: 7, newMessageId: 10 });
  await fromTraffic();
  await pressInTraffic(8);
  await act(async () => { answer(); await Promise.resolve(); });

  await waitFor(() => { expect(said()).toEqual(['success: Message 7 reprocessed', 'success: Message 8 reprocessed']); });
});

describe.each([
  ['resending a message', resend, { messageId: 7, metaDataId: 1, status: 'QUEUED' }, 'success: Message 7 was queued again for destination 1'],
  ['deleting a message', deleteMessage7, { deletedCount: 1, refusedIds: [] }, 'success: Deleted 1 message(s)'],
  ['deleting a selection', deleteTheSelection, { deletedCount: 2, refusedIds: [8] }, 'warning: Deleted 2 message(s). Still being processed or sent, so not deleted: #8'],
])('%s', (_what, start, data, outcome) => {
  it.each([['is still open', false], ['was left before the answer', true]])('says what became of it, once, when the page %s', async (_when, left) => {
    const answer = heldAnswers(data);
    await start();
    if (left) cleanup();
    await act(async () => { answer(); await Promise.resolve(); });

    expect(await saidInAll()).toEqual([outcome]);
  });
});

describe('resending a message to a destination', () => {
  it.each([['the server failed', FAILED], ['nobody answered', LOST]])('says that it is not known, and reads the message again, when %s', async (_when, answer) => {
    change = (): Promise<Response> => { reads = []; return answer(); };
    await resend();

    expect(await saidInAll()).toEqual(['error: It is not known whether message 7 was queued again for destination 1. If neither its status nor Events shows it, ask the receiver before you resend it.']);
    await waitFor(() => { expect(reads).toContain(`/channels/${CHANNEL}/messages/7`); });
  });

  it('says that it was not done when it was refused', async () => {
    change = REFUSED;
    await resend();

    expect(await saidInAll()).toEqual(['error: Message 7 was not queued again for destination 1: Channel is STOPPED.']);
  });
});

it('closes the details of a message that was deleted', async () => {
  change = (): Promise<Response> => Promise.resolve(Response.json({ success: true, data: { deletedCount: 1, refusedIds: [] } }));
  await deleteMessage7();

  expect(screen.getByText('Message #7')).toBeTruthy();
  await waitFor(() => { expect(screen.queryByText('Message #7')).toBeNull(); }, { timeout: 5000 });
});

it.each([['a message', deleteMessage7], ['a selection', deleteTheSelection]])('says why %s was not deleted, and reads the list again', async (_what, start) => {
  change = (): Promise<Response> => { reads = []; return REFUSED(); };
  await start();

  expect(await saidInAll()).toEqual(['error: Delete failed: Channel is STOPPED.']);
  await waitFor(() => { expect(reads).toContain(`/channels/${CHANNEL}/messages`); });
});

it('says that a message was reprocessed after the message browser was left', async () => {
  const answer = heldAnswers({ messageId: 7, newMessageId: 10 });
  await fromTheBrowser();
  cleanup();
  await act(async () => { answer(); await Promise.resolve(); });

  expect(await saidInAll()).toEqual(['success: Message 7 reprocessed']);
});
