import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { login } from './fixtures/auth.js';
import { adminApi, createMllpChannel, deleteOk, getAllPages, getData, postData, removeChannel, removeChannelsNamed } from './fixtures/api.js';
import { TEST_ALERT } from './fixtures/test-data.js';

const UPDATED_NAME = `${TEST_ALERT.name} Updated`;
const DELETED_CHANNEL = `${TEST_ALERT.name} deleted`;
const KEPT_CHANNEL = `${TEST_ALERT.name} kept`;

interface AlertRow { readonly id: string; readonly name: string; readonly description: string | null; readonly enabled: boolean }

let api: APIRequestContext;

const allAlerts = (): Promise<readonly AlertRow[]> => getAllPages<AlertRow>(api, '/alerts');

async function ownAlerts(): Promise<readonly AlertRow[]> {
  return (await allAlerts()).filter((a) => a.name.startsWith(TEST_ALERT.name));
}

/** Opens the list at the page that has this alert: it shows 25, by name. */
async function openAlertsAt(page: Page, name: string): Promise<void> {
  const position = (await allAlerts()).findIndex((a) => a.name === name);
  expect(position, `no alert is named ${name}`).toBeGreaterThanOrEqual(0);
  await page.goto('/alerts');
  for (let turned = 0; turned < Math.floor(position / 25); turned++) {
    await page.getByRole('button', { name: 'Go to next page' }).click();
  }
}

