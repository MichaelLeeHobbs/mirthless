import { test, expect, type Locator, type Page } from '@playwright/test';
import { login } from './fixtures/auth.js';
import { adminApi, deleteOk, getData } from './fixtures/api.js';

const TEST_GROUP_NAME = 'E2E Test Group';

function groupRow(page: Page, name: string): Locator {
  return page.getByRole('row').filter({ has: page.getByText(`${name} (0)`, { exact: true }) });
}

test.describe('Channel Groups', () => {
  test.beforeAll(async () => {
    const api = await adminApi();
    try {
      for (const group of await getData<Array<{ id: string; name: string }>>(api, '/channel-groups')) {
        if (group.name.startsWith(TEST_GROUP_NAME)) await deleteOk(api, `/channel-groups/${group.id}`);
      }
    } finally {
      await api.dispose();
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
