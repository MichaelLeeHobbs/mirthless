import { test, expect, request, type Locator, type Page } from '@playwright/test';
import { login } from './fixtures/auth.js';
import { ADMIN_USER } from './fixtures/test-data.js';

const API_BASE = 'http://localhost:3000/api/v1';
const TEST_GROUP_NAME = 'E2E Test Group';

function groupRow(page: Page, name: string): Locator {
  return page.getByRole('row').filter({ has: page.getByText(`${name} (0)`, { exact: true }) });
}

test.describe('Channel Groups', () => {
  test.beforeAll(async () => {
    const ctx = await request.newContext({ baseURL: API_BASE });
    try {
      const loginRes = await ctx.post('/auth/login', {
        data: { username: ADMIN_USER.username, password: ADMIN_USER.password },
      });
      if (!loginRes.ok()) return;

      const loginBody = await loginRes.json() as { success: boolean; data: { accessToken: string } };
      if (!loginBody.data?.accessToken) return;
      const token = loginBody.data.accessToken;

      const groupRes = await ctx.get('/channel-groups', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (groupRes.ok()) {
        const groupBody = await groupRes.json() as {
          success: boolean;
          data: Array<{ id: string; name: string }>;
        };
        const groups = Array.isArray(groupBody.data) ? groupBody.data : [];
        for (const group of groups) {
          if (group.name.startsWith(TEST_GROUP_NAME)) {
            await ctx.delete(`/channel-groups/${group.id}`, {
              headers: { Authorization: `Bearer ${token}` },
            });
          }
        }
      }
    } finally {
      await ctx.dispose();
    }
  });

  test.beforeEach(async ({ page }) => {
    await login(page);
  });

  test('create a new channel group from the dashboard', async ({ page }) => {
    await page.getByRole('button', { name: 'New Group' }).click();

    const dialog = page.getByRole('dialog', { name: 'New Group' });
    await dialog.getByLabel('Name').fill(TEST_GROUP_NAME);
    await dialog.getByLabel('Description').fill('Made by the e2e suite');
    await dialog.getByRole('button', { name: 'Create' }).click();
    await expect(dialog).not.toBeVisible({ timeout: 10_000 });

    await page.getByRole('button', { name: 'grouped view' }).click();
    await expect(groupRow(page, TEST_GROUP_NAME)).toContainText('Made by the e2e suite');
  });

  test('change a group\'s name and description', async ({ page }) => {
    await page.getByRole('button', { name: 'grouped view' }).click();
    await page.getByRole('button', { name: `Group actions for ${TEST_GROUP_NAME}` }).click();
    await page.getByRole('menuitem', { name: 'Edit' }).click();

    const dialog = page.getByRole('dialog', { name: 'Edit Group' });
    await expect(dialog.getByLabel('Description')).toHaveValue('Made by the e2e suite');
    await dialog.getByLabel('Name').fill(`${TEST_GROUP_NAME} Updated`);
    await dialog.getByLabel('Description').fill('Changed by the e2e suite');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toBeHidden();

    await page.reload();
    await page.getByRole('button', { name: 'grouped view' }).click();
    await expect(groupRow(page, `${TEST_GROUP_NAME} Updated`)).toContainText('Changed by the e2e suite');
  });

  test('delete group with confirmation', async ({ page }) => {
    const name = `${TEST_GROUP_NAME} Updated`;
    await page.getByRole('button', { name: 'grouped view' }).click();
    await page.getByRole('button', { name: `Group actions for ${name}` }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();

    await page.getByRole('dialog', { name: 'Delete Group' }).getByRole('button', { name: 'Delete' }).click();

    await expect(page.getByText(`${name} (0)`)).not.toBeVisible({ timeout: 10_000 });
  });
});
