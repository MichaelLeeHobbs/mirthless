import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import { useAuthStore } from '../../../stores/auth.store.js';
import { lightTheme } from '../../../styles/theme.js';
import { UserDialog } from '../UserDialog.js';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../../api/client.js', () => ({ api }));
vi.mock('../RoleAccessSection.js', () => ({ RoleAccessSection: () => null }));

const ISSUER = 'https://login.hospital.example';
const onSave = vi.fn();

afterEach(() => { cleanup(); onSave.mockReset(); });

function openNew(issuer: string | null): void {
  useAuthStore.getState().setAuth({ id: 'me', username: 'admin', email: 'a@example.test', role: 'admin', permissions: [] }, 'token');
  api.get.mockReset().mockResolvedValue({ success: true, data: { issuer, links: [] } });
  render(
    <ThemeProvider theme={lightTheme}><QueryClientProvider client={new QueryClient()}>
      <UserDialog open user={null} isSelf={false} onClose={vi.fn()} onSave={onSave} error={null} saving={false} />
    </QueryClientProvider></ThemeProvider>,
  );
  fireEvent.change(screen.getByLabelText(/^Username/), { target: { value: 'kpatel' } });
  fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: 'k@example.test' } });
}

const create = (): HTMLButtonElement => screen.getByRole('button', { name: 'Create' });

it('makes a user who signs in with single sign-on only, from their ID', async () => {
  openNew(ISSUER);
  fireEvent.click(await screen.findByRole('radio', { name: 'Single sign-on only' }));
  expect(create().disabled).toBe(true);
  fireEvent.change(screen.getByLabelText(/^ID at the provider/), { target: { value: ' subject-17 ' } });

  fireEvent.click(create());

  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ username: 'kpatel', link: { issuer: ISSUER, subject: 'subject-17' } }));
});

it('asks for a password first, and sends no link then', async () => {
  openNew(ISSUER);
  await screen.findByRole('radio', { name: 'Single sign-on only' });
  fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: 'horse-battery-7' } });

  fireEvent.click(create());

  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ password: 'horse-battery-7', link: null }));
});

it('offers no choice while single sign-on is off', async () => {
  openNew(null);
  await vi.waitFor(() => { expect(api.get).toHaveBeenCalled(); }, { timeout: 5000 });
  expect(screen.queryByRole('radio')).toBeNull();
  expect(screen.getByLabelText(/^Password/)).toBeTruthy();
});
