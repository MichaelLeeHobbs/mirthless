import { test, expect, type APIRequestContext } from '@playwright/test';
import { login } from './fixtures/auth.js';
import { adminApi, createMllpChannel, deployAndStart, getData, removeChannel, removeChannelsNamed } from './fixtures/api.js';
import { sendMllpMessage } from './fixtures/mllp.js';

const CHANNEL_NAME = 'E2E Reprocess Job';
const MLLP_PORT = 18695;
const message = (id: string, patient: string): string => [`MSH|^~\\&|E2E_LAB|NORTH|E2E_EHR|HOSP|20261223091400||ORU^R01|${id}|P|2.5.1`, `PID|1||${patient}^^^NORTH^MR`].join('\r');

let api: APIRequestContext;
let channelId = '';
const stored = async (): Promise<number> => (await getData<{ total: number }>(api, `/channels/${channelId}/messages`)).total;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  api = await adminApi();
  await removeChannelsNamed(api, CHANNEL_NAME);
  channelId = await createMllpChannel(api, {
    name: CHANNEL_NAME, port: MLLP_PORT,
    destinations: [{ name: 'Lab', enabled: true, connectorType: 'JAVASCRIPT', properties: { script: 'return "sent";' }, queueMode: 'NEVER' }],
  });
  await deployAndStart(api, channelId);
  for (const [id, patient] of [['JOB001', 'E2E501'], ['JOB002', 'E2E501'], ['JOB003', 'E2E502']] as const) {
    expect(await sendMllpMessage(MLLP_PORT, message(id, patient))).toContain(`MSA|AA|${id}`);
  }
});

test.afterAll(async () => {
  if (channelId) await removeChannel(api, channelId);
  await api?.dispose();
});

test('MSG-REP-05, MSG-REP-07: the messages that a filter matches are reprocessed, after what it would do was shown', async ({ page }) => {
  await login(page);
  await page.goto(`/channels/${channelId}/messages`);
  await page.getByLabel('Search content').fill('E2E501');
  await expect(page.locator('table tbody tr')).toHaveCount(2);

  await page.getByRole('button', { name: 'Reprocess matching' }).click();
  const dialog = page.getByRole('dialog', { name: 'Reprocess messages' });
  await dialog.getByRole('button', { name: 'Show what it would do' }).click();
  const shown = dialog.getByRole('region', { name: 'What it would do' });
  await expect(shown).toContainText('2 new messages, each to Lab');
  await expect(shown).toContainText('Lab has 2 of these already');
  expect(await stored()).toBe(3);

  await dialog.getByLabel('Messages per minute').fill('600');
  await dialog.getByRole('button', { name: 'Reprocess 2' }).click();
  await expect(dialog).toBeHidden();

  const job = page.getByRole('region', { name: 'Reprocess job' });
  await expect(job).toContainText('The last reprocess job is done', { timeout: 15_000 });
  await expect(job).toContainText('2 of 2 reprocessed');
  expect(await stored()).toBe(5);

  await job.getByRole('button', { name: 'Show messages' }).click();
  await page.getByRole('dialog', { name: 'Messages of the reprocess job' }).getByRole('row').nth(1).getByRole('button').last().click();
  await expect(page.getByText(/^Reprocessed from/)).toBeVisible();
});

test('MSG-REP-05, MSG-REP-08: a second look leaves out what was reprocessed, and a slow job can be cancelled', async ({ page }) => {
  const { items } = await getData<{ items: readonly { readonly messageId: number }[] }>(api, `/channels/${channelId}/messages?sort=messageId&sortDir=asc`);
  await login(page);
  await page.goto(`/channels/${channelId}/messages`);
  await page.getByLabel('Message ID').fill(String(items[0]?.messageId));
  await expect(page.locator('table tbody tr')).toHaveCount(1);
  await page.getByRole('button', { name: 'Reprocess matching' }).click();
  const dialog = page.getByRole('dialog', { name: 'Reprocess messages' });
  await dialog.getByRole('button', { name: 'Show what it would do' }).click();
  await expect(dialog).toContainText('No message is left to reprocess.');
  await expect(dialog).toContainText('1 reprocessed before');

  await dialog.getByLabel('Also those that were reprocessed before').check();
  await dialog.getByRole('button', { name: 'Show what it would do' }).click();
  await expect(dialog).toContainText('1 new message, each to Lab');
  await dialog.getByRole('button', { name: 'Close' }).click();

  await page.getByLabel('Message ID').fill('');
  await expect(page.locator('table tbody tr')).toHaveCount(5);
  await page.getByRole('button', { name: 'Reprocess matching' }).click();
  await dialog.getByRole('button', { name: 'Show what it would do' }).click();
  await expect(dialog).toContainText('3 new messages, each to Lab');
  await dialog.getByLabel('Messages per minute').fill('1');
  await dialog.getByRole('button', { name: 'Reprocess 3' }).click();

  const job = page.getByRole('region', { name: 'Reprocess job' });
  await expect(job).toContainText('1 of 3 reprocessed', { timeout: 15_000 });
  await job.getByRole('button', { name: 'Cancel job' }).click();
  await expect(job).toContainText('The last reprocess job was cancelled', { timeout: 15_000 });
  await expect(job).toContainText('2 left');
  expect(await stored()).toBe(6);
});
