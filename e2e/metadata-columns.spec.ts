import { test, expect, type APIRequestContext } from '@playwright/test';
import { login } from './fixtures/auth.js';
import { adminApi, createMllpChannel, deployAndStart, removeChannel, removeChannelsNamed } from './fixtures/api.js';
import { sendMllpMessage } from './fixtures/mllp.js';

const CHANNEL_NAME = 'E2E Metadata Columns';
const MLLP_PORT = 18674;

const adt = (control: string, mrn: string, visits: string): string => [
  `MSH|^~\\&|E2E_ADT|NORTH|E2E_EHR|HOSP|20261223091400||ADT^A01|${control}|P|2.5.1`,
  `PID|1||${mrn}^^^NORTH^MR||TESTPATIENT^ALEX`,
  `PV1|1|I|||||||||||||||||${visits}`,
].join('\r');

let api: APIRequestContext;
let channelId = '';

test.beforeAll(async () => {
  api = await adminApi();
  await removeChannelsNamed(api, CHANNEL_NAME);
  channelId = await createMllpChannel(api, {
    name: CHANNEL_NAME, port: MLLP_PORT,
    transformers: [{
      connectorId: null, inboundDataType: 'HL7V2', outboundDataType: 'HL7V2',
      steps: [{ enabled: true, name: 'Values to find it by', type: 'JAVASCRIPT', language: 'JAVASCRIPT', script: "$c('mrn', msg.get('PID.3.1')); $c('visits', msg.get('PV1.19.1'));" }],
    }],
  });
});

test.afterAll(async () => {
  if (channelId) await removeChannel(api, channelId);
  await api?.dispose();
});

test('MSG-SRCH-03: a column is defined in the editor, filled for each message, and orders and filters the messages', async ({ page }) => {
  await login(page);
  await page.goto(`/channels/${channelId}`);
  await page.getByRole('button', { name: 'Metadata Columns' }).click();
  for (const [i, name, variable, type] of [[1, 'MRN', 'mrn', 'Text'], [2, 'VISITS', 'visits', 'Number']] as const) {
    await page.getByRole('button', { name: 'Add column' }).click();
    const column = page.getByRole('group', { name: `Metadata column ${String(i)}` });
    await column.getByLabel('Column Name').fill(name);
    await column.getByLabel('Variable').fill(variable);
    await column.getByRole('combobox', { name: 'Type' }).click();
    await page.getByRole('option', { name: type }).click();
  }
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Channel saved successfully.')).toBeVisible();

  await deployAndStart(api, channelId);
  for (const [control, mrn, visits] of [['META001', 'E2E900', '10'], ['META002', 'E2E901', '9'], ['META003', 'E2E902', '']] as const) {
    expect(await sendMllpMessage(MLLP_PORT, adt(control, mrn, visits))).toContain(`MSA|AA|${control}`);
  }

  await page.goto(`/channels/${channelId}/messages`);
  const messages = page.locator('table tbody tr');
  await expect(messages).toHaveCount(3);
  await page.getByRole('columnheader', { name: 'VISITS' }).getByRole('button').click();
  await expect(messages).toContainText(['E2E901', 'E2E900', 'E2E902']);
  await page.getByRole('columnheader', { name: 'VISITS' }).getByRole('button').click();
  await expect(messages).toContainText(['E2E900', 'E2E901', 'E2E902']);

  await page.getByRole('combobox', { name: 'Metadata column' }).click();
  await page.getByRole('option', { name: 'MRN' }).click();
  await page.getByLabel('MRN is').fill('E2E901');
  await expect(messages).toHaveCount(1);
  await expect(messages).toContainText('E2E901');
});
