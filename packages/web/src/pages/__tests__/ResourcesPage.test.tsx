import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import { PERMISSIONS } from '@galvanigraph/core-models';
import { lightTheme } from '../../styles/theme.js';
import { useAuthStore } from '../../stores/auth.store.js';
import { ResourcesPage } from '../ResourcesPage.js';

const AT = '2026-11-25T12:00:00Z';
const SUMMARY = { id: 'aaaaaaaa-0000-4000-8000-00000000000a', name: 'facility-codes.csv', description: 'Codes', mimeType: 'text/csv', sizeBytes: 8, createdAt: AT, updatedAt: AT };
const STORED = 'A,North\n';
const OTHER = { ...SUMMARY, id: 'bbbbbbbb-0000-4000-8000-00000000000b', name: 'units.txt', description: 'Units' };

const found = (content: string): Response => Response.json({ success: true, data: { ...SUMMARY, content } });
const failed = (): Response => Response.json({ success: false, error: { code: 'INTERNAL', message: 'The database is down' } }, { status: 500 });

let readContent: (path: string) => Response | Promise<Response>;
let sent: unknown[];
let client: QueryClient;

beforeEach(() => {
  sent = [];
  readContent = () => found(STORED);
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    if (init?.method === 'PUT' || init?.method === 'POST') {
      sent.push(JSON.parse(init.body as string));
      return found(STORED);
    }
    return input.endsWith('/resources') ? Response.json({ success: true, data: [SUMMARY, OTHER] }) : readContent(input);
  }));
  useAuthStore.setState({
    user: { id: 'u1', username: 'admin', email: 'admin@example.org', role: 'admin', permissions: Object.values(PERMISSIONS) },
    accessToken: 'token', isAuthenticated: true,
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={lightTheme}><ResourcesPage /></ThemeProvider>
    </QueryClientProvider>,
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });
});

const field = (label: string): HTMLTextAreaElement => screen.getByLabelText<HTMLTextAreaElement>(label);
const type = (label: string, value: string): void => { fireEvent.change(field(label), { target: { value } }); };
const press = (name: string): void => { fireEvent.click(screen.getByRole('button', { name })); };
const openEdit = async (row = 0): Promise<void> => { fireEvent.click((await screen.findAllByRole('button', { name: 'Edit resource' }))[row]!); };
const readAgain = async (): Promise<void> => {
  await act(async () => { await client.invalidateQueries(); });
  // The query client tells the page in a later task.
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
};
const saved = async (): Promise<unknown> => {
  await waitFor(() => { expect(sent).toHaveLength(1); });
  return sent[0];
};

it('leaves the content alone when a resource is updated before its content was read (#634)', async () => {
  readContent = () => new Promise(() => undefined);
  await openEdit();
  expect(field('Content').disabled).toBe(true);
  type('Description', 'Facility codes');
  press('Update');

  expect(await saved()).toEqual({ description: 'Facility codes' });
});

it('says that the content could not be read, takes none, and leaves it alone in an update (#634)', async () => {
  readContent = failed;
  await openEdit();
  await screen.findByText('The database is down');
  expect(screen.queryByLabelText('Content')).toBeNull();
  type('Description', 'Facility codes');
  press('Update');

  expect(await saved()).toEqual({ description: 'Facility codes' });
});

it('shows the content once a retry reads it, and keeps what was typed meanwhile', async () => {
  readContent = failed;
  await openEdit();
  await screen.findByText('The database is down');
  type('Description', 'Facility codes');
  readContent = () => found(STORED);
  press('Retry');

  await waitFor(() => { expect(field('Content').value).toBe(STORED); });
  expect(field('Description').value).toBe('Facility codes');
});

it('says that content read earlier could not be read again, and still shows it', async () => {
  await openEdit();
  await waitFor(() => { expect(field('Content').value).toBe(STORED); });
  readContent = failed;
  await readAgain();

  expect(screen.getByText("Couldn't check for newer content")).toBeTruthy();
  expect(field('Content').value).toBe(STORED);
});

it('leaves what was typed for one resource and discarded out of the next one', async () => {
  readContent = (path) => found(path.endsWith(OTHER.id) ? 'mg\n' : STORED);
  await openEdit();
  await waitFor(() => { expect(field('Content').value).toBe(STORED); });
  type('Content', 'B,South\n');
  press('Cancel');
  press('Discard');
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  await openEdit(1);
  await waitFor(() => { expect(field('Content').value).toBe('mg\n'); });
  type('Description', 'Units of measure');
  press('Update');

  expect(await saved()).toEqual({ description: 'Units of measure' });
});

it('sends the content that was typed, an empty one too', async () => {
  await openEdit();
  await waitFor(() => { expect(field('Content').value).toBe(STORED); });
  type('Content', '');
  press('Update');

  expect(await saved()).toEqual({ content: '' });
});

it('keeps content that was typed when the resource is read again', async () => {
  await openEdit();
  await waitFor(() => { expect(field('Content').value).toBe(STORED); });
  type('Content', 'B,South\n');
  readContent = () => found('C,East\n');
  await readAgain();

  expect(field('Content').value).toBe('B,South\n');
});

it('sends no value that was typed and put back, and has nothing to update then', async () => {
  await openEdit();
  await waitFor(() => { expect(field('Content').value).toBe(STORED); });
  type('Name', 'codes.csv');
  type('Content', 'B,South\n');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Update' }).disabled).toBe(false);
  type('Name', SUMMARY.name);
  type('Content', STORED);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Update' }).disabled).toBe(true);
  readContent = () => found('C,East\n');
  await readAgain();

  expect(field('Content').value).toBe('C,East\n');
  type('MIME Type', 'text/plain');
  press('Update');
  expect(await saved()).toEqual({ mimeType: 'text/plain' });
});

it('keeps the line ends that the content had when it is edited (#646)', async () => {
  readContent = () => found('MSH|LAB\rPID|1\r');
  await openEdit();
  await waitFor(() => { expect(field('Content').value).toBe('MSH|LAB\nPID|1\n'); });
  expect(screen.queryByText(/mixes line ends/)).toBeNull();
  type('Content', 'MSH|LAB\nPID|2\n');
  press('Update');

  expect(await saved()).toEqual({ content: 'MSH|LAB\rPID|2\r' });
});

it('says of content with several kinds of line end what an edit makes of them', async () => {
  readContent = () => found('A,North\r\nB,South\n');
  await openEdit();

  expect(await screen.findByText('This text mixes line ends. Once you change it, all of them are saved as LF.')).toBeTruthy();
});

it('creates a resource with the content typed, and starts the next one empty', async () => {
  await screen.findByText(SUMMARY.name);
  press('Create Resource');
  type('Name', 'units.txt');
  type('Content', 'mg');
  press('Create');

  expect(await saved()).toEqual({ name: 'units.txt', description: '', mimeType: 'text/plain', content: 'mg' });
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  press('Create Resource');
  expect(field('Content').value).toBe('');
});
