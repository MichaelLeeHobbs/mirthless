// Single sign-on from setting it up to signing in (D-633). The provider is in this process; its sign-in page is made up
// here, on another site than the console, as a real one is.

import { test, expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { startProvider, type ProviderPerson, type TestProvider } from '../packages/server/test/oidc-provider.js';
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
  const made: string[] = [];

  test.beforeAll(async () => {
    provider = await startProvider();
    api = await adminApi();
    made.push(userId = (await postData<{ id: string }>(api, '/users', { username: USERNAME, email: `${USERNAME}@example.test`, password: 'Test-password-1!', role: 'viewer' })).id);
  });

  test.afterAll(async () => {
    const { hasClientSecret: _stored, redirectUri: _built, ...settings } = await getData<Record<string, unknown>>(api, '/single-sign-on');
    if (settings['issuer'] !== '') {
      const off = await api.put(`${API_BASE}/single-sign-on`, { data: { ...settings, enabled: false } });
      expect(off.ok(), await off.text()).toBeTruthy();
    }
    for (const id of made) await deleteOk(api, `/users/${id}`);
    await api.dispose();
    await provider.close();
  });

  /** Its page, in every window of the browser. */
  async function answerAs(context: BrowserContext, person: () => ProviderPerson): Promise<void> {
    await context.route(`${provider.issuer}/authorize?**`, async (route) => {
      const back = provider.signIn(route.request().url(), person());
      await route.fulfill({ contentType: 'text/html', body: `<a href="${back.replaceAll('&', '&amp;')}">Continue as the test person</a>` });
    });
  }

  async function signInAtProvider(page: Page): Promise<void> {
    await page.goto('/login');
    await page.getByRole('button', { name: LABEL }).click();
    await page.getByRole('link', { name: 'Continue as the test person' }).click();
  }

  test('an administrator sets it up and links a person, who then signs in with it', async ({ page, browser }) => {
    test.setTimeout(60_000);
    const context = await browser.newContext();
    await answerAs(context, () => ({ sub: SUBJECT, email: `${USERNAME}@example.test` }));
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

  test('someone without a password signs in, and confirms at the provider before they give access', async ({ page, browser }) => {
    test.setTimeout(60_000);
    const name = `e2e-no-password-${RUN_ID}`;
    const subject = `no-password-${RUN_ID}`;
    const { issuer, clientId, clientSecret } = provider;
    const on = await api.put(`${API_BASE}/single-sign-on`, { data: { enabled: true, label: LABEL, issuer, clientId, clientSecret, allowedDomains: [], askEachTime: true } });
    expect(on.ok(), await on.text()).toBeTruthy();
    await login(page);
    await page.goto('/users');
    await page.getByRole('button', { name: 'Create User' }).click();
    const form = page.getByRole('dialog', { name: 'Create User' });
    await form.getByLabel('Username').fill(name);
    await form.getByLabel('Email').fill(`${name}@example.test`);
    await form.getByRole('radio', { name: 'Single sign-on only' }).check();
    await form.getByLabel('ID at the provider').fill(subject);
    await form.getByRole('combobox', { name: 'Role' }).click();
    await page.getByRole('option', { name: /^Admin/ }).click();
    await form.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(form).toBeHidden();
    const users = await getData<ReadonlyArray<{ readonly id: string; readonly username: string; readonly hasPassword: boolean }>>(api, '/users');
    const user = users.find((each) => each.username === name);
    expect(user?.hasPassword).toBe(false);
    made.push(user!.id);

    // The provider does not say when it asked them, so signing in is no recent check.
    const asked: { auth_time?: number } = {};
    const context = await browser.newContext();
    await answerAs(context, () => ({ sub: subject, ...asked }));
    const person = await context.newPage();
    await signInAtProvider(person);
    await expect(person.getByRole('heading', { name: 'Dashboard' })).toBeVisible();

    await person.goto('/users');
    await person.getByRole('row').filter({ has: person.getByText(USERNAME, { exact: true }) }).getByRole('button', { name: 'Edit user' }).click();
    const editor = person.getByRole('dialog', { name: 'Edit User' });
    await editor.getByRole('combobox', { name: 'Role' }).click();
    await person.getByRole('option', { name: 'Developer', exact: true }).click();
    await editor.getByRole('button', { name: 'Save', exact: true }).click();

    const prompt = person.getByRole('dialog', { name: 'Confirm that it is you' });
    const confirmThere = async (): Promise<void> => {
      const opening = person.waitForEvent('popup');
      await prompt.getByRole('button', { name: LABEL }).click();
      await (await opening).getByRole('link', { name: 'Continue as the test person' }).click();
    };
    await confirmThere();
    await expect(prompt.getByRole('alert')).toContainText('did not say that it asked you');
    expect((await getData<{ role: string }>(api, `/users/${userId}`)).role).toBe('viewer');

    asked.auth_time = Math.floor(Date.now() / 1000);
    await confirmThere();
    await expect(prompt).toBeHidden();
    await expect(editor).toBeHidden();
    await expect.poll(async () => (await getData<{ role: string }>(api, `/users/${userId}`)).role).toBe('developer');
    await context.close();
  });
});
