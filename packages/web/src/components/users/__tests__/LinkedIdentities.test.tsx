import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import type { LinkedIdentity } from '@galvanigraph/core-models';
import { lightTheme } from '../../../styles/theme.js';
import { LinkedIdentities } from '../LinkedIdentities.js';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock('../../../api/client.js', () => ({ api }));

const LINK: LinkedIdentity = { id: 'l1', issuer: 'https://login.hospital.example', subject: 'subject-17', linkedBy: 'admin', createdAt: '2026-12-01T08:00:00.000Z' };
const ISSUER = 'https://login.hospital.example';
const done = { success: true, data: undefined };
let links: readonly LinkedIdentity[] = [];
let issuer: string | null = null;

beforeEach(() => { api.post.mockReset().mockResolvedValue(done); api.delete.mockReset().mockResolvedValue(done); });
afterEach(cleanup);

function open(on: boolean, held: readonly LinkedIdentity[], hasPassword = true): void {
  links = held;
  issuer = on ? ISSUER : null;
  api.get.mockReset().mockImplementation(() => Promise.resolve({ success: true, data: { issuer, links } }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<ThemeProvider theme={lightTheme}><QueryClientProvider client={client}><LinkedIdentities userId="u7" username="kpatel" hasPassword={hasPassword} /></QueryClientProvider></ThemeProvider>);
}

it('is not there while single sign-on is off and nobody is linked', async () => {
  open(false, []);
  await waitFor(() => { expect(api.get).toHaveBeenCalledTimes(1); });
  await Promise.resolve();
  expect(screen.queryByText('Single sign-on')).toBeNull();
});

it('still shows a link, to be removed, while single sign-on is off', async () => {
  open(false, [LINK]);
  expect(await screen.findByText('subject-17')).toBeTruthy();
  expect(screen.getByText(/by admin$/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Link' })).toBeNull();
});

it.each([[true, false], [false, true]])('says that nothing is left to sign in with only for someone without a password (has one: %s)', async (hasPassword, said) => {
  open(true, [LINK], hasPassword);
  fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
  expect(screen.getByRole('dialog').textContent.includes('cannot sign in at all')).toBe(said);
});

it('links the ID that was typed, and shows it', async () => {
  open(true, []);
  fireEvent.change(await screen.findByLabelText('ID at the provider'), { target: { value: ' subject-17 ' } });
  links = [LINK];
  fireEvent.click(screen.getByRole('button', { name: 'Link' }));
  expect(await screen.findByText('subject-17')).toBeTruthy();
  expect(api.post).toHaveBeenCalledWith('/users/u7/identities', { issuer: ISSUER, subject: 'subject-17' });
  expect(screen.getByLabelText<HTMLInputElement>('ID at the provider').value).toBe('');
});

it('keeps the ID that the server refused, with the reason', async () => {
  open(true, []);
  api.post.mockResolvedValue({ success: false, error: { code: 'CONFLICT', message: 'This ID is linked to another account already' } });
  fireEvent.change(await screen.findByLabelText('ID at the provider'), { target: { value: 'subject-17' } });
  fireEvent.click(screen.getByRole('button', { name: 'Link' }));
  expect(await screen.findByText('This ID is linked to another account already')).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>('ID at the provider').value).toBe('subject-17');
});

it('says which provider an ID is for, and drops an ID typed for one that is not set any more', async () => {
  open(true, []);
  api.post.mockResolvedValue({ success: false, error: { code: 'CONFLICT', message: 'Single sign-on is set to https://other.example now' } });
  fireEvent.change(await screen.findByLabelText('ID at the provider'), { target: { value: 'subject-17' } });
  expect(screen.getByText(ISSUER)).toBeTruthy();
  issuer = 'https://other.example';
  fireEvent.click(screen.getByRole('button', { name: 'Link' }));
  expect(await screen.findByText('https://other.example')).toBeTruthy();
  expect(screen.getByText('Single sign-on is set to https://other.example now')).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>('ID at the provider').value).toBe('');
});

it('removes a link only after it was asked', async () => {
  open(true, [LINK]);
  fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
  expect(api.delete).not.toHaveBeenCalled();
  links = [];
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove' }));
  await waitFor(() => { expect(screen.queryByText('subject-17')).toBeNull(); });
  expect(api.delete).toHaveBeenCalledWith('/users/u7/identities/l1');
});
