import { useState } from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { act, render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router';
import { ThemeProvider } from '@mui/material/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { lightTheme } from '../../../styles/theme.js';
import { AppLayout } from '../AppLayout.js';
import { ProtectedRoute } from '../ProtectedRoute.js';
import { useUiStore } from '../../../stores/ui.store.js';
import { useAuthStore } from '../../../stores/auth.store.js';
import { useNotificationStore } from '../../../stores/notification.store.js';
import { UNIT_WAIT } from '../../../../../test-limits.js';

function setViewport(matches: boolean): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches, media: query, onchange: null,
    addListener: (): void => undefined, removeListener: (): void => undefined,
    addEventListener: (): void => undefined, removeEventListener: (): void => undefined,
    dispatchEvent: (): boolean => false,
  }));
}

function renderLayout(path = '/', client = new QueryClient()): void {
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={lightTheme}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route element={<AppLayout />}>
              <Route path="*" element={<div>Page body</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

describe('AppLayout navigation drawer', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    useUiStore.setState({ sidebarOpen: true });
  });

  it('starts closed on a phone so it does not cover the page', () => {
    setViewport(true);
    renderLayout();
    expect(screen.getByText('Page body')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Dashboard' })).toBeNull();
  });

  it('opens with labels from the menu button on a phone', () => {
    setViewport(true);
    renderLayout();
    fireEvent.click(screen.getByLabelText('toggle sidebar'));
    expect(screen.getByRole('link', { name: 'Dashboard' })).toBeTruthy();
  });

  it('shows the labelled sidebar on a desktop by default', () => {
    setViewport(false);
    renderLayout();
    expect(screen.getByRole('link', { name: 'Dashboard' })).toBeTruthy();
  });
});

describe('AppLayout jump-to command bar', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('opens from the header button', () => {
    setViewport(false);
    renderLayout();
    fireEvent.click(screen.getByRole('button', { name: /Jump to a page or action/ }));
    expect(screen.getByRole('combobox', { name: 'Jump to' })).toBeTruthy();
  });

  it('opens with Ctrl+K and not with a bare K', () => {
    setViewport(false);
    renderLayout();
    fireEvent.keyDown(document, { key: 'k' });
    expect(screen.queryByRole('combobox', { name: 'Jump to' })).toBeNull();
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(screen.getByRole('combobox', { name: 'Jump to' })).toBeTruthy();
  });
});


describe('AppLayout header breadcrumbs', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function trail(): HTMLElement {
    return screen.getByRole('navigation', { name: 'breadcrumb' });
  }

  it('shows the current top-level page from the sidebar label', () => {
    setViewport(false);
    renderLayout('/tags');
    expect(within(trail()).getByRole('link', { name: 'Dashboard' })).toBeTruthy();
    expect(within(trail()).getByText('Tags').getAttribute('aria-current')).toBe('page');
  });

  it('names the channel from the query cache and links back to it from its messages', () => {
    setViewport(false);
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    client.setQueryData(['channels', 'detail', 'c1'], { id: 'c1', name: 'ADT inbound' });
    renderLayout('/channels/c1/messages', client);
    expect(within(trail()).getByRole('link', { name: 'ADT inbound' }).getAttribute('href')).toBe('/channels/c1');
    expect(within(trail()).getByText('Messages')).toBeTruthy();
  });

  it('shows only the current page on a phone until the trail is expanded', () => {
    setViewport(true);
    renderLayout('/alerts/new');
    expect(within(trail()).getByText('New alert')).toBeTruthy();
    expect(within(trail()).queryByRole('link', { name: 'Alerts' })).toBeNull();
    fireEvent.click(within(trail()).getByRole('button', { name: 'Show path' }));
    expect(within(trail()).getByRole('link', { name: 'Alerts' })).toBeTruthy();
  });
});

describe('AppLayout sign-out', () => {
  const USER = { id: 'u1', username: 'kpatel', email: 'k@example.test', role: 'viewer', permissions: [] } as const;

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    useAuthStore.getState().clearAuth();
    useNotificationStore.setState({ notifications: [] });
  });

  function renderSignedIn(answer: () => Promise<Response>): void {
    setViewport(false);
    vi.stubGlobal('fetch', vi.fn(answer));
    // The forced change keeps the socket closed, so nothing but the sign-out reaches the network.
    useAuthStore.getState().setAuth(USER, 't1', true);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ThemeProvider theme={lightTheme}>
          <MemoryRouter>
            <Routes>
              <Route path="/login" element={<div>Sign-in page</div>} />
              <Route element={<ProtectedRoute />}>
                <Route element={<AppLayout />}>
                  <Route path="*" element={<div>Page body</div>} />
                </Route>
              </Route>
            </Routes>
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByLabelText('user menu', { exact: false }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Logout' }));
  }

  const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });

  it('shows the sign-in page only once the server has ended the session', async () => {
    let answer: (response: Response) => void = () => undefined;
    renderSignedIn(() => new Promise((resolve) => { answer = resolve; }));
    expect(screen.getByRole('menuitem', { name: 'Signing out…' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByText('Sign-in page')).toBeNull();

    await act(async () => { answer(json(200, { success: true, data: {} })); await Promise.resolve(); });

    expect(await screen.findByText('Sign-in page')).toBeTruthy();
  });

  it('says so and stays signed in when the server could not end the session', async () => {
    renderSignedIn(() => Promise.resolve(json(503, { success: false, error: { code: 'UNAVAILABLE', message: 'The session could not be ended.' } })));

    await vi.waitFor(() => {
      expect(useNotificationStore.getState().notifications).toEqual([
        expect.objectContaining({ severity: 'error', message: 'Could not sign you out, so your session may still be open. The session could not be ended.' }),
      ]);
    }, UNIT_WAIT);
    expect(screen.getByText('Page body')).toBeTruthy();
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
  });

  it('starts the page afresh when a refresh finds someone else signed in, so nothing of the first user stays on it', () => {
    let mounts = 0;
    function Page(): string { useState(() => { mounts += 1; }); return 'page'; }
    useAuthStore.getState().setAuth(USER, 't1');
    render(<MemoryRouter><Routes><Route element={<ProtectedRoute />}><Route path="*" element={<Page />} /></Route></Routes></MemoryRouter>);

    act(() => { useAuthStore.getState().setAuth(USER, 't2'); });
    expect(mounts).toBe(1);
    act(() => { useAuthStore.getState().setAuth({ ...USER, id: 'u2' }, 't3'); });
    expect(mounts).toBe(2);
  });
});
