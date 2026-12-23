// The destination a channel answers from is chosen in the editor, and is the one the deployed channel answers from (#711, D-512).

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { login } from './fixtures/auth.js';
import { adminApi, deployAndStart, getData, postData, removeChannelsNamed } from './fixtures/api.js';
import { sendMllpMessage } from './fixtures/mllp.js';

const CHANNEL = 'E2E Response Destination';
const MLLP_PORT = 18691;
const MESSAGE = 'MSH|^~\\&|E2E|FACILITY|LAB|FACILITY|20261222140000||ADT^A01|RSP001|P|2.5\rPID|||E2E711^^^MRN||PLAYWRIGHT^TEST';

let api: APIRequestContext;
let id = '';

const answering = (name: string, answer: string): Record<string, unknown> =>
  ({ name, connectorType: 'JAVASCRIPT', properties: { script: `return '${answer}';` } });

async function save(page: Page): Promise<string | null> {
  // Gone, so that this save's own notice is the one waited for.
  await expect(page.getByText('Channel saved successfully.')).toBeHidden();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Channel saved successfully.')).toBeVisible();
  return (await getData<{ responseConnectorName: string | null }>(api, `/channels/${id}`)).responseConnectorName;
}

async function openSource(page: Page, changes: Record<string, unknown>): Promise<void> {
  ({ id } = await postData<{ id: string }>(api, '/channels', {
    name: CHANNEL, enabled: true, inboundDataType: 'HL7V2', outboundDataType: 'HL7V2',
    sourceConnectorType: 'TCP_MLLP', sourceConnectorProperties: { host: '127.0.0.1', port: MLLP_PORT, responseMode: 'PASSTHROUGH' },
    destinations: [answering('Archive', 'from the archive'), answering('Lab', 'from the lab')],
    ...changes,
  }));
  await login(page);
  await page.goto(`/channels/${id}`);
  await page.getByRole('tab', { name: 'Source' }).click();
}

async function choose(page: Page, name: string): Promise<void> {
  await page.getByRole('combobox', { name: 'Response Destination' }).click();
  await page.getByRole('option', { name }).click();
}

test.describe('The destination a channel answers from', () => {
  test.beforeAll(async () => {
    api = await adminApi();
  });

  test.beforeEach(async () => {
    await removeChannelsNamed(api, CHANNEL);
  });

  test.afterAll(async () => {
    await removeChannelsNamed(api, CHANNEL);
    await api?.dispose();
  });

  test('CHAN-EDIT-08, CHAN-EDIT-09: is chosen on the Source tab, follows a rename, and gives the sender its answer', async ({ page }) => {
    await openSource(page, {});
    // The MLLP source has a Response Mode of its own, above the channel's.
    await page.getByRole('combobox', { name: 'Response Mode' }).last().click();
    await page.getByRole('option', { name: /^Destination/ }).click();
    await choose(page, 'Lab');
    expect(await save(page)).toBe('Lab');

    await page.getByRole('tab', { name: 'Destinations' }).click();
    await page.getByRole('button', { name: /^Lab/ }).click();
    await page.getByRole('textbox', { name: 'Destination Name' }).fill('Main lab');
    expect(await save(page)).toBe('Main lab');

    await deployAndStart(api, id);
    expect(await sendMllpMessage(MLLP_PORT, MESSAGE)).toBe('from the lab');
  });

  test('CHAN-EDIT-10: is shown as an API client set it, and as missing once it is removed', async ({ page }) => {
    await openSource(page, { responseMode: 'DESTINATION', responseConnectorName: 'Lab' });
    await expect(page.getByRole('combobox', { name: 'Response Destination' })).toHaveText('Lab');

    await page.getByRole('tab', { name: 'Destinations' }).click();
    await page.getByRole('button', { name: /^Lab/ }).click();
    await page.getByRole('button', { name: 'remove destination' }).click();
    await expect(page.getByText('no destination "Lab"')).toBeVisible();
    await page.getByRole('button', { name: 'Choose' }).click();
    await choose(page, 'Archive');
    await expect(page.getByText(/does not deploy/)).toBeHidden();
    expect(await save(page)).toBe('Archive');
  });
});
