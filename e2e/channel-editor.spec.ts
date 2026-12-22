// Two people on one channel: what one of them typed stays, and the save says that the other was there first (#619, D-441).

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { login } from './fixtures/auth.js';
import { API_BASE, adminApi, getData, postData, removeChannelsNamed } from './fixtures/api.js';

const NAME = 'E2E Editor Channel';

interface Stored { readonly name: string; readonly description: string; readonly revision: number; readonly destinations: ReadonlyArray<{ readonly id: string; readonly metaDataId: number; readonly name: string }> }

let api: APIRequestContext;
let id = '';

const stored = (): Promise<Stored> => getData<Stored>(api, `/channels/${id}`);

/** The second writer. */
async function changeElsewhere(description: string): Promise<void> {
  const res = await api.put(`${API_BASE}/channels/${id}`, { data: { description, revision: (await stored()).revision } });
  expect(res.ok(), `PUT /channels/${id} returned ${String(res.status())}`).toBeTruthy();
}

/** The page reads the channel again when the browser is back online, once what it has is over 30 seconds old. */
async function comeBackOnline(page: Page): Promise<void> {
  await page.clock.fastForward(31_000);
  const read = page.waitForResponse((r) => r.request().method() === 'GET' && r.url().endsWith(`/api/v1/channels/${id}`) && r.ok());
  await page.context().setOffline(true);
  await page.context().setOffline(false);
  await (await read).finished();
}

test.describe('Channel editor with a second writer', () => {
  test.beforeAll(async () => {
    api = await adminApi();
  });

  test.beforeEach(async ({ page }) => {
    await removeChannelsNamed(api, NAME);
    ({ id } = await postData<{ id: string }>(api, '/channels', {
      name: NAME, description: 'As stored', enabled: false, inboundDataType: 'RAW', outboundDataType: 'RAW',
      sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {},
    }));
    await page.clock.install();
    await login(page);
    await page.goto(`/channels/${id}`);
    await expect(page.getByLabel('Description', { exact: true })).toHaveValue('As stored');
  });

  test.afterAll(async () => {
    await removeChannelsNamed(api, NAME);
    await api?.dispose();
  });

  test('keeps what was typed when the channel changed elsewhere, and refuses to save over that change', async ({ page }) => {
    const description = page.getByLabel('Description', { exact: true });
    await description.fill('Typed here');
    await changeElsewhere('Changed elsewhere');

    await comeBackOnline(page);
    await page.getByRole('button', { name: 'Save', exact: true }).click();

    await expect(page.getByRole('main').getByText('Channel has been modified by another user')).toBeVisible();
    await expect(description).toHaveValue('Typed here');
    expect((await stored()).description).toBe('Changed elsewhere');
  });

  test('shows the change made elsewhere while nothing is unsaved, and saves on it', async ({ page }) => {
    const description = page.getByLabel('Description', { exact: true });
    await changeElsewhere('Changed elsewhere');

    await comeBackOnline(page);

    await expect(description).toHaveValue('Changed elsewhere');
    await description.fill('Typed after it');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Channel saved successfully.')).toBeVisible();
    expect((await stored()).description).toBe('Typed after it');
  });

  test('a second save keeps the number of a destination that the first one added', async ({ page }) => {
    const save = page.getByRole('button', { name: 'Save', exact: true });
    await page.getByRole('tab', { name: 'Destinations' }).click();
    await page.getByRole('button', { name: 'Add destination' }).click();
    await save.click();
    await expect.poll(async () => (await stored()).destinations.length).toBe(1);
    const [added] = (await stored()).destinations;

    await expect(save).toBeDisabled();
    await page.getByRole('tab', { name: 'Settings' }).click();
    await page.getByLabel('Description', { exact: true }).fill('Second save');
    await save.click();
    await expect.poll(async () => (await stored()).description).toBe('Second save');

    expect((await stored()).destinations).toMatchObject([{ id: added!.id, metaDataId: added!.metaDataId }]);
  });
});
