// Single sign-on from setting it up to signing in (D-633). The provider is in this process; its sign-in page is made up
// here, on another site than the console, as a real one is.

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { startProvider, type TestProvider } from '../packages/server/test/oidc-provider.js';
import { login } from './fixtures/auth.js';
import { adminApi, API_BASE, deleteOk, getData, postData } from './fixtures/api.js';

const RUN_ID = Date.now().toString(36);
const USERNAME = `e2e-hospital-${RUN_ID}`;
const SUBJECT = `subject-${RUN_ID}`;
// Not "Sign in …": other specs look for that button by a part of its name.
const LABEL = `Hospital account ${RUN_ID}`;

test.describe('Single sign-on', () => {
  let api: APIRequestContext;
  let provider: TestProvider;
  let userId: string;

  test.beforeAll(async () => {
    provider = await startProvider();
    api = await adminApi();
    userId = (await postData<{ id: string }>(api, '/users', { username: USERNAME, email: `${USERNAME}@example.test`, password: 'Test-password-1!', role: 'viewer' })).id;
  });

  test.afterAll(async () => {
    const { hasClientSecret: _stored, redirectUri: _built, ...settings } = await getData<Record<string, unknown>>(api, '/single-sign-on');
    if (settings['issuer'] !== '') {
      const off = await api.put(`${API_BASE}/single-sign-on`, { data: { ...settings, enabled: false } });
      expect(off.ok(), await off.text()).toBeTruthy();
    }
    await deleteOk(api, `/users/${userId}`);
    await api.dispose();
    await provider.close();
  });

  async function signInAtProvider(page: Page): Promise<void> {
    await page.route(`${provider.issuer}/authorize?**`, async (route) => {
      const back = provider.signIn(route.request().url(), { sub: SUBJECT, email: `${USERNAME}@example.test` });
      await route.fulfill({ contentType: 'text/html', body: `<a href="${back.replaceAll('&', '&amp;')}">Continue as the test person</a>` });
    });
    await page.goto('/login');
    await page.getByRole('button', { name: LABEL }).click();
    await page.getByRole('link', { name: 'Continue as the test person' }).click();
    await page.unrouteAll();
  }

  test('an administrator sets it up and links a person, who then signs in with it', async ({ page, browser }) => {
    test.setTimeout(60_000);
    const context = await browser.newContext();
    const person = await context.newPage();
    await login(page);

    await page.goto('/settings');
    const section = page.getByRole('region', { name: 'Single sign-on' });
    await section.getByRole('button', { name: /^(Set up|Edit)$/ }).click();
    const settings = page.getByRole('dialog', { name: 'Single sign-on' });
    await settings.getByLabel('Offer single sign-on on the sign-in page').check();
    await settings.getByLabel('Issuer').fill(provider.issuer);
    await settings.getByLabel('Client ID').fill(provider.clientId);
    await settings.getByRole('textbox', { name: 'Client secret' }).fill(provider.clientSecret);
    await settings.getByLabel('Button text').fill(LABEL);
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(settings).toBeHidden();
    await expect(section.getByText('On', { exact: true })).toBeVisible();

    await signInAtProvider(person);
    await expect(person.getByText(SUBJECT)).toBeVisible();

    await page.goto('/users');
    await page.getByRole('row').filter({ has: page.getByText(USERNAME, { exact: true }) }).getByRole('button', { name: 'Edit user' }).click();
    const links = page.getByRole('dialog', { name: 'Edit User' }).getByRole('region', { name: 'Single sign-on' });
    await expect(links.getByText(`A new link is for an ID at ${provider.issuer}`)).toBeVisible();
    await links.getByLabel('ID at the provider').fill(SUBJECT);
    await links.getByRole('button', { name: 'Link', exact: true }).click();
    await expect(links.getByText(SUBJECT)).toBeVisible();

    await signInAtProvider(person);
    await expect(person.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
    await person.reload();
    await expect(person.getByRole('heading', { name: 'Dashboard' })).toBeVisible();

    await links.getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByRole('dialog', { name: 'Remove link' }).getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(links.getByText(SUBJECT)).toBeHidden();
    await expect.poll(async () => (await getData<{ readonly links: readonly unknown[] }>(api, `/users/${userId}/identities`)).links.length).toBe(0);
    await context.close();
  });
});
