// The Channels page takes a Mirth export: a preview by channel, then the import (#848).

import { randomUUID } from 'node:crypto';
import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { login } from './fixtures/auth.js';
import { adminApi, getAllPages, removeChannelsNamed } from './fixtures/api.js';

const RUN_ID = Date.now().toString(36);
const PLAIN = { id: randomUUID(), name: `e2e-mirth-plain-${RUN_ID}`, polling: '', deployScript: '' };
// Mirth polls it at a time of day, which holds the channel until someone sets when it runs here.
const SCHEDULED = {
  id: randomUUID(), name: `e2e-mirth-scheduled-${RUN_ID}`,
  polling: '<pollConnectorProperties version="4.5.0"><pollingType>TIME</pollingType><pollingHour>3</pollingHour></pollConnectorProperties>',
  deployScript: '',
};
const DRAFTED = { id: randomUUID(), name: `e2e-mirth-drafted-${RUN_ID}`, polling: '', deployScript: "globalMap.put('units', new Packages.com.example.Units());" };

const steps = '<elements/><inboundDataType>RAW</inboundDataType><outboundDataType>RAW</outboundDataType><inboundProperties/><outboundProperties/>';

const channelXml = ({ id, name, polling, deployScript }: typeof PLAIN): string => `<channel version="4.5.0"><id>${id}</id><name>${name}</name><revision>1</revision><deployScript>${deployScript}</deployScript>
  <sourceConnector version="4.5.0"><metaDataId>0</metaDataId><name>sourceConnector</name>
    <properties class="com.mirth.connect.connectors.vm.VmReceiverProperties" version="4.5.0">${polling}</properties>
    <transformer version="4.5.0">${steps}</transformer><filter version="4.5.0"><elements/></filter><transportName>Channel Reader</transportName><enabled>true</enabled>
  </sourceConnector><destinationConnectors/>
  <exportData><metadata><enabled>true</enabled></metadata></exportData></channel>`;

const EXPORT = {
  name: 'Lab.xml',
  mimeType: 'text/xml',
  buffer: Buffer.from(`<channelGroup version="4.5.0"><id>${randomUUID()}</id><name>Lab</name><channels>${[PLAIN, SCHEDULED, DRAFTED].map(channelXml).join('')}</channels></channelGroup>`),
};

let api: APIRequestContext;

async function pickExport(page: Page): Promise<Locator> {
  await login(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type="file"]').setInputFiles(EXPORT);
  await expect(dialog.getByText('Preview: nothing is imported yet')).toBeVisible();
  return dialog;
}

const row = (dialog: Locator, name: string): Locator => dialog.getByRole('list', { name: 'Channels in the file' }).getByRole('listitem').filter({ hasText: name });

const channelNames = async (): Promise<readonly string[]> =>
  (await getAllPages<{ name: string }>(api, '/channels')).map((c) => c.name).filter((name) => name.endsWith(RUN_ID)).sort();

test.describe('Import from Mirth Connect', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => { api = await adminApi(); });

  test.afterAll(async () => {
    for (const { name } of [PLAIN, SCHEDULED, DRAFTED]) await removeChannelsNamed(api, name);
    await api.dispose();
  });

  test('shows what the file would make by channel, and imports nothing yet', async ({ page }) => {
    const dialog = await pickExport(page);
    await expect(dialog.getByText('3 channels in the file, 2 disabled until you decide, 1 with scripts to check')).toBeVisible();
    await expect(dialog.getByText(/^The channel group "Lab" is not made here/)).toBeVisible();
    await expect(row(dialog, PLAIN.name).getByText('Disabled until you decide')).toHaveCount(0);

    await row(dialog, SCHEDULED.name).getByRole('button', { name: `Details of ${SCHEDULED.name}` }).click();
    await expect(dialog.getByRole('heading', { name: 'Why it is disabled until you decide' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    expect(await channelNames()).toEqual([]);
  });

  test('imports the channels and leads to one that is held, which says why', async ({ page }) => {
    const dialog = await pickExport(page);
    await row(dialog, SCHEDULED.name).getByRole('button', { name: `Details of ${SCHEDULED.name}` }).click();
    const reason = await dialog.getByRole('heading', { name: 'Why it is disabled until you decide' }).locator('xpath=following-sibling::ul/li').first().innerText();
    await dialog.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(dialog.getByText('Import complete: 3 created, 0 updated, 0 skipped')).toBeVisible();
    expect(await channelNames()).toEqual([DRAFTED.name, PLAIN.name, SCHEDULED.name]);

    const opened = page.waitForEvent('popup');
    await row(dialog, SCHEDULED.name).getByRole('link', { name: SCHEDULED.name }).click();
    const editor = await opened;
    await expect(editor).toHaveURL(new RegExp(`/channels/${SCHEDULED.id}$`));
    await expect(editor.getByRole('textbox', { name: 'Description' })).toHaveValue(new RegExp(reason.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    // The report is still there for the next channel.
    await row(dialog, DRAFTED.name).getByRole('button', { name: `Details of ${DRAFTED.name}` }).click();
    await expect(row(dialog, DRAFTED.name).getByText('Channel deploy script: 1 piece left to write')).toBeVisible();
    const next = page.waitForEvent('popup');
    await row(dialog, DRAFTED.name).getByRole('link', { name: DRAFTED.name }).click();
    await expect((await next).getByText('1 script converted from Mirth waits for someone to check and accept: 1 on Scripts.')).toBeVisible();
  });

  test('imports the same file again as copies', async ({ page }) => {
    const dialog = await pickExport(page);
    await dialog.getByRole('combobox', { name: 'Collision Mode' }).click();
    await page.getByRole('option', { name: /^Create New/ }).click();
    await dialog.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(dialog.getByText('Import complete: 3 created, 0 updated, 0 skipped')).toBeVisible();
    const copy = await row(dialog, PLAIN.name).getByRole('link').getAttribute('href');
    expect(copy).toMatch(/^\/channels\/[0-9a-f-]{36}$/);
    expect(copy).not.toContain(PLAIN.id);
  });
});
