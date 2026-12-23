// Users without alerts:write are not offered the edit flow: the server rejects
// their saves, and the editor route is gated the same way.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme } from '../../styles/theme.js';

const ALL = ['alerts:read', 'alerts:write', 'alerts:delete'];
let granted: readonly string[] = ALL;
let total = 2;
const toggleMutate = vi.fn();
const deleteMutate = vi.fn();

const FAILURES = [
  { actionId: 'x1', at: '2026-12-22T08:00:00.000Z', attempts: 4, error: 'an earlier one' },
  { actionId: 'x2', at: '2026-12-22T09:00:00.000Z', attempts: 1, error: 'The mail server refused lead@example.test' },
];

function alert(id: string, name: string, enabled: boolean): Record<string, unknown> {
  return { id, name, description: null, triggerType: 'CHANNEL_ERROR', channelCount: 1, actionCount: 2, enabled, failures: id === 'a1' ? FAILURES : [] };
}

vi.mock('../../hooks/use-permissions.js', () => ({
  usePermissions: () => ({ has: (p: string) => granted.includes(p) }),
}));

vi.mock('../../hooks/use-alerts.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAlerts: () => ({
    data: { data: [alert('a1', 'Lab feed errors', true), alert('a2', 'Pharmacy down', false)], pagination: { total } },
    isLoading: false, error: null, isFetching: false, refetch: vi.fn(),
  }),
  useDeleteAlert: () => ({ mutate: deleteMutate, isPending: false }),
  useToggleAlertEnabled: () => ({ mutate: toggleMutate, isPending: false }),
}));

import { AlertsPage } from '../AlertsPage.js';

function renderPage(permissions: readonly string[] = ALL): void {
  granted = permissions;
  render(
    <ThemeProvider theme={darkTheme}>
      <QueryClientProvider client={new QueryClient()}><MemoryRouter><AlertsPage /></MemoryRouter></QueryClientProvider>
    </ThemeProvider>,
  );
}

beforeEach(() => { toggleMutate.mockReset(); deleteMutate.mockReset(); total = 2; });
afterEach(() => { cleanup(); });

describe('AlertsPage', () => {
  it('shows trigger types as sentence-case labels, not raw enums', () => {
    renderPage();
    expect(screen.getAllByText('Channel error')).toHaveLength(2);
    expect(screen.queryByText('CHANNEL_ERROR')).toBeNull();
  });

  it('MON-DLV-07: marks an alert that did not arrive, with the last cause, and no other (#336)', () => {
    renderPage();
    const failed = screen.getByRole('row', { name: /Lab feed errors/ });
    expect(within(failed).getByText('Not delivered')).toBeTruthy();
    expect(within(failed).getByText(/The mail server refused lead@example.test$/)).toBeTruthy();
    expect(screen.getAllByText('Not delivered')).toHaveLength(1);
  });

  it('toggles an alert with one click on its switch', () => {
    renderPage();
    fireEvent.click(screen.getByRole('switch', { name: 'Disable Lab feed errors' }));
    expect(toggleMutate).toHaveBeenCalledWith({ id: 'a1', enabled: false });
  });

  it('links the alert name to its editor', () => {
    renderPage();
    expect(screen.getByRole('link', { name: 'Pharmacy down' }).getAttribute('href')).toBe('/alerts/a2');
  });

  it('names the alert in the delete confirmation and deletes on confirm', () => {
    renderPage();
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete alert' })[1]!);
    expect(screen.getByText(/Delete the alert "Pharmacy down"/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(deleteMutate).toHaveBeenCalledWith('a2', expect.anything());
  });

  it('hides the pager for a short list and shows it once there is a second page', () => {
    renderPage();
    expect(screen.queryByText(/Rows per page/)).toBeNull();
    cleanup();
    total = 40;
    renderPage();
    expect(screen.getByText(/Rows per page/)).toBeTruthy();
  });

  it('offers edit to users with alerts:write', () => {
    renderPage(['alerts:read', 'alerts:write']);
    expect(screen.getAllByLabelText('Edit alert')).toHaveLength(2);
  });

  it('gives read-only users the list without edit, delete, links or a live switch', () => {
    renderPage(['alerts:read']);
    expect(screen.getByText('Lab feed errors')).toBeTruthy();
    expect(screen.queryByLabelText('Edit alert')).toBeNull();
    expect(screen.queryByLabelText('Delete alert')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Lab feed errors' })).toBeNull();
    expect((screen.getByRole('switch', { name: 'Disable Lab feed errors' }) as HTMLInputElement).disabled).toBe(true);
  });
});
