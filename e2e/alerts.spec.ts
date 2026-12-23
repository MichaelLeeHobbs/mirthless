import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { login } from './fixtures/auth.js';
import { adminApi, createMllpChannel, deleteOk, deployAndStart, getAllPages, getData, postData, removeChannel, removeChannelsNamed } from './fixtures/api.js';
import { sendMllpMessage } from './fixtures/mllp.js';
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

  test('an alert on the queue of one destination, and one on silence in active hours, are saved as they were set', async ({ page }) => {
    await removeChannelsNamed(api, KEPT_CHANNEL);
    const channel = await createMllpChannel(api, {
      name: KEPT_CHANNEL, port: 26_613,
      destinations: ['Lab', 'Archive'].map((name) => ({ name, enabled: true, connectorType: 'JAVASCRIPT', properties: { script: 'return "sent";' }, queueMode: 'ALWAYS' })),
    });
    const trigger = async (): Promise<unknown> => {
      const [alert] = await ownAlerts();
      return (await getData<{ trigger: unknown }>(api, `/alerts/${alert!.id}`)).trigger;
    };
    const { destinations } = await getData<{ destinations: readonly { name: string; metaDataId: number }[] }>(api, `/channels/${channel}`);
    const destination = destinations.find((d) => d.name === 'Archive');
    const chooseTrigger = async (kind: string): Promise<void> => {
      await page.getByRole('combobox', { name: 'Trigger when' }).click();
      await page.getByRole('option', { name: kind }).click();
    };

    for (const alert of await ownAlerts()) await deleteOk(api, `/alerts/${alert.id}`);
    await page.goto('/alerts/new');
    await page.getByLabel('Name', { exact: true }).fill(TEST_ALERT.name);
    await page.getByRole('combobox', { name: 'Channels', exact: true }).click();
    await page.getByRole('option', { name: 'Chosen channels' }).click();
    await page.getByRole('combobox', { name: 'Watched channels' }).fill(KEPT_CHANNEL);
    await page.getByRole('option', { name: KEPT_CHANNEL, exact: true }).click();
    await chooseTrigger('Messages pile up in a queue');
    await page.getByRole('combobox', { name: 'Queue' }).click();
    await page.getByRole('option', { name: destination!.name, exact: true }).click();
    await page.getByLabel('More than this many messages').fill('40');
    await page.getByLabel('For this many minutes').fill('');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page.getByText('Correct the marked fields of the trigger.')).toBeVisible();
    await page.getByLabel('For this many minutes').fill('3');
    await page.getByRole('checkbox', { name: 'A message is queued for too long' }).check();
    await page.getByLabel('Longer than this many minutes').fill('15');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page).toHaveURL(/\/alerts\/[0-9a-f-]{36}$/);
    expect(await trigger()).toEqual({ type: 'QUEUE_DEPTH', depth: { moreThan: 40, forMinutes: 3 }, oldestMinutes: 15, destination: destination!.metaDataId });

    await page.reload();
    await expect(page.getByRole('combobox', { name: 'Queue' })).toHaveText(destination!.name);
    await expect(page.getByLabel('More than this many messages')).toHaveValue('40');

    await chooseTrigger('A started channel receives no messages');
    await page.getByRole('checkbox', { name: 'Only during active hours' }).check();
    await page.getByRole('checkbox', { name: 'Fri' }).uncheck();
    await page.getByLabel('From').fill('22:00');
    await page.getByLabel('To', { exact: true }).fill('06:30');
    await expect(page.getByText('On the next day.')).toBeVisible();
    await page.getByRole('combobox', { name: 'Time zone' }).fill('Europe/Ber');
    await page.getByRole('option', { name: 'Europe/Berlin' }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Alert saved successfully.')).toBeVisible();
    expect(await trigger()).toEqual({
      type: 'NO_MESSAGES', windowMinutes: 60,
      activeHours: { days: ['MON', 'TUE', 'WED', 'THU'], start: '22:00', end: '06:30', timeZone: 'Europe/Berlin' },
    });
  });

  test('an alert that cannot be delivered is marked until its action is changed (#336)', async ({ page }) => {
    for (const alert of await ownAlerts()) await deleteOk(api, `/alerts/${alert.id}`);
    await removeChannelsNamed(api, KEPT_CHANNEL);
    const channel = await createMllpChannel(api, {
      name: KEPT_CHANNEL, port: 26_614,
      destinations: [{ name: 'Lab', enabled: true, connectorType: 'JAVASCRIPT', properties: { script: 'throw new Error("lab is away");' }, queueMode: 'NEVER' }],
    });
    // Into the channel it is about, which is refused at once: any other failure is tried again for minutes.
    await postData(api, '/alerts', {
      name: TEST_ALERT.name, trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'] }, channelIds: [channel], actions: [{ type: 'CHANNEL', channelId: channel }],
    });
    await deployAndStart(api, channel);
    await sendMllpMessage(26_614, 'MSH|^~\\&|E2E|FACILITY|LAB|FACILITY|20260228140000||ADT^A01|E2E336|P|2.5\rPID|1||336');
    await expect.poll(async () => (await getAllPages<AlertRow & { failures: readonly unknown[] }>(api, '/alerts')).find((a) => a.name === TEST_ALERT.name)?.failures).toHaveLength(1);

    await openAlertsAt(page, TEST_ALERT.name);
    const row = page.getByRole('row', { name: new RegExp(TEST_ALERT.name) });
    await expect(row.getByText('Not delivered')).toBeVisible();
    await expect(row).toContainText('An alert cannot be sent into the channel it is about');
    await row.getByRole('link', { name: TEST_ALERT.name, exact: true }).click();
    const mark = page.getByText('The last alert did not arrive');
    await expect(mark).toContainText('after 1 attempt)');

    await page.getByRole('combobox', { name: 'Type' }).click();
    await page.getByRole('option', { name: 'Email', exact: true }).click();
    const recipients = page.getByLabel(/^Recipients/);
    await recipients.pressSequentially('oncall@example.test, lead@example.test');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Alert saved successfully.')).toBeVisible();

    await expect(mark).toHaveCount(0);
    await expect(recipients).toHaveValue('oncall@example.test, lead@example.test');
    await openAlertsAt(page, TEST_ALERT.name);
    await expect(row.getByText('Not delivered')).toHaveCount(0);
  });

  test('a webhook is saved, and its secrets are never shown again (#336)', async ({ page }) => {
    for (const alert of await ownAlerts()) await deleteOk(api, `/alerts/${alert.id}`);
    const answers: Promise<string>[] = [];
    page.on('response', (response) => { if (response.url().includes('/api/v1/alerts')) answers.push(response.text().catch(() => '')); });

    await page.goto('/alerts/new');
    await page.getByLabel('Name', { exact: true }).fill(TEST_ALERT.name);
    // Off, or the failures of another spec's channel would be sent.
    await page.getByRole('switch', { name: 'Enabled' }).uncheck();
    await page.getByRole('button', { name: 'Add Action' }).click();
    await page.getByRole('combobox', { name: 'Type' }).click();
    await page.getByRole('option', { name: 'Webhook' }).click();
    await page.getByRole('combobox', { name: 'Service' }).click();
    await page.getByRole('option', { name: 'PagerDuty' }).click();
    await expect(page.getByText('The body uses ${key}: enter the key')).toBeVisible();
    await page.getByLabel('Key', { exact: true }).fill('E2E-R0UT1NG');
    await page.getByLabel('URL', { exact: true }).fill('http://127.0.0.1:3000/E2E-PATH');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page.getByRole('main').getByText('A webhook cannot be sent to 127.0.0.1: it is a loopback or reserved address')).toBeVisible();

    await page.getByLabel('URL', { exact: true }).fill('https://hooks.example.test/E2E-PATH');
    await page.getByRole('button', { name: 'Add header' }).click();
    await page.getByLabel('Header', { exact: true }).fill('X-Site');
    await page.getByLabel('Value of X-Site', { exact: true }).fill('E2E-V4LUE');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page).toHaveURL(/\/alerts\/[0-9a-f-]{36}$/);

    await page.reload();
    await expect(page.getByText('Goes to hooks.example.test.')).toBeVisible();
    await expect(page.getByLabel('Header', { exact: true })).toHaveValue('X-Site');
    for (const label of ['URL', 'Value of X-Site', 'Key']) {
      await expect(page.getByLabel(label, { exact: true })).toHaveValue('');
      await expect(page.getByLabel(label, { exact: true })).toHaveAttribute('placeholder', 'Saved. Type to replace.');
    }

    await page.getByRole('combobox', { name: 'Method' }).click();
    await page.getByRole('option', { name: 'PUT' }).click();
    await page.getByRole('combobox', { name: 'Trigger when' }).click();
    await page.getByRole('option', { name: 'A started channel receives no messages' }).click();
    await page.getByRole('switch', { name: 'Also send when it is over' }).check();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Alert saved successfully.')).toBeVisible();
    const shown = (await Promise.all(answers)).join('\n');
    expect(shown).toContain('hooks.example.test');
    expect(shown).toContain('"whenCleared":true');
    expect(shown).not.toMatch(/E2E-PATH|E2E-V4LUE|E2E-R0UT1NG/);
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
