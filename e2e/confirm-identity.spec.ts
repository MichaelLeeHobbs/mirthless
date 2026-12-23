// Giving someone access asks for the password again when the last check is old (D-631).
// No client can make its session old, so the server's first refusal is made up here; what follows is the server's own.

import { test, expect, type APIRequestContext } from '@playwright/test';
import { login } from './fixtures/auth.js';
import { adminApi, deleteOk, getData, postData } from './fixtures/api.js';

const RUN_ID = Date.now().toString(36);
const PASSWORD = 'Test-password-1!';
const ADMIN = `e2e-confirms-${RUN_ID}`;
const TARGET = `e2e-promoted-${RUN_ID}`;

test.describe('Confirming who you are', () => {
  let api: APIRequestContext;
  const ids: string[] = [];

  test.beforeAll(async () => {
    api = await adminApi();
    for (const [username, role] of [[ADMIN, 'admin'], [TARGET, 'viewer']]) {
      ids.push((await postData<{ id: string }>(api, '/users', { username, email: `${username}@example.test`, password: PASSWORD, role })).id);
    }
  });

  test.afterAll(async () => {
    for (const id of ids) await deleteOk(api, `/users/${id}`);
    await api?.dispose();
  });

  test('asks for the password, says when it is wrong, and then makes the change that was refused', async ({ page }) => {
    await login(page, { username: ADMIN, password: PASSWORD });
    let refusals = 0;
    await page.route(`**/api/v1/users/${ids[1]!}/assignments`, async (route) => {
      if (route.request().method() !== 'PUT' || refusals > 0) { await route.fallback(); return; }
      refusals += 1;
      await route.fulfill({ status: 401, json: { success: false, error: { code: 'REAUTH_REQUIRED', message: 'Confirm that it is you before you change who has access.' } } });
    });
    await page.goto('/users');
    await page.getByRole('row').filter({ has: page.getByText(TARGET, { exact: true }) }).getByRole('button', { name: 'Edit user' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit User' });
    await editor.getByRole('combobox', { name: 'Role' }).click();
    await page.getByRole('option', { name: 'Developer', exact: true }).click();
    await editor.getByRole('button', { name: 'Save', exact: true }).click();

    const prompt = page.getByRole('dialog', { name: 'Confirm that it is you' });
    await prompt.getByLabel('Your password').fill('not-the-password');
    await prompt.getByRole('button', { name: 'Confirm' }).click();
    await expect(prompt.getByRole('alert')).toContainText('incorrect');
    expect((await getData<{ role: string }>(api, `/users/${ids[1]!}`)).role).toBe('viewer');

    await prompt.getByLabel('Your password').fill(PASSWORD);
    await prompt.getByLabel('Your password').press('Enter');

    await expect(prompt).toBeHidden();
    await expect(editor).toBeHidden();
    await expect.poll(async () => (await getData<{ role: string }>(api, `/users/${ids[1]!}`)).role).toBe('developer');
  });
});
