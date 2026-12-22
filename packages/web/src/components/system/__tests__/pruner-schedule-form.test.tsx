// The schedule form: what is typed stays until it is saved (#657, D-441), and it asks only for what the person may read.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '../../../styles/theme.js';
import { signIn, signOut } from '../../../pages/__tests__/support/sign-in.js';
import { PrunerSection } from '../PrunerSection.js';

interface Schedule { readonly enabled: boolean; readonly cronExpression: string }

const RUN = {
  channelsPruned: 2, totalDeleted: 9, expiredRecordsDeleted: 4, failed: false, failedChannelIds: [],
  expiredRecordsComplete: true, expiredRecordsFailed: false, completedAt: '2026-11-25T03:00:00Z',
};
const ok = (data: unknown): Response => Response.json({ success: true, data });

let stored: Schedule & { readonly lastRunAt: string | null; readonly lastRunResult: typeof RUN | null };
let requests: string[];
let saved: Schedule[];
/** Set, the answer to a save waits for it. */
let held: Promise<void> | null;
let client: QueryClient;

beforeEach(() => {
  stored = { enabled: true, cronExpression: '0 5 * * *', lastRunAt: null, lastRunResult: null };
  requests = [];
  saved = [];
  held = null;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${new URL(url, 'http://server.test').pathname}`);
    if (method === 'PUT') {
      const body = JSON.parse(init?.body as string) as Schedule;
      saved.push(body);
      await held;
      stored = { ...stored, ...body };
    }
    return ok(stored);
  });
});
afterEach(() => { cleanup(); signOut(); vi.unstubAllGlobals(); });

function show(): void {
  render(<ThemeProvider theme={lightTheme}><QueryClientProvider client={client}><PrunerSection /></QueryClientProvider></ThemeProvider>);
}
const cron = (): HTMLInputElement => screen.getByRole('textbox', { name: 'Cron Expression' });
const enabled = (): HTMLInputElement => screen.getByRole('switch', { name: 'Auto-prune enabled' });
const type = (value: string): void => { fireEvent.change(cron(), { target: { value } }); };
const save = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Save Schedule' })); };
const readAgain = (): Promise<void> => act(async () => { await client.refetchQueries({ type: 'active' }); });

async function open(): Promise<void> {
  signIn({ 'settings:read': 'all', 'settings:write': 'all' });
  show();
  await screen.findByRole('textbox', { name: 'Cron Expression' });
}

it('keeps an unsaved schedule when a run ends, and saves it', async () => {
  await open();
  type('0 1 * * *');
  fireEvent.click(enabled());
  stored = { ...stored, lastRunResult: RUN };
  await readAgain();

  expect(await screen.findByText(/9 messages and 4 expired/)).toBeTruthy();
  expect(cron().value).toBe('0 1 * * *');
  expect(enabled().checked).toBe(false);
  save();
  await screen.findByText('Schedule updated successfully');
  expect(saved).toEqual([{ enabled: false, cronExpression: '0 1 * * *' }]);
});

it('shows a change made elsewhere to the field nobody touched here, and does not undo it', async () => {
  await open();
  type('0 1 * * *');
  stored = { ...stored, enabled: false };
  await readAgain();

  await waitFor(() => { expect(enabled().checked).toBe(false); });
  save();
  await screen.findByText('Schedule updated successfully');
  expect(saved).toEqual([{ enabled: false, cronExpression: '0 1 * * *' }]);
});

it('does not undo a change made elsewhere that this page has not read', async () => {
  await open();
  type('0 1 * * *');
  stored = { ...stored, enabled: false };
  save();
  await screen.findByText('Schedule updated successfully');
  expect(saved).toEqual([{ enabled: false, cronExpression: '0 1 * * *' }]);
});

it('takes no input while it saves, and follows the server again after it', async () => {
  await open();
  let release = (): void => undefined;
  held = new Promise((resolve) => { release = resolve; });
  type('0 1 * * *');
  save();
  await waitFor(() => { expect(cron().disabled).toBe(true); });
  expect(enabled().disabled).toBe(true);
  await act(async () => { release(); });

  await waitFor(() => { expect(cron().disabled).toBe(false); });
  expect(cron().value).toBe('0 1 * * *');
  stored = { ...stored, cronExpression: '0 2 * * *' };
  await readAgain();
  await waitFor(() => { expect(cron().value).toBe('0 2 * * *'); });
});

it('asks for nothing without settings:read, and says which permission it takes', () => {
  signIn({ 'system:info': 'all' });
  show();

  expect(screen.getByText('Seeing the schedule requires settings:read permission')).toBeTruthy();
  expect(requests).toEqual([]);
  expect(screen.queryByRole('button')).toBeNull();
});
