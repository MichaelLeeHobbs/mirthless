// Users can't be deleted, so each run uses names of its own (D-289).

import { readFile } from 'node:fs/promises';
import { test, expect, type APIRequestContext } from '@playwright/test';
import { login } from './fixtures/auth.js';
import { API_BASE, adminApi, deleteOk, getData, postData, removeChannel } from './fixtures/api.js';
import { toDateTimeLocal } from '../packages/web/src/lib/datetime-local.js';

const RUN_ID = Date.now().toString(36);
const USERNAME = `e2e-access-view-${RUN_ID}`;
const PASSWORD = 'AccessView123!';
const CHANNEL = `e2e-access-view-${RUN_ID}`;
const OTHER_CHANNEL = `e2e-access-other-${RUN_ID}`;

interface RoleRow { readonly id: string; readonly name: string }

let api: APIRequestContext;
let userId: string;
let groupId: string;
let channelId: string;
let otherChannelId: string;
/** A whole second after the user was created as a viewer and before the scoped assignment replaced that. */
let whileViewer: Date;

test.describe.serial('Who can access a channel', () => {
  test.beforeAll(async () => {
    api = await adminApi();
    groupId = (await postData<{ id: string }>(api, '/channel-groups', { name: `e2e-access-view-${RUN_ID}`, description: '' })).id;
    const channel = { inboundDataType: 'RAW', outboundDataType: 'RAW', sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {}, responseMode: 'NONE' };
    channelId = (await postData<{ id: string }>(api, '/channels', { ...channel, name: CHANNEL, groupId })).id;
    otherChannelId = (await postData<{ id: string }>(api, '/channels', { ...channel, name: OTHER_CHANNEL })).id;
    userId = (await postData<{ id: string }>(api, '/users', {
      username: USERNAME, email: `${USERNAME}@example.test`, password: PASSWORD, role: 'viewer',
    })).id;
    // The field takes whole seconds and the audit rows carry the database's clock,
    // so leave most of a second on each side for the two clocks to differ.
    whileViewer = new Date(Math.ceil((Date.now() + 800) / 1000) * 1000);
    await expect.poll(() => Date.now() > whileViewer.getTime() + 800, { timeout: 5000 }).toBe(true);
    const role = (await getData<RoleRow[]>(api, '/roles')).find((r) => r.name === 'channel-viewer')!;
    const set = await api.put(`${API_BASE}/users/${userId}/assignments`, { data: { assignments: [{ roleId: role.id, groupIds: [groupId], reason: 'e2e' }] } });
    expect(set.ok()).toBeTruthy();
  });

  test.afterAll(async () => {
    if (channelId) await removeChannel(api, channelId);
    if (otherChannelId) await removeChannel(api, otherChannelId);
    if (userId) {
      await api.put(`${API_BASE}/users/${userId}/assignments`, { data: { assignments: [] } });
      await deleteOk(api, `/users/${userId}`);
    }
    if (groupId) await deleteOk(api, `/channel-groups/${groupId}`);
    await api.dispose();
  });

  test('the Access tab lists a group-scoped holder, and exports the list', async ({ page }) => {
    await login(page);
    await page.goto(`/channels/${channelId}`);
    await page.getByRole('tab', { name: 'Access' }).click();

    const row = page.getByRole('row', { name: new RegExp(USERNAME) });
    await expect(row).toContainText('Read messages');
    await expect(row).toContainText(`channel-viewer · e2e-access-view-${RUN_ID}`);

    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export CSV' }).click();
    const file = await (await download).path();
    const csv = await readFile(file, 'utf8');
    expect(csv.split('\r\n')[0]).toBe('As of,Person,Access,Permissions,Role,Scope,Until');
    expect(csv).toContain(`,${USERNAME},Assignment,`);
  });

  test('as of an earlier time, it shows the access held then', async ({ page }) => {
    await login(page);
    await page.goto(`/channels/${channelId}`);
    await page.getByRole('tab', { name: 'Access' }).click();
    const row = page.getByRole('row', { name: new RegExp(USERNAME) });
    await expect(row).toContainText('channel-viewer');

    await page.getByLabel('As of').fill(toDateTimeLocal(whileViewer.toISOString()));
    await expect(page.getByText(/^Through GalvaniGraph, as of /)).toBeVisible();
    await expect(row).toContainText('viewer · All channels');
    await expect(row).not.toContainText('channel-viewer');

    await page.getByLabel('As of').fill('2000-01-01T00:00:00');
    await expect(page.getByText(/history starts at/i)).toBeVisible();

    await page.getByRole('button', { name: 'Now' }).click();
    await expect(row).toContainText('channel-viewer');
  });

  test('the dashboard offers what the person may do with a group (#605)', async ({ page }) => {
    await login(page, { username: USERNAME, password: PASSWORD });
    const openGrouped = async (): Promise<void> => {
      await page.goto('/');
      await page.getByRole('button', { name: 'grouped view' }).click();
      await expect(page.getByRole('button', { name: new RegExp(`^(Collapse|Expand) e2e-access-view-${RUN_ID}$`) })).toBeVisible();
    };
    const menuButton = page.getByRole('button', { name: `Group actions for e2e-access-view-${RUN_ID}` });
    const newGroup = page.getByRole('button', { name: 'New Group' });

    await openGrouped();
    await expect(newGroup).toHaveCount(0);
    await expect(menuButton).toHaveCount(0);

    const roles = await getData<RoleRow[]>(api, '/roles');
    const becomes = async (name: string): Promise<void> => {
      const roleId = roles.find((r) => r.name === name)!.id;
      const set = await api.put(`${API_BASE}/users/${userId}/assignments`, { data: { assignments: [{ roleId, groupIds: [groupId], reason: 'e2e' }] } });
      expect(set.ok()).toBeTruthy();
      // The page keeps the grants it was given at sign-in.
      await login(page, { username: USERNAME, password: PASSWORD });
      await openGrouped();
    };

    await becomes('channel-developer');
    await expect(newGroup).toHaveCount(0);
    await expect(menuButton).toHaveCount(0);

    await becomes('channel-deployer');
    await menuButton.click();
    await expect(page.getByRole('menuitem')).toHaveText([CHANNEL, 'Deploy all', 'Start all', 'Stop all', 'Undeploy all']);
    await expect(newGroup).toHaveCount(0);
  });

  test('the dashboard offers what the person may do with a channel (#624)', async ({ page }) => {
    const roles = await getData<RoleRow[]>(api, '/roles');
    const roleId = (name: string): string => roles.find((r) => r.name === name)!.id;
    const set = await api.put(`${API_BASE}/users/${userId}/assignments`, {
      data: { assignments: [{ roleId: roleId('viewer'), groupIds: null, reason: 'e2e' }, { roleId: roleId('channel-deployer'), groupIds: [groupId], reason: 'e2e' }] },
    });
    expect(set.ok()).toBeTruthy();
    await login(page, { username: USERNAME, password: PASSWORD });
    await page.goto('/');
    await page.getByRole('button', { name: 'flat view' }).click();

    const offers = async (channel: string, items: readonly string[]): Promise<void> => {
      await page.getByRole('row', { name: new RegExp(channel) }).click({ button: 'right' });
      await expect(page.getByRole('menuitem')).toHaveText([channel, ...items]);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menu')).toHaveCount(0);
    };
    await expect(page.getByRole('checkbox', { name: `Select ${OTHER_CHANNEL}` })).toBeVisible();
    await offers(CHANNEL, ['Edit', 'Messages', 'Enable', 'Deploy', 'Change Group', 'Clone', 'Export']);
    await offers(OTHER_CHANNEL, ['Edit', 'Messages', 'Export']);

    const deploy = page.getByRole('button', { name: 'Deploy', exact: true });
    await page.getByRole('checkbox', { name: `Select ${CHANNEL}` }).check();
    await expect(deploy).toBeEnabled();
    await page.getByRole('checkbox', { name: `Select ${OTHER_CHANNEL}` }).check();
    await expect(deploy).toBeDisabled();
    await expect(page.getByText('You cannot deploy every selected channel: that requires channels:deploy on each')).toBeVisible();
  });

  test('the channel editor saves a channel, and test runs its scripts, only where the person may change it (#639, #660)', async ({ page }) => {
    const roles = await getData<RoleRow[]>(api, '/roles');
    const roleId = (name: string): string => roles.find((r) => r.name === name)!.id;
    const set = await api.put(`${API_BASE}/users/${userId}/assignments`, {
      data: { assignments: [{ roleId: roleId('viewer'), groupIds: null, reason: 'e2e' }, { roleId: roleId('channel-developer'), groupIds: [groupId], reason: 'e2e' }] },
    });
    expect(set.ok()).toBeTruthy();
    await login(page, { username: USERNAME, password: PASSWORD });

    const save = page.getByRole('button', { name: 'Save' });
    const describeAs = async (id: string, text: string): Promise<void> => {
      await page.goto(`/channels/${id}`);
      await page.getByRole('textbox', { name: 'Description' }).fill(text);
    };
    const testRun = page.getByRole('button', { name: 'Test run' });
    const openScript = async (): Promise<void> => {
      await page.getByRole('tab', { name: 'Scripts' }).click();
      await page.getByRole('button', { name: 'Preprocessor' }).click();
    };
    await describeAs(otherChannelId, 'not mine to change');
    await expect(page.getByLabel('Requires channels:write permission on this channel')).toBeVisible();
    await expect(save).toBeDisabled();
    await expect(page.getByRole('combobox', { name: 'Channel Group' })).toBeDisabled();
    await openScript();
    await expect(testRun).toBeDisabled();

    await describeAs(channelId, 'changed by someone of the group');
    await save.click();
    await expect(page.getByText('Channel saved successfully.')).toBeVisible();
    await openScript();
    await expect(testRun).toBeEnabled();
  });
});
