// The schedule form: what is typed stays until it is saved (#657, D-441), and it asks only for what the person may read.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '../../../styles/theme.js';
import { signIn, signOut } from '../../../pages/__tests__/support/sign-in.js';
import { PrunerSection } from '../PrunerSection.js';

interface Schedule { readonly enabled: boolean; readonly cronExpression: string }
interface Revisions { readonly enabled: number; readonly cronExpression: number }
type Save = Partial<Schedule> & { readonly revisions: Partial<Revisions> };

const RUN = {
  channelsPruned: 2, totalDeleted: 9, failed: false, failedChannelIds: [], completedAt: '2026-11-25T03:00:00Z',
};
const CONFLICT = 'Setting "pruner.cron_expression" has been modified by another user';
const ok = (data: unknown): Response => Response.json({ success: true, data });

let stored: Schedule & { readonly revisions: Revisions; readonly lastRunAt: string | null; readonly lastRunResult: typeof RUN | null };
let requests: string[];
let saved: Save[];
/** Set, the answer to a save waits for it. */
let held: Promise<void> | null;
let client: QueryClient;

beforeEach(() => {
  stored = { enabled: true, cronExpression: '0 5 * * *', revisions: { enabled: 3, cronExpression: 7 }, lastRunAt: null, lastRunResult: null };
  requests = [];
  saved = [];
  held = null;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${new URL(url, 'http://server.test').pathname}`);
    if (method === 'PUT') {
      const body = JSON.parse(init?.body as string) as Save;
      saved.push(body);
      await held;
      const { revisions, ...change } = body;
      if (Object.entries(revisions).some(([field, read]) => stored.revisions[field as keyof Revisions] !== read)) {
        return Response.json({ success: false, error: { code: 'CONFLICT', message: CONFLICT } }, { status: 409 });
      }
      theirs(change);
    }
    return ok(stored);
  });
});
afterEach(() => { cleanup(); signOut(); vi.unstubAllGlobals(); });

/** Somebody else's save, as the server stores any. */
function theirs(change: Partial<Schedule>): void {
  const { enabled, cronExpression } = stored.revisions;
  stored = {
    ...stored, ...change,
    revisions: { enabled: enabled + (change.enabled === undefined ? 0 : 1), cronExpression: cronExpression + (change.cronExpression === undefined ? 0 : 1) },
  };
}

function show(): void {
  render(<ThemeProvider theme={lightTheme}><QueryClientProvider client={client}><PrunerSection /></QueryClientProvider></ThemeProvider>);
}
const cron = (): HTMLInputElement => screen.getByRole('textbox', { name: 'Cron Expression' });
const enabled = (): HTMLInputElement => screen.getByRole('switch', { name: 'Auto-prune enabled' });
const type = (value: string): void => { fireEvent.change(cron(), { target: { value } }); };
const press = (name: string): void => { fireEvent.click(screen.getByRole('button', { name })); };
const save = (): void => { press('Save Schedule'); };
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

  expect(await screen.findByText(/9 messages deleted/)).toBeTruthy();
  expect(cron().value).toBe('0 1 * * *');
  expect(enabled().checked).toBe(false);
  save();
  await screen.findByText('Schedule updated successfully');
  expect(saved).toEqual([{ enabled: false, cronExpression: '0 1 * * *', revisions: { enabled: 3, cronExpression: 7 } }]);
});

it('shows a change made elsewhere to the field nobody touched here, and does not undo it', async () => {
  await open();
  type('0 1 * * *');
  theirs({ enabled: false });
  await readAgain();

  await waitFor(() => { expect(enabled().checked).toBe(false); });
  save();
  await screen.findByText('Schedule updated successfully');
  expect(saved).toEqual([{ cronExpression: '0 1 * * *', revisions: { cronExpression: 7 } }]);
  expect(stored.enabled).toBe(false);
});

it('does not undo a change made elsewhere that this page has not read', async () => {
  await open();
  type('0 1 * * *');
  theirs({ enabled: false });
  save();
  await screen.findByText('Schedule updated successfully');
  expect(saved).toEqual([{ cronExpression: '0 1 * * *', revisions: { cronExpression: 7 } }]);
  expect(stored.enabled).toBe(false);
  expect(enabled().checked).toBe(false);
});

it('keeps what was typed over a change made elsewhere, shows that change, and saves over it only once it was seen (#655)', async () => {
  await open();
  type('0 1 * * *');
  theirs({ cronExpression: '0 9 * * *' });
  save();

  expect(await screen.findByText(`Failed to update schedule: ${CONFLICT}`)).toBeTruthy();
  expect(await screen.findByText('Cron Expression has been modified by another user. Stored now: 0 9 * * *')).toBeTruthy();
  expect(cron().value).toBe('0 1 * * *');
  type('0 1 * * 1');
  save();
  await waitFor(() => { expect(saved).toHaveLength(2); });
  await waitFor(() => { expect(cron().disabled).toBe(false); });
  expect(stored.cronExpression).toBe('0 9 * * *');

  press('Use stored value of Cron Expression');
  expect(cron().value).toBe('0 9 * * *');
  expect(document.activeElement).toBe(cron());
  expect(screen.queryByText(/modified by another user/)).toBeNull();
  type('0 1 * * *');
  save();
  await screen.findByText('Schedule updated successfully');
  expect(stored.cronExpression).toBe('0 1 * * *');
});

it('says so when a colleague turned the pruner on and off again meanwhile', async () => {
  await open();
  fireEvent.click(enabled());
  theirs({ enabled: false });
  theirs({ enabled: true });
  await readAgain();

  expect(await screen.findByText('Auto-prune enabled has been modified by another user. Stored now: on')).toBeTruthy();
  press('Use stored value of Auto-prune enabled');
  expect(enabled().checked).toBe(true);
  expect(document.activeElement).toBe(enabled());
});

it.each([
  ['a schedule', () => { type('0 1 * * *'); type('0 5 * * *'); }, { cronExpression: '0 9 * * *' }],
  ['the switch', () => { fireEvent.click(enabled()); fireEvent.click(enabled()); }, { enabled: false }],
])('follows the server again for %s that was put back by hand', async (_what, putBack, change) => {
  await open();
  putBack();
  theirs(change);
  await readAgain();

  await waitFor(() => { expect({ enabled: enabled().checked, cronExpression: cron().value }).toEqual({ enabled: true, cronExpression: '0 5 * * *', ...change }); });
  expect(screen.queryByText(/modified by another user/)).toBeNull();
});

it('has nothing to save until something differs from what is stored', async () => {
  await open();
  const disabled = (): boolean => screen.getByRole<HTMLButtonElement>('button', { name: 'Save Schedule' }).disabled;
  expect(disabled()).toBe(true);
  type('0 1 * * *');
  expect(disabled()).toBe(false);
  type('0 5 * * *');
  expect(disabled()).toBe(true);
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
  theirs({ cronExpression: '0 2 * * *' });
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
