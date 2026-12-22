import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '../../styles/theme.js';
import { CertificatesPage } from '../CertificatesPage.js';

const AT = '2026-11-25T12:00:00Z';
const SUMMARY = {
  id: 'aaaaaaaa-0000-4000-8000-00000000000a', name: 'lab-mtls', description: 'Lab interface', type: 'CLIENT',
  fingerprint: 'AB:CD', issuer: 'CN=Lab CA', subject: 'CN=lab-client',
  notBefore: AT, notAfter: '2036-11-25T12:00:00Z', createdAt: AT, updatedAt: AT, hasPrivateKey: true,
};
const OTHER = { ...SUMMARY, id: 'bbbbbbbb-0000-4000-8000-00000000000b', name: 'partner-ca', description: 'Partner', type: 'CA', hasPrivateKey: false };
const STORED_PEM = '-----BEGIN CERTIFICATE-----\nstored\n-----END CERTIFICATE-----';
const NEW_PEM = '-----BEGIN CERTIFICATE-----\nrenewed\n-----END CERTIFICATE-----';
const OTHER_PEM = '-----BEGIN CERTIFICATE-----\ncolleague\n-----END CERTIFICATE-----';
const NEW_KEY = '-----BEGIN PRIVATE KEY-----\nnew\n-----END PRIVATE KEY-----';
const KEPT = /A private key is stored/;

const ok = (data: unknown): Response => Response.json({ success: true, data });
const failed = (): Response => Response.json({ success: false, error: { code: 'INTERNAL', message: 'The database is down' } }, { status: 500 });

let stored: Record<string, typeof SUMMARY>;
let readDetail: (id: string) => Response | Promise<Response>;
let answerSave: (id: string) => Response | Promise<Response>;
let sent: { method: string; body: unknown }[];
let client: QueryClient;

const detail = (id: string): unknown => ({ ...stored[id], certificatePem: STORED_PEM });

beforeEach(() => {
  sent = [];
  stored = { [SUMMARY.id]: SUMMARY, [OTHER.id]: OTHER };
  readDetail = (id) => ok(detail(id));
  answerSave = (id) => ok(detail(id));
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const id = input.split('/').at(-1)!;
    if (init?.method === 'PUT' || init?.method === 'POST') {
      sent.push({ method: init.method, body: JSON.parse(init.body as string) });
      return answerSave(init.method === 'POST' ? SUMMARY.id : id);
    }
    return id === 'certificates' ? ok(Object.values(stored)) : readDetail(id);
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={lightTheme}><CertificatesPage /></ThemeProvider>
    </QueryClientProvider>,
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const CERT = 'Certificate PEM';
const KEY = 'Private Key PEM (optional)';
const field = (label: string): HTMLTextAreaElement => screen.getByLabelText<HTMLTextAreaElement>(label);
const type = (label: string, value: string): void => { fireEvent.change(field(label), { target: { value } }); };
const button = (name: string): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name });
const press = (name: string): void => { fireEvent.click(button(name)); };
const openEdit = async (row = 0): Promise<void> => {
  fireEvent.click((await screen.findAllByRole('button', { name: 'Edit certificate' }))[row]!);
};
const openRead = async (row = 0): Promise<void> => {
  await openEdit(row);
  await waitFor(() => { expect(field(CERT).value).toBe(STORED_PEM); });
};
const nextTask = async (): Promise<void> => {
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
};
const readAgain = async (): Promise<void> => {
  await act(async () => { await client.invalidateQueries(); });
  // The query client tells the page in a later task.
  await nextTask();
};
const saved = async (): Promise<unknown> => {
  await waitFor(() => { expect(sent).toHaveLength(1); });
  return sent[0]!.body;
};

it('leaves the stored private key and the certificate out of an update that did not touch them (#645)', async () => {
  await openRead();
  type('Description', 'Lab interface, renewed yearly');
  press('Update');

  expect(await saved()).toEqual({ description: 'Lab interface, renewed yearly' });
});

it('says that a private key is stored, and that none is', async () => {
  await openRead();
  expect(screen.getByText(KEPT)).toBeTruthy();
  press('Cancel');
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });

  await openRead(1);
  expect(screen.queryByText(KEPT)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Remove Private Key' })).toBeNull();
  expect(screen.getByText('No private key is stored.')).toBeTruthy();
});

it('shows in the list which certificates have a private key', async () => {
  const row = async (name: string): Promise<HTMLElement> => (await screen.findByText(name)).closest('tr')!;

  expect(within(await row('lab-mtls')).getByText('Stored')).toBeTruthy();
  expect(within(await row('partner-ca')).getByText('None')).toBeTruthy();
});

it('sends a private key that was typed', async () => {
  await openRead();
  type(KEY, NEW_KEY);
  press('Update');

  expect(await saved()).toEqual({ privateKeyPem: NEW_KEY });
});

it('leaves out a private key that was typed and cleared again', async () => {
  await openRead();
  type(KEY, NEW_KEY);
  type(KEY, '');
  type('Name', 'lab-mtls-2');
  press('Update');

  expect(await saved()).toEqual({ name: 'lab-mtls-2' });
});