test.describe('Alerts', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    api = await adminApi();
    for (const alert of await ownAlerts()) await deleteOk(api, `/alerts/${alert.id}`);
    for (const name of [DELETED_CHANNEL, KEPT_CHANNEL]) await removeChannelsNamed(api, name);
  });

  test.afterAll(async () => {
    for (const alert of await ownAlerts()) await deleteOk(api, `/alerts/${alert.id}`);
    await removeChannelsNamed(api, KEPT_CHANNEL);
    await api?.dispose();
  });

  test.beforeEach(async ({ page }) => {
    await login(page);
  });

  test('navigate to alerts page', async ({ page }) => {
    await page.goto('/alerts');
    await expect(page.getByRole('heading', { name: 'Alerts' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Trigger' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Create Alert' })).toBeEnabled();
  });

  test('create alert', async ({ page }) => {
    await page.goto('/alerts');
    await page.getByRole('button', { name: 'Create Alert' }).click();
    await expect(page.getByRole('heading', { name: 'New Alert' })).toBeVisible();

    await page.getByLabel('Name', { exact: true }).fill(TEST_ALERT.name);
    await page.getByLabel('Description', { exact: true }).fill(TEST_ALERT.description);
    await page.getByRole('button', { name: 'Create', exact: true }).click();

    await expect(page).toHaveURL(/\/alerts\/[0-9a-f-]{36}$/);
    await expect(page.getByRole('heading', { name: TEST_ALERT.name })).toBeVisible();

    const saved = await ownAlerts();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ name: TEST_ALERT.name, description: TEST_ALERT.description, enabled: true });

    await openAlertsAt(page, TEST_ALERT.name);
    await expect(page.getByRole('row', { name: new RegExp(TEST_ALERT.name) })).toContainText(TEST_ALERT.description);
  });

  test('edit alert', async ({ page }) => {
    await openAlertsAt(page, TEST_ALERT.name);
    await page.getByRole('row', { name: new RegExp(TEST_ALERT.name) }).getByRole('button', { name: 'Edit alert' }).click();

    const nameField = page.getByLabel('Name', { exact: true });
    await expect(nameField).toHaveValue(TEST_ALERT.name);
    await nameField.fill(UPDATED_NAME);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Alert saved successfully.')).toBeVisible();
    await expect.poll(async () => (await ownAlerts()).map((a) => a.name)).toEqual([UPDATED_NAME]);

    // Saved, so leaving asks nothing (#608); and the new alert starts without the one that was open (#607).
    await page.keyboard.press('Control+k');
    await page.getByRole('combobox', { name: 'Jump to' }).fill('Create alert');
    await page.getByRole('option', { name: 'Create alert' }).click();
    await expect(page.getByRole('heading', { name: 'New Alert' })).toBeVisible();
    await expect(nameField).toHaveValue('');

    await openAlertsAt(page, UPDATED_NAME);
    await expect(page.getByRole('link', { name: UPDATED_NAME, exact: true })).toBeVisible();
  });

  test('toggle alert enabled', async ({ page }) => {
    await openAlertsAt(page, UPDATED_NAME);

    const row = page.getByRole('row', { name: new RegExp(UPDATED_NAME) });
    const toggle = row.getByRole('switch', { name: `Disable ${UPDATED_NAME}` });
    await expect(toggle).toBeChecked();
    await toggle.click();

    await expect(row.getByRole('switch', { name: `Enable ${UPDATED_NAME}` })).not.toBeChecked();
    await expect.poll(async () => (await ownAlerts())[0]?.enabled).toBe(false);
  });

  test('delete alert', async ({ page }) => {
    await openAlertsAt(page, UPDATED_NAME);

    const row = page.getByRole('row', { name: new RegExp(UPDATED_NAME) });
    await row.getByRole('button', { name: 'Delete alert' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(UPDATED_NAME);
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();

    await expect(dialog).toBeHidden();
    await expect(row).toHaveCount(0);
    await expect.poll(async () => (await ownAlerts()).length).toBe(0);
  });

  test('an alert keeps a channel that is not in the list, and never comes to watch every channel by itself', async ({ page }) => {
    const deleted = await createMllpChannel(api, { name: DELETED_CHANNEL, port: 26_611 });
    const kept = await createMllpChannel(api, { name: KEPT_CHANNEL, port: 26_612 });
    const { id } = await postData<{ id: string }>(api, '/alerts', { name: TEST_ALERT.name, trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'] }, channelIds: [deleted] });
    await removeChannel(api, deleted);
    const watched = async (): Promise<readonly string[]> => [...(await getData<{ channelIds: string[] }>(api, `/alerts/${id}`)).channelIds].sort();

    await page.goto(`/alerts/${id}`);
    await expect(page.getByText('And 1 channel not in your list: deleted, or outside your access. Saving keeps it.')).toBeVisible();
    await page.getByRole('combobox', { name: 'Watched channels' }).fill(KEPT_CHANNEL);
    await page.getByRole('option', { name: KEPT_CHANNEL, exact: true }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Alert saved successfully.')).toBeVisible();
    expect(await watched()).toEqual([deleted, kept].sort());

    await page.getByRole('combobox', { name: 'Channels', exact: true }).click();
    await page.getByRole('option', { name: 'Every channel' }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(watched).toEqual([]);

    await page.reload();
    await page.getByRole('combobox', { name: 'Channels', exact: true }).click();
    await page.getByRole('option', { name: 'Chosen channels' }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Choose the channels this alert watches, or set it to every channel.')).toBeVisible();
  });

  test('empty state when no alerts', async ({ page }) => {
    // The database is shared with other specs, so serve an empty list rather than rely on one.
    await page.route(/\/api\/v1\/alerts\?/, async (route) => {
      await route.fulfill({
        json: { success: true, data: { data: [], pagination: { page: 1, pageSize: 25, total: 0, totalPages: 0 } } },
      });
    });
    await page.goto('/alerts');

    await expect(page.getByText('No alerts configured')).toBeVisible();
    await expect(page.getByText('Create an alert to get notified when channel errors or events occur.')).toBeVisible();
  });

  test('validation on create', async ({ page }) => {
    await page.goto('/alerts');
    await page.getByRole('button', { name: 'Create Alert' }).click();
    await expect(page.getByRole('heading', { name: 'New Alert' })).toBeVisible();

    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page.getByText('Name is required')).toBeVisible();
    await expect(page).toHaveURL(/\/alerts\/new$/);
  });
});
