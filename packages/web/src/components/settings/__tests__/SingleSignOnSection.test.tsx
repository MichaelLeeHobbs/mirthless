import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import type { SingleSignOnView } from '@galvanigraph/core-models';
import { lightTheme } from '../../../styles/theme.js';
import { SingleSignOnSection } from '../SingleSignOnSection.js';

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('../../../api/client.js', () => ({ api }));

const NOT_SET: SingleSignOnView = { enabled: false, label: 'Single sign-on', issuer: '', clientId: '', allowedDomains: [], askEachTime: true, hasClientSecret: false, redirectUri: 'https://console.example/api/v1/auth/oidc/callback' };
const SET: SingleSignOnView = { ...NOT_SET, enabled: true, issuer: 'https://login.hospital.example', clientId: 'client', allowedDomains: ['hospital.example'], hasClientSecret: true };

beforeEach(() => { api.get.mockReset(); api.put.mockReset(); });
afterEach(cleanup);

function open(stored: SingleSignOnView, canWrite = true): void {
  api.get.mockResolvedValue({ success: true, data: stored });
  api.put.mockResolvedValue({ success: true, data: stored });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<ThemeProvider theme={lightTheme}><QueryClientProvider client={client}><SingleSignOnSection canWrite={canWrite} /></QueryClientProvider></ThemeProvider>);
}

const type = (label: RegExp | string, value: string): void => { fireEvent.change(screen.getByRole('textbox', { name: label }), { target: { value } }); };
const secret = (): HTMLInputElement => screen.getByLabelText<HTMLInputElement>('Client secret', { selector: 'input' });
const save = (): HTMLButtonElement => within(screen.getByRole('dialog')).getByRole<HTMLButtonElement>('button', { name: 'Save' });

it('sets it up: it can be turned on once the issuer, the client and its secret are there', async () => {
  open(NOT_SET);
  fireEvent.click(await screen.findByRole('button', { name: 'Set up' }));
  fireEvent.click(screen.getByLabelText('Offer single sign-on on the sign-in page'));
  type(/^Issuer/, 'https://login.hospital.example');
  type(/^Client ID/, 'client');
  expect(save().disabled).toBe(true);
  fireEvent.change(secret(), { target: { value: 'made-up' } });
  type('Email domains', 'hospital.example, clinic.example');
  fireEvent.click(save());

  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  expect(api.put).toHaveBeenCalledWith('/single-sign-on', {
    enabled: true, label: 'Single sign-on', issuer: 'https://login.hospital.example', clientId: 'client', clientSecret: 'made-up',
    allowedDomains: ['hospital.example', 'clinic.example'], askEachTime: true,
  });
});

it('leaves a stored secret out of what it sends, and wants it again for another issuer', async () => {
  open(SET);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  expect(secret().placeholder).toBe('Saved. Type to replace.');
  type(/^Issuer/, 'https://other.example');
  expect(save().disabled).toBe(true);
  expect(screen.getByText(/each one needs a new link/)).toBeTruthy();

  type(/^Issuer/, SET.issuer);
  fireEvent.click(save());
  await waitFor(() => { expect(api.put).toHaveBeenCalled(); });
  expect(api.put.mock.calls[0]?.[1]).not.toHaveProperty('clientSecret');
});

it('says who cannot sign in any more before it is turned off or gets another issuer', async () => {
  open(SET);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  expect(screen.queryByText(/has no password/)).toBeNull();
  type(/^Issuer/, 'https://other.example');
  expect(screen.getByText(/has no password cannot sign in after this/)).toBeTruthy();
  type(/^Issuer/, SET.issuer);
  expect(screen.queryByText(/has no password/)).toBeNull();
  fireEvent.click(screen.getByRole('switch', { name: /^Offer single sign-on/ }));
  expect(screen.getByText(/has no password cannot sign in after this/)).toBeTruthy();
});

it('stays open with what was typed when the server refuses it', async () => {
  open(SET);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  api.put.mockResolvedValue({ success: false, error: { code: 'INVALID_INPUT', message: 'The issuer did not answer' } });
  type(/^Client ID/, 'another');
  fireEvent.click(save());
  expect(await screen.findByText('The issuer did not answer')).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: /^Client ID/ }).value).toBe('another');
});

it('shows the settings, and no button, to someone who may only read them', async () => {
  open(SET, false);
  expect(await screen.findByText('https://login.hospital.example')).toBeTruthy();
  expect(screen.getByText(SET.redirectUri)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
});
