import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ConfirmIdentityDialog } from '../ConfirmIdentityDialog.js';
import { useAuthStore } from '../../../stores/auth.store.js';
import { confirmIdentity } from '../../../stores/identity-check.store.js';
import { signInSignal } from '../../../lib/sign-in-signal.js';

const fetchMock = vi.fn();

function answerWith(status: number, body?: unknown): void {
  fetchMock.mockResolvedValueOnce(new Response(body === undefined ? null : JSON.stringify(body), { status }));
}

function ask(): Promise<boolean> {
  render(<ConfirmIdentityDialog />);
  let outcome: Promise<boolean> = Promise.resolve(false);
  act(() => { outcome = confirmIdentity(signInSignal()); });
  return outcome;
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

  it('is not there until someone is asked, and then names whose password it wants', () => {
    render(<ConfirmIdentityDialog />);
    expect(screen.queryByRole('dialog')).toBeNull();

    act(() => { void confirmIdentity(signInSignal()); });

    expect(screen.getByRole('dialog', { name: 'Confirm that it is you' }).textContent).toContain('kpatel');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm' }).disabled).toBe(true);
  });

  it('sends the password and goes away once it is right', async () => {
    const outcome = ask();
    answerWith(204);

    confirmWith('Admin123!');

    expect(await outcome).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/auth/reauthenticate', expect.objectContaining({ method: 'POST', body: '{"password":"Admin123!"}' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });

  it('stays, empties the field and says why when the password is wrong, and takes another', async () => {
    const outcome = ask();
    answerWith(400, { success: false, error: { code: 'INVALID_CREDENTIALS', message: 'Current password is incorrect' } });

    confirmWith('wrong');

    expect(await screen.findByText('Current password is incorrect')).toBeDefined();
    expect(field().value).toBe('');
    answerWith(204);
    confirmWith('Admin123!');
    expect(await outcome).toBe(true);
  });

  it('says so when no answer came', async () => {
    void ask();
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    confirmWith('Admin123!');

    expect(await screen.findByText('Failed to fetch')).toBeDefined();
  });

  it('answers no on Cancel, with nothing sent', async () => {
    const outcome = ask();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(await outcome).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
