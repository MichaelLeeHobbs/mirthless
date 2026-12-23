import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { useAuthStore } from '../../stores/auth.store.js';
import { SignedInPage } from '../SignedInPage.js';

const USER = { id: 'u7', username: 'kpatel', email: 'k@example.test', role: 'viewer', permissions: ['channels:read'], mustChangePassword: false };
const fetchMock = vi.fn<() => Promise<Response>>();

beforeEach(() => { useAuthStore.getState().clearAuth(); fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function open(): void {
  const router = createMemoryRouter([
    { path: '/', element: <p>Home</p> },
    { path: '/login', Component: () => <p>Login {window.String(router.state.location.search)}</p> },
    { path: '/signed-in', element: <SignedInPage /> },
  ], { initialEntries: ['/signed-in'] });
  render(<StrictMode><RouterProvider router={router} /></StrictMode>);
}

it('turns the cookie into a sign-in with one refresh, and goes on to the console', async () => {
  fetchMock.mockImplementation(() => Promise.resolve(Response.json({ success: true, data: { accessToken: 'token', user: USER } })));
  open();
  expect(await screen.findByText('Home')).toBeTruthy();
  expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, accessToken: 'token', user: { username: 'kpatel' } });
  // Two would each rotate the session, and one of them would be refused.
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('goes back to the sign-in page when there is no session', async () => {
  fetchMock.mockImplementation(() => Promise.resolve(Response.json({ success: false }, { status: 401 })));
  open();
  expect(await screen.findByText('Login ?sso=failed')).toBeTruthy();
});

it('stays when the server does not answer, and can be tried again', async () => {
  fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  fetchMock.mockImplementation(() => Promise.resolve(Response.json({ success: true, data: { accessToken: 'token', user: USER } })));
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Home')).toBeTruthy();
});