it('sends a certificate that was changed, and says that the stored key stays with it', async () => {
  await openRead();
  expect(screen.queryByText(/issued for another key/)).toBeNull();
  type(CERT, NEW_PEM);
  expect(screen.getByText(/issued for another key/)).toBeTruthy();
  press('Update');

  expect(await saved()).toEqual({ certificatePem: NEW_PEM });
});

it('removes the private key only once that is confirmed, and keeps what was typed', async () => {
  answerSave = (id) => {
    stored = { ...stored, [id]: { ...stored[id]!, hasPrivateKey: false } };
    return ok(detail(id));
  };
  await openRead();
  type('Description', 'Trust only');
  press('Remove Private Key');
  press('Keep Key');
  await nextTask();
  expect(sent).toEqual([]);

  await waitFor(() => { button('Remove Private Key'); });
  press('Remove Private Key');
  press('Remove Key');

  expect(await saved()).toEqual({ privateKeyPem: null });
  await screen.findByText('No private key is stored.');
  expect(field('Description').value).toBe('Trust only');
});

it('says that a private key was removed even when the certificate cannot be read again', async () => {
  await openRead();
  readDetail = failed;
  answerSave = (id) => ok({ ...(detail(id) as object), hasPrivateKey: false });
  press('Remove Private Key');
  press('Remove Key');

  await screen.findByText('No private key is stored.');
});

it('says why a private key was not removed', async () => {
  answerSave = failed;
  await openRead();
  press('Remove Private Key');
  press('Remove Key');

  await screen.findByText('The database is down');
  expect(screen.getByText(KEPT)).toBeTruthy();
});

it('keeps a certificate that was typed when the stored one is read again', async () => {
  await openRead();
  type(CERT, NEW_PEM);
  type(KEY, NEW_KEY);
  readDetail = (id) => ok({ ...(detail(id) as object), certificatePem: OTHER_PEM, description: 'By a colleague' });
  await readAgain();

  expect(field('Description').value).toBe('By a colleague');
  expect(field(CERT).value).toBe(NEW_PEM);
  expect(field(KEY).value).toBe(NEW_KEY);
  press('Update');
  expect(await saved()).toEqual({ certificatePem: NEW_PEM, privateKeyPem: NEW_KEY });
});

it('does not save a value that was typed and put back over a newer one', async () => {
  await openRead();
  type('Description', 'Lab');
  type('Description', SUMMARY.description);
  readDetail = (id) => ok({ ...(detail(id) as object), description: 'By a colleague' });
  await readAgain();
  expect(field('Description').value).toBe('By a colleague');
  type('Name', 'lab-mtls-2');
  press('Update');

  expect(await saved()).toEqual({ name: 'lab-mtls-2' });
});

it('says that the certificate could not be read, takes none, and leaves it alone in an update', async () => {
  readDetail = failed;
  await openEdit();
  await screen.findByText('The database is down');
  expect(screen.queryByLabelText(CERT)).toBeNull();
  type('Description', 'Lab');
  press('Update');

  expect(await saved()).toEqual({ description: 'Lab' });
});

it('shows the certificate once a retry reads it', async () => {
  readDetail = failed;
  await openEdit();
  await screen.findByText('The database is down');
  readDetail = (id) => ok(detail(id));
  press('Retry');

  await waitFor(() => { expect(field(CERT).value).toBe(STORED_PEM); });
});

it('has nothing to update until something is changed, and takes no blank name or certificate', async () => {
  await openRead();
  expect(button('Update').disabled).toBe(true);
  type('Name', ' ');
  expect(button('Update').disabled).toBe(true);
  type('Name', 'lab-mtls-2');
  expect(button('Update').disabled).toBe(false);
  type(CERT, '');
  expect(button('Update').disabled).toBe(true);
});

it('takes no input and stays open while an update runs', async () => {
  answerSave = () => new Promise(() => undefined);
  await openRead();
  type('Description', 'Lab');
  press('Update');

  await waitFor(() => { expect(button('Cancel').disabled).toBe(true); });
  expect(field('Description').closest('[inert]')).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  await nextTask();
  // A closed dialog stays in the page while it fades, but forgets at once what was typed.
  expect(field('Description').value).toBe('Lab');
});

it('leaves what was typed for one certificate out of the next one', async () => {
  await openRead();
  type(KEY, NEW_KEY);
  press('Cancel');
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  await openRead(1);
  expect(field(KEY).value).toBe('');
  type('Description', 'Partner CA');
  press('Update');

  expect(await saved()).toEqual({ description: 'Partner CA' });
});

it('adds a certificate, with its key only when one was given', async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Add Certificate' }));
  type('Name', 'root');
  type(CERT, NEW_PEM);
  press('Create');

  expect(await saved()).toEqual({ name: 'root', type: 'CA', certificatePem: NEW_PEM });

  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  press('Add Certificate');
  type('Name', 'server');
  type('Description', 'With a key');
  type(CERT, NEW_PEM);
  type(KEY, NEW_KEY);
  press('Create');

  await waitFor(() => { expect(sent).toHaveLength(2); });
  expect(sent[1]!.body).toEqual({ name: 'server', description: 'With a key', type: 'CA', certificatePem: NEW_PEM, privateKeyPem: NEW_KEY });
});
