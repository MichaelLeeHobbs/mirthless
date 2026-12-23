import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { IdentityProofs } from '@galvanigraph/core-models';
import { ConfirmIdentityDialog } from '../ConfirmIdentityDialog.js';
import { useAuthStore } from '../../../stores/auth.store.js';
import { confirmIdentity } from '../../../stores/identity-check.store.js';
import { signInSignal } from '../../../lib/sign-in-signal.js';
import { onOutcome, tellOutcome } from '../../../lib/identity-check-channel.js';

const fetchMock = vi.fn();
const PASSWORD_ONLY: IdentityProofs = { password: true, singleSignOn: null };
const BOTH: IdentityProofs = { password: true, singleSignOn: { label: 'Hospital account' } };
const PROVIDER_ONLY: IdentityProofs = { password: false, singleSignOn: { label: 'Hospital account' } };

function answerWith(status: number, body?: unknown): void {
  fetchMock.mockResolvedValueOnce(new Response(body === undefined ? null : JSON.stringify(body), { status }));
}

/** Its answer in an object, since waiting for this would otherwise wait for that too. */
async function ask(proofs: IdentityProofs | null = PASSWORD_ONLY): Promise<{ readonly answer: Promise<boolean> }> {
  render(<QueryClientProvider client={new QueryClient()}><ConfirmIdentityDialog /></QueryClientProvider>);
  expect(screen.queryByRole('dialog')).toBeNull();
  if (proofs === null) answerWith(500, { success: false, error: { code: 'INTERNAL', message: 'Internal server error' } });
  else answerWith(200, { success: true, data: proofs });
  let answer: Promise<boolean> = Promise.resolve(false);
  act(() => { answer = confirmIdentity(signInSignal()); });
  await waitFor(() => { expect(screen.queryByText('Loading')).toBeNull(); expect(screen.queryByText(/This changes who has access/)).not.toBeNull(); });
  return { answer };
}

const field = (): HTMLInputElement => screen.getByLabelText('Your password');

