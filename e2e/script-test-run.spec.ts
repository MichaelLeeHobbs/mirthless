// A developer trusts a test run before deploying (D-286), so it must read the sample as the channel
// in the editor would, unsaved settings included (#474). Only the whole path shows that (#491).

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { login } from './fixtures/auth.js';
import { adminApi, getData, postData, removeChannelsNamed } from './fixtures/api.js';

const PREFIX = 'E2E Script Test Run';
const NAMES = { raw: `${PREFIX} Raw`, delimited: `${PREFIX} Delimited`, hl7: `${PREFIX} HL7` } as const;

const STEP = 'Step under test';

interface Channel {
  readonly id: string;
  readonly transformers: ReadonlyArray<{ readonly inboundProperties: unknown }>;
}

let api: APIRequestContext;

async function createChannel(name: string, dataType: string, script: string, inboundProperties: Record<string, unknown> = {}): Promise<string> {
  const { id } = await postData<Channel>(api, '/channels', {
    name, enabled: false, inboundDataType: dataType, outboundDataType: 'RAW',
    sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];' },
    transformers: [{
      connectorId: null, inboundDataType: dataType, outboundDataType: 'RAW', inboundProperties,
      steps: [{ enabled: true, name: STEP, type: 'JAVASCRIPT', script }],
    }],
  });
  return id;
}

/** Opens the channel's one source transformer step and its test run, with this sample in it. */
async function openTestRun(page: Page, id: string, sample: string): Promise<void> {
  await page.goto(`/channels/${id}`);
  await page.getByRole('tab', { name: 'Source' }).click();
  await page.getByRole('button', { name: /^Source Transformer/ }).click();
  await page.getByRole('button', { name: STEP }).click();
  await page.getByRole('button', { name: 'Test run' }).click();
  const editor = testRun(page).getByRole('group', { name: 'Sample message' });
  await editor.locator('.view-lines').click();
  await page.keyboard.insertText(sample);
  await expect(editor.getByText(`${sample.length} characters`)).toBeVisible();
}

const testRun = (page: Page): ReturnType<Page['getByRole']> => page.getByRole('region', { name: 'Test run' });

/** The server gives a run 30 s to start, which a busy machine can need (#188), and then 5 s. */
const RUN_WAIT = { timeout: 40_000 };

async function expectOutput(page: Page, text: string): Promise<void> {
  await testRun(page).getByRole('button', { name: 'Run', exact: true }).click();
  await expect(testRun(page).getByText('Completed')).toBeVisible(RUN_WAIT);
  // The last run's "Completed" can still be there, so this is a wait for the run too.
  await expect(testRun(page).getByRole('group', { name: 'Output message' }).locator('.view-lines')).toHaveText(text, RUN_WAIT);
}

async function removeAll(): Promise<void> {
  for (const name of Object.values(NAMES)) await removeChannelsNamed(api, name);
}

test.describe('Script test run in the channel editor', () => {
  // Room for two slow runs in one test. The server takes one test run at a time, so another spec that starts one belongs in this file.
  test.describe.configure({ timeout: 120_000 });

  test.beforeAll(async () => {
    api = await adminApi();
    await removeAll();
  });

  test.afterAll(async () => {
    await removeAll();
    await api?.dispose();
  });

  test.beforeEach(async ({ page }) => { await login(page); });

  test('runs a transformer step on the sample and shows what it made of it', async ({ page }) => {
    const id = await createChannel(NAMES.raw, 'RAW', 'return String(msg).toUpperCase();');
    await openTestRun(page, id, 'order-17');
    await expectOutput(page, 'ORDER-17');
  });

  test('reads a delimited sample with the column delimiter in the editor, not the saved one', async ({ page }) => {
    const saved = { delimited: { columnDelimiter: ',', columnNames: ['mrn', 'name'] } };
    const id = await createChannel(NAMES.delimited, 'DELIMITED', 'return msg[0].name;', saved);
    // The delimiter last: a run must use it although the sample did not change after it.
    await openTestRun(page, id, 'A1|DOE,JANE');
    await expectOutput(page, 'JANE');
    await page.getByLabel('Column delimiter').fill('|');
    await expectOutput(page, 'DOE,JANE');

    const { transformers } = await getData<Channel>(api, `/channels/${id}`);
    expect(transformers.map((t) => t.inboundProperties)).toEqual([expect.objectContaining({ delimited: expect.objectContaining({ columnDelimiter: ',' }) })]);
  });

  test('reads a hex escape as code points for an HL7 channel that has the switch on', async ({ page }) => {
    const id = await createChannel(NAMES.hl7, 'HL7V2', "return msg.getText('NTE.3');", { hl7: { hexCodePoints: true } });
    await openTestRun(page, id, 'MSH|^~\\&|LAB|HOSP|EHR|HOSP|20260101||ORU^R01|1|P|2.5\nNTE|1||it\\X2019\\s');
    await expect(page.getByLabel('The sender writes hex escapes as Unicode code points')).toBeChecked();
    await expectOutput(page, 'it’s');
  });
});
