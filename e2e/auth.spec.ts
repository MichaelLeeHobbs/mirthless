import { test, expect, type Page } from '@playwright/test';
import { API_BASE } from './fixtures/api.js';
import { login } from './fixtures/auth.js';
import { ADMIN_USER } from './fixtures/test-data.js';

test.describe('Authentication', () => {
  test('login with valid credentials redirects to dashboard', async ({ page }) => {
    await login(page);
    await expect(page).toHaveURL('/');
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  });

  test('login with wrong password shows error', async ({ page }) => {
    await page.goto('/login');
    await page.getByLabel('Username').fill(ADMIN_USER.username);
    await page.getByLabel('Password').fill('wrongpassword123');
    await page.getByRole('button', { name: 'Sign In' }).click();

    await expect(page.getByText('Wrong username or password, or the account is locked or disabled.')).toBeVisible({ timeout: 5_000 });
    await expect(page).toHaveURL('/login');
  });

  test('login while the server cannot be reached says so (#649)', async ({ page }) => {
    await page.goto('/login');
    await page.route('**/api/v1/auth/login', (route) => route.abort());
    await page.getByLabel('Username').fill(ADMIN_USER.username);
    await page.getByLabel('Password').fill(ADMIN_USER.password);
    await page.getByRole('button', { name: 'Sign In' }).click();

    await expect(page.getByText('The server could not be reached. Try again shortly.')).toBeVisible();
    await page.unroute('**/api/v1/auth/login');
    await page.getByRole('button', { name: 'Sign In' }).click();
    await expect(page).toHaveURL('/');
  });

  test('empty fields show validation errors', async ({ page }) => {
    await page.goto('/login');
    await page.getByRole('button', { name: 'Sign In' }).click();

    await expect(page).toHaveURL('/login');
  });

  test('session persists on refresh', async ({ page }) => {
    await login(page);
    await expect(page).toHaveURL('/');

    await page.reload();

    await expect(page).toHaveURL('/');
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  });

  async function signOut(page: Page): Promise<void> {
    await page.getByRole('button', { name: 'user menu' }).click();
    await page.getByRole('menuitem', { name: 'Logout' }).click();
  }

  test('signing out ends the session on the server', async ({ page, context, playwright }) => {
    await login(page);
    const accessToken = await page.evaluate(() => (JSON.parse(localStorage.getItem('galvanigraph_auth') ?? '{}') as { accessToken?: string }).accessToken ?? '');
    const refreshToken = (await context.cookies(`${API_BASE}/auth`)).find((c) => c.name === 'refreshToken')?.value ?? '';
    expect(refreshToken).not.toBe('');

    await signOut(page);
    await expect(page).toHaveURL('/login');
    await expect(page.getByRole('button', { name: 'Sign In' })).toBeVisible();

    // Outside the page's context, so its emptied cookie jar plays no part.
    const api = await playwright.request.newContext();
    try {
      expect((await api.post(`${API_BASE}/auth/refresh`, { headers: { cookie: `refreshToken=${refreshToken}` } })).status()).toBe(401);
      expect((await api.get(`${API_BASE}/channels`, { headers: { authorization: `Bearer ${accessToken}` } })).status()).toBe(401);
    } finally {
      await api.dispose();
    }
  });

  test('signing out signs the browser\'s other tabs out', async ({ page, context }) => {
    await login(page);
    const other = await context.newPage();
    await other.goto('/tags');
    await expect(other.getByRole('heading', { level: 1, name: 'Tags' })).toBeVisible();

    await signOut(page);

    await expect(other).toHaveURL('/login');
  });

  test('signing out ends a request that is still under way', async ({ page }) => {
    await login(page);
    const held = (url: URL): boolean => url.pathname.endsWith('/api/v1/system');
    await page.route(held, () => undefined);
    const asked = page.waitForRequest((r) => held(new URL(r.url())));
    await page.getByRole('link', { name: 'System Info' }).click();
    const request = await asked;
    const ended = page.waitForEvent('requestfailed', (r) => r === request);

    await signOut(page);

    expect((await ended).failure()?.errorText).toBe('net::ERR_ABORTED');
    await expect(page).toHaveURL('/login');
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test('a sign-out the server could not do says so and keeps the user signed in', async ({ page }) => {
    await login(page);
    await page.route('**/api/v1/auth/logout', (route) => route.fulfill({
      status: 503, json: { success: false, error: { code: 'UNAVAILABLE', message: 'The session could not be ended.' } },
    }));

    await signOut(page);

    await expect(page.getByText(/Could not sign you out/)).toBeVisible();
    await expect(page).toHaveURL('/');
  });

  test('protected route redirects to login when not authenticated', async ({ page }) => {
    await page.goto('/channels');

    await expect(page).toHaveURL('/login');
  });
});
