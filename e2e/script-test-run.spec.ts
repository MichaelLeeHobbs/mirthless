// A developer trusts a test run before deploying (D-286), so it must read the sample as the channel
// in the editor would, unsaved settings included (#474). Only the whole path shows that (#491).

import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { login } from './fixtures/auth.js';
import { adminApi, deployAndStart, getData, postData, removeChannelsNamed } from './fixtures/api.js';

const PREFIX = 'E2E Script Test Run';
const NAMES = { raw: `${PREFIX} Raw`, delimited: `${PREFIX} Delimited`, hl7: `${PREFIX} HL7`, whole: `${PREFIX} Whole Channel`, replay: `${PREFIX} Replay` } as const;

const STEP = 'Step under test';

interface Channel {
  readonly id: string;
  readonly transformers: ReadonlyArray<{ readonly inboundProperties: unknown }>;
}

let api: APIRequestContext;

async function createChannel(name: string, dataType: string, script: string, inboundProperties: Record<string, unknown> = {}, more: Record<string, unknown> = {}): Promise<string> {
  const { id } = await postData<Channel>(api, '/channels', {
    name, enabled: false, inboundDataType: dataType, outboundDataType: 'RAW',
    sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];' },
    transformers: [{
      connectorId: null, inboundDataType: dataType, outboundDataType: 'RAW', inboundProperties,
      steps: [{ enabled: true, name: STEP, type: 'JAVASCRIPT', script }],
    }],
    ...more,
  });
  return id;
}

async function openStep(page: Page): Promise<void> {
  await page.getByRole('tab', { name: 'Source' }).click();
  await page.getByRole('button', { name: /^Source Transformer/ }).click();
  await page.getByRole('button', { name: STEP }).click();
}

/** Opens the channel's one source transformer step and its test run, with this sample in it. */
async function openTestRun(page: Page, id: string, sample: string): Promise<void> {
  await page.goto(`/channels/${id}`);
  await openStep(page);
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

async function typeInto(page: Page, editor: Locator, text: string): Promise<void> {
  await editor.locator('.view-lines').click();
  await page.keyboard.press('Control+A');
  await page.keyboard.insertText(text);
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

  test('CHAN-TEST-03, CHAN-TEST-06: a saved test case of the channel shows what a change to a script broke', async ({ page }) => {
    const id = await createChannel(NAMES.whole, 'RAW', 'return String(msg).toUpperCase();', {}, {
      destinations: [{ name: 'Lab', connectorType: 'JAVASCRIPT', properties: { script: "return 'taken';" } }],
    });
    const tests = page.getByRole('tab', { name: 'Tests' });
    const runIt = async (): Promise<void> => {
      await page.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(page.getByText('The message ended as: Processed')).toBeVisible(RUN_WAIT);
    };
    await page.goto(`/channels/${id}`);
    await tests.click();
    await page.getByRole('button', { name: 'New test case' }).click();
    await page.getByRole('textbox', { name: 'Name' }).fill('Order in capitals');
    await typeInto(page, page.getByRole('group', { name: 'Message that comes in' }), 'order-17');
    await runIt();
    await page.getByRole('button', { name: 'Expect this result' }).click();
    await page.getByRole('button', { name: 'Save test case' }).click();
    await page.getByRole('button', { name: 'It is made up, save' }).click();
    await expect(page.getByRole('heading', { name: 'Order in capitals' })).toBeVisible();

    await page.getByRole('button', { name: 'All test cases' }).click();
    const row = page.getByRole('row', { name: /Order in capitals/ });
    await page.getByRole('button', { name: 'Run all' }).click();
    await expect(row.getByText('Passed')).toBeVisible(RUN_WAIT);

    await openStep(page);
    await typeInto(page, page.getByRole('group', { name: `${STEP} script` }), 'return String(msg);');
    await tests.click();
    await expect(page.getByText('A test does not see them until you save the channel.')).toBeVisible();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Channel saved successfully.')).toBeVisible();
    await expect(row.getByText('Not run yet')).toBeVisible();
    await page.getByRole('button', { name: 'Run all' }).click();
    await expect(row.getByText('Failed')).toBeVisible(RUN_WAIT);
    await expect(row).toContainText('Lab: content');

    await page.getByRole('button', { name: 'Order in capitals', exact: true }).click();
    await runIt();
    const content = page.getByRole('group', { name: 'Lab: Content', exact: true });
    await expect(content).toContainText('ORDER-17');
    await expect(content).toContainText('order-17');
    expect(await getData<{ total: number }>(api, `/channels/${id}/messages`)).toMatchObject({ total: 0 });
  });

  test('CHAN-TEST-07: the messages that came in show what a change of a script does to them', async ({ page }) => {
    const id = await createChannel(NAMES.replay, 'RAW', 'return String(msg).toUpperCase();', {}, {
      enabled: true, destinations: [{ name: 'Lab', connectorType: 'JAVASCRIPT', properties: { script: "return 'taken';" } }],
    });
    await deployAndStart(api, id);
    for (const content of ['order-17', '42']) await postData(api, `/channels/${id}/send-message`, { content });
    await page.goto(`/channels/${id}`);
    await page.getByRole('tab', { name: 'Tests' }).click();
    const compare = page.getByRole('button', { name: 'Compare', exact: true });
    await compare.click();
    await expect(page.getByText('2 of 2 messages came out the same')).toBeVisible(RUN_WAIT);

    await openStep(page);
    await typeInto(page, page.getByRole('group', { name: `${STEP} script` }), 'return String(msg);');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Channel saved successfully.')).toBeVisible();
    await page.getByRole('tab', { name: 'Tests' }).click();
    await compare.click();
    await expect(page.getByText('1 of 2 messages came out the same, 1 differs')).toBeVisible(RUN_WAIT);

    await page.getByRole('table', { name: 'Messages to look at' }).getByRole('button', { name: /^Message/ }).click();
    const content = page.getByRole('dialog').getByRole('group', { name: 'Lab: Content', exact: true });
    await expect(content).toContainText('ORDER-17', RUN_WAIT);
    await expect(content).toContainText('order-17');
    expect(await getData<{ total: number }>(api, `/channels/${id}/messages`)).toMatchObject({ total: 2 });
  });
});
