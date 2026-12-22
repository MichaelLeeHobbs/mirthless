import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '../../styles/theme.js';
import { LoginPage } from '../LoginPage.js';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('says that the server could not be reached, keeps what was typed, and can be tried again (#649)', async () => {
  const fetchMock = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
  vi.stubGlobal('fetch', fetchMock);
  render(<ThemeProvider theme={lightTheme}><MemoryRouter><LoginPage /></MemoryRouter></ThemeProvider>);
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'kpatel' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'not-a-real-one' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));

  expect((await screen.findByRole('alert')).textContent).toBe('The server could not be reached. Try again shortly.');
  expect(screen.getByLabelText<HTMLInputElement>('Password').value).toBe('not-a-real-one');

  fetchMock.mockImplementation(() => Promise.resolve(Response.json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Wrong username or password.' } }, { status: 401 })) as never);
  fireEvent.click(await screen.findByRole('button', { name: 'Sign In' }));
  expect(await screen.findByText('Wrong username or password.')).toBeTruthy();
});