function confirmWith(password: string): void {
  fireEvent.change(field(), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
}

describe('ConfirmIdentityDialog', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    useAuthStore.getState().setAuth({ id: 'u1', username: 'kpatel', email: 'k@example.test', role: 'admin', permissions: [] }, 'token');
  });

  afterEach(() => {
    act(() => { useAuthStore.getState().clearAuth(); });
    vi.unstubAllGlobals();
  });

  it.each([['it is all they have', PASSWORD_ONLY], ['the ways could not be read', null]])('is not there until someone is asked, and then names whose password it wants when %s', async (_when, proofs) => {
    await ask(proofs);

    expect(screen.getByRole('dialog', { name: 'Confirm that it is you' }).textContent).toContain('kpatel');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm' }).disabled).toBe(true);
  });

  it('sends the password and goes away once it is right', async () => {
    const { answer: outcome } = await ask();
    answerWith(204);

    confirmWith('Admin123!');

    expect(await outcome).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/auth/reauthenticate', expect.objectContaining({ method: 'POST', body: '{"password":"Admin123!"}' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });

  it('stays, empties the field and says why when the password is wrong, and takes another', async () => {
    const { answer: outcome } = await ask();
    answerWith(400, { success: false, error: { code: 'INVALID_CREDENTIALS', message: 'Current password is incorrect' } });

    confirmWith('wrong');

    expect(await screen.findByText('Current password is incorrect')).toBeDefined();
    expect(field().value).toBe('');
    answerWith(204);
    confirmWith('Admin123!');
    expect(await outcome).toBe(true);
  });

  it('says so when no answer came', async () => {
    await ask();
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    confirmWith('Admin123!');

    expect(await screen.findByText('Failed to fetch')).toBeDefined();
  });

  it('answers no on Cancel, with nothing sent', async () => {
    const { answer: outcome } = await ask();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(await outcome).toBe(false);
    expect(fetchMock.mock.calls).toEqual([['/api/v1/auth/reauthenticate', expect.objectContaining({ method: 'GET' })]]);
  });

  describe('at the provider', () => {
    const opened = { opener: {}, location: { href: '' }, close: vi.fn() };
    const openWindow = vi.fn();

    beforeEach(() => {
      opened.location.href = '';
      opened.opener = {};
      opened.close.mockReset();
      openWindow.mockReset().mockReturnValue(opened);
      vi.stubGlobal('open', openWindow);
    });

    const start = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Hospital account' })); };

    it('sends a window of its own there, and answers yes when that one says so', async () => {
      const { answer } = await ask(PROVIDER_ONLY);
      expect(screen.queryByLabelText('Your password')).toBeNull();
      answerWith(200, { success: true, data: { url: 'https://login.example/authorize?x=1', id: 'check.mine' } });

      start();

      await waitFor(() => { expect(opened.location.href).toBe('https://login.example/authorize?x=1'); });
      expect(opened.opener).toBeNull();
      expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/auth/oidc/check', expect.objectContaining({ method: 'POST' }));
      tellOutcome({ check: 'check.mine', outcome: 'confirmed' });
      expect(await answer).toBe(true);
    });

    it.each([['before it was asked for here', false], ['while this one waits for its own', true]])('takes no confirmation of another tab, %s', async (_when, waits) => {
      const { answer } = await ask(BOTH);
      const answered = vi.fn();
      void answer.then(answered);
      if (waits) {
        answerWith(200, { success: true, data: { url: 'https://login.example/authorize', id: 'check.mine' } });
        start();
        await waitFor(() => { expect(opened.location.href).not.toBe(''); });
      }

      const heard = vi.fn();
      const stop = onOutcome(heard);
      for (const outcome of ['confirmed', 'other_person'] as const) tellOutcome({ check: 'check.theirs', outcome });
      await waitFor(() => { expect(heard).toHaveBeenCalledTimes(2); });
      stop();

      expect(screen.queryByRole('dialog')).not.toBeNull();
      expect(screen.queryByText(/somebody that your account is not linked to/)).toBeNull();
      expect(answered).not.toHaveBeenCalled();
    });

    it('closes the window before when it is started again', async () => {
      await ask(BOTH);
      answerWith(200, { success: true, data: { url: 'https://login.example/authorize', id: 'check.first' } });
      start();
      await waitFor(() => { expect(opened.location.href).not.toBe(''); });
      const second = { opener: {}, location: { href: '' }, close: vi.fn() };
      openWindow.mockReturnValue(second);
      answerWith(200, { success: true, data: { url: 'https://login.example/again', id: 'check.second' } });

      start();

      await waitFor(() => { expect(second.location.href).toBe('https://login.example/again'); });
      expect(opened.close).toHaveBeenCalledTimes(1);
      expect(second.close).not.toHaveBeenCalled();
    });

    it('says why it did not count, and still takes the password', async () => {
      const { answer } = await ask(BOTH);
      answerWith(200, { success: true, data: { url: 'https://login.example/authorize', id: 'check.mine' } });
      start();
      await waitFor(() => { expect(opened.location.href).not.toBe(''); });
      expect(screen.getByText(/in the window that opened/)).toBeDefined();

      tellOutcome({ check: 'check.mine', outcome: 'other_person' });

      expect(await screen.findByText(/somebody that your account is not linked to/)).toBeDefined();
      expect(screen.queryByText(/in the window that opened/)).toBeNull();
      answerWith(204);
      confirmWith('Admin123!');
      expect(await answer).toBe(true);
    });

    it('closes the window again when the check could not start', async () => {
      await ask(BOTH);
      answerWith(503, { success: false, error: { code: 'UNAVAILABLE', message: 'The sign-in provider cannot be used right now' } });

      start();

      expect(await screen.findByText('The sign-in provider cannot be used right now')).toBeDefined();
      expect(opened.close).toHaveBeenCalledTimes(1);
    });

    it('says so when the browser blocked the window, and starts nothing', async () => {
      await ask(BOTH);
      openWindow.mockReturnValue(null);

      start();

      expect(await screen.findByText(/blocked the window/)).toBeDefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('tells someone who has no way at all to ask another administrator', async () => {
      await ask({ password: false, singleSignOn: null });
      expect(screen.getByText(/Ask another administrator/)).toBeDefined();
      expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
    });
  });
});
