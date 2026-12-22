import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { login } from './fixtures/auth.js';
import { API_BASE, adminApi, createMllpChannel, getData, removeChannel, removeChannelsNamed } from './fixtures/api.js';
import { DEPLOY_CHANNEL } from './fixtures/test-data.js';

let api: APIRequestContext;
let channelId = '';

// Flat view: the grouped view has no checkboxes.
async function selectChannel(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByRole('button', { name: 'flat view' }).click();
  await page.getByRole('row', { name: new RegExp(DEPLOY_CHANNEL.name) }).getByRole('checkbox').check();
  await expect(page.getByText('1 selected')).toBeVisible();
}

async function runAction(page: Page, action: 'Deploy' | 'Start' | 'Stop' | 'Undeploy', state: string): Promise<void> {
  await selectChannel(page);
  const toolbar = page.getByText('1 selected').locator('..');
  await toolbar.getByRole('button', { name: action, exact: true }).click();

  const row = page.getByRole('row', { name: new RegExp(DEPLOY_CHANNEL.name) });
  const label = state.charAt(0) + state.slice(1).toLowerCase();
  await expect(row.getByText(label, { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect.poll(channelState).toBe(state);
}

async function channelState(): Promise<string> {
  const res = await api.get(`${API_BASE}/channels/${channelId}/status`);
  if (res.status() === 404) return 'UNDEPLOYED';
  return (await getData<{ state: string }>(api, `/channels/${channelId}/status`)).state;
}

test.describe('Channel Deployment', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    api = await adminApi();
    await removeChannelsNamed(api, DEPLOY_CHANNEL.name);
    channelId = await createMllpChannel(api, {
      name: DEPLOY_CHANNEL.name,
      port: DEPLOY_CHANNEL.sourcePort,
      initialState: 'STOPPED',
    });
  });

  test.afterAll(async () => {
    if (channelId) await removeChannel(api, channelId);
    await api?.dispose();
  });

  test.beforeEach(async ({ page }) => {
    await login(page);
  });

  test('new channel shows as undeployed on the dashboard', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: 'flat view' }).click();
    const row = page.getByRole('row', { name: new RegExp(DEPLOY_CHANNEL.name) });
    await expect(row.getByText('Undeployed', { exact: true })).toBeVisible();
  });

  test('deploy channel from dashboard', async ({ page }) => {
    await runAction(page, 'Deploy', 'STOPPED');
  });

  test('start deployed channel', async ({ page }) => {
    await runAction(page, 'Start', 'STARTED');
  });

  // The browser used to hold the stop back without an error, and send it once it was online (#635).
  test('a stop pressed while offline fails, and is not sent later', async ({ page, context }) => {
    await selectChannel(page);
    await context.setOffline(true);
    await page.getByText('1 selected').locator('..').getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(page.locator('.MuiSnackbar-root').getByRole('alert')).toContainText('Failed to fetch');

    const sent: string[] = [];
    page.on('request', (r) => { sent.push(`${r.method()} ${new URL(r.url()).pathname}`); });
    await context.setOffline(false);
    await page.waitForFunction('navigator.onLine');
    // One round trip, so that what the page sends once it is online has gone out.
    await page.evaluate(async () => { await fetch('/api/v1/health'); });
    expect(sent.filter((s) => s.startsWith('POST') && s.endsWith('/stop'))).toEqual([]);
    expect(await channelState()).toBe('STARTED');
  });

  test('a message that could not be sent is offered again, and says when it is sent (#650)', async ({ page }) => {
    const text = 'MSH|^~\\&|E2E|LAB|||20261222||ADT^A01|E2E650|T|2.5';
    const path = `**/api/v1/channels/${channelId}/send-message`;
    const said = page.locator('.MuiSnackbar-root').getByRole('alert');
    const dialog = page.getByRole('dialog');
    const open = async (): Promise<void> => {
      await page.getByRole('row', { name: new RegExp(DEPLOY_CHANNEL.name) }).click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Send Message' }).click();
      await expect(dialog.locator('.monaco-editor').first()).toBeVisible();
    };
    await page.goto('/');
    await page.getByRole('button', { name: 'flat view' }).click();
    await page.route(path, (route) => route.abort());
    await open();
    await dialog.locator('.monaco-editor').first().click();
    await page.keyboard.insertText(text);
    await dialog.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(said).toContainText(`It is not known whether the message to ${DEPLOY_CHANNEL.name} arrived.`);

    await page.unroute(path);
    await open();
    await expect(dialog.getByRole('alert')).toContainText('It is not known whether this message arrived');
    await expect(dialog.locator('.view-lines')).toContainText('E2E650');
    const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/send-message'));
    await dialog.getByRole('button', { name: 'Send', exact: true }).click();
    expect((await sent).postDataJSON()).toEqual({ content: text });
    await expect(said).toContainText('Message sent successfully');
  });

  test('stop running channel', async ({ page }) => {
    await runAction(page, 'Stop', 'STOPPED');
  });

  test('undeploy stopped channel', async ({ page }) => {
    await runAction(page, 'Undeploy', 'UNDEPLOYED');
  });
});
