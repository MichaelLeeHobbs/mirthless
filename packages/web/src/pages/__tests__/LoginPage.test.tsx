import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '../../styles/theme.js';
import { LoginPage } from '../LoginPage.js';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function open(address = '/login'): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<ThemeProvider theme={lightTheme}><QueryClientProvider client={client}><MemoryRouter initialEntries={[address]}><LoginPage /></MemoryRouter></QueryClientProvider></ThemeProvider>);
}

/** `answers`: by the end of the path. */
function server(answers: Readonly<Record<string, () => Response>>): void {
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const path = Object.keys(answers).find((each) => url.endsWith(each));
    return path === undefined ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve(answers[path]!());
  }));
}

const ok = (data: unknown) => (): Response => Response.json({ success: true, data });
const refused = (status: number, message: string) => (): Response => Response.json({ success: false, error: { code: 'X', message } }, { status });
const ON = { '/auth/methods': ok({ singleSignOn: { label: 'Hospital account' } }) };

it('says that the server could not be reached, keeps what was typed, and can be tried again (#649)', async () => {
  server({});
  open();
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'kpatel' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'not-a-real-one' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));

  expect((await screen.findByRole('alert')).textContent).toBe('The server could not be reached. Try again shortly.');
  expect(screen.getByLabelText<HTMLInputElement>('Password').value).toBe('not-a-real-one');

  server({ '/auth/login': refused(401, 'Wrong username or password.') });
  fireEvent.click(await screen.findByRole('button', { name: 'Sign In' }));
  expect(await screen.findByText('Wrong username or password.')).toBeTruthy();
});

describe('single sign-on', () => {
  it('offers no button while it is off', async () => {
    const methods = vi.fn(ok({ singleSignOn: null }));
    server({ '/auth/methods': methods });
    open();
    await waitFor(() => { expect(methods).toHaveBeenCalled(); });
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('says so when it cannot tell whether it is on', async () => {
    server({});
    open();
    expect(await screen.findByText(/Could not check whether single sign-on is on/)).toBeTruthy();
  });

  it('leaves for the address that the server gives', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    server({ ...ON, '/auth/oidc/start': ok({ url: 'https://login.hospital.example/authorize?x=1' }) });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Hospital account' }));
    await waitFor(() => { expect(assign).toHaveBeenCalledWith('https://login.hospital.example/authorize?x=1'); });
  });

  it('stays and says why when it could not be started, and can be tried again', async () => {
    server({ ...ON, '/auth/oidc/start': refused(503, 'The sign-in provider cannot be used right now') });
    open('/login?sso=failed');
    fireEvent.click(await screen.findByRole('button', { name: 'Hospital account' }));
    expect(await screen.findByText('The sign-in provider cannot be used right now')).toBeTruthy();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Hospital account' }).disabled).toBe(false);
  });

  it('shows a person whose account is not linked the ID to give to an administrator', async () => {
    server({ ...ON, '/auth/oidc/identity': ok({ issuer: 'https://login.hospital.example', subject: 'subject-17' }) });
    open('/login?sso=unknown');
    expect(await screen.findByText('subject-17')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy ID' })).toBeTruthy();
  });

  it('tells a person whose sign-in was ended meanwhile to sign in again', () => {
    server(ON);
    open('/login?sso=ended');
    expect(screen.getByRole('alert').textContent).toMatch(/not signed in.*Sign in again/);
  });

  it('shows nothing of a reason it does not know', () => {
    server(ON);
    open('/login?sso=constructor');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
