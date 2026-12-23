import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { onOutcome } from '../../lib/identity-check-channel.js';
import { IdentityCheckedPage } from '../IdentityCheckedPage.js';

const closeWindow = vi.fn();
beforeEach(() => { closeWindow.mockReset(); vi.stubGlobal('close', closeWindow); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([
  ['confirmed', 'confirmed', /You confirmed/],
  ['not_asked', 'not_asked', /did not work/],
  ['<b>anything</b>', 'failed', /did not work/],
])('tells the page that waits what the address %s says, and closes', async (inAddress, told, shown) => {
  const heard: string[] = [];
  const stop = onOutcome(({ check, outcome }) => { heard.push(`${check} ${outcome}`); });
  render(<MemoryRouter initialEntries={[`/identity-checked?outcome=${encodeURIComponent(inAddress)}&check=check.a1`]}><IdentityCheckedPage /></MemoryRouter>);

  await waitFor(() => { expect(heard).toEqual([`check.a1 ${told}`]); });
  stop();
  expect(closeWindow).toHaveBeenCalledTimes(1);
  expect(screen.getByText(shown)).toBeTruthy();
});
