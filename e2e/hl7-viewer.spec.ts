import { test, expect, type APIRequestContext } from '@playwright/test';
import { login } from './fixtures/auth.js';
import { adminApi, createMllpChannel, deployAndStart, removeChannel, removeChannelsNamed } from './fixtures/api.js';
import { sendMllpMessage } from './fixtures/mllp.js';

const CHANNEL_NAME = 'E2E HL7 Viewer';
const MLLP_PORT = 18673;

const ORU = [
  'MSH|^~\\&|E2E_LAB|NORTH|E2E_EHR|HOSP|20261223091400||ORU^R01|VIEW001|P|2.5.1',
  'PID|1||E2E777^^^NORTH^MR~E2E778^^^HOSP^PI||TESTPATIENT^ALEX||19840511|U',
  'OBX|1|NM|718-7^Hemoglobin^LN||9.1|g/dL',
  'OBX|2|TX|8251-1^Comment^LN||Low since last visit.\\.br\\Repeat \\T\\ confirm',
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
      steps: [{ enabled: true, name: 'Something to compare', type: 'JAVASCRIPT', language: 'JAVASCRIPT', script: "msg.set('MSH.6', 'WARD'); msg.set('OBX[1].6', 'g/dL '); msg.insertSegment('NTE|1||added by the channel');" }],
    }],
  });
  await deployAndStart(api, channelId);
  expect(await sendMllpMessage(MLLP_PORT, ORU)).toContain('MSA|AA|VIEW001');
});

test.afterAll(async () => {
  if (channelId) await removeChannel(api, channelId);
  await api?.dispose();
});

test('MSG-SRCH-12: what a transformer changed is a list of paths, and the two texts are one click away', async ({ page }) => {
  await login(page);
  await page.goto(`/channels/${channelId}/messages`);
  await page.locator('table tbody tr').first().click();
  await page.getByRole('combobox', { name: 'Compare with' }).click();
  await page.getByRole('option', { name: 'Source: Transformed' }).click();

  const changes = page.getByRole('table', { name: / compared with / });
  await expect(changes.locator('tbody').getByRole('row')).toHaveCount(3);
  await expect(changes.getByRole('row', { name: /^MSH\.6/ })).toContainText('WARD');
  await expect(changes.getByRole('row', { name: /^NTE/ })).toContainText('NTE|1||added by the channel');

  await page.getByRole('button', { name: 'Text', exact: true }).click();
  await expect(page.getByRole('group', { name: / compared with / })).toContainText('3 changes');
});

test('MSG-SRCH-09: a field is found by path or name, its path and value are copied, and the stored text is one click away', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const copied = (): Promise<string> => page.evaluate('navigator.clipboard.readText()');
  await login(page);
  await page.goto(`/channels/${channelId}/messages`);
  await page.locator('table tbody tr').first().click();

  const fields = page.getByRole('group', { name: 'HL7 fields' });
  await expect(fields.getByRole('region', { name: 'PID Patient' })).toContainText('Date/Time of Birth');
  await expect(fields.getByRole('row', { name: /PID\.3\[2\]\.1/ })).toContainText('E2E778');

  const find = page.getByRole('searchbox', { name: 'Find a field' });
  await find.fill('OBX[2].5');
  await expect(fields.getByRole('row')).toHaveCount(1);
  await expect(fields.getByRole('row')).toContainText('Repeat & confirm');
  await fields.getByRole('button', { name: 'Copy path OBX[2].5' }).click();
  await expect.poll(copied).toBe('OBX[2].5');
  await fields.getByRole('button', { name: 'Copy value of OBX[2].5' }).click();
  // Windows makes CRLF of a line feed on its clipboard.
  await expect.poll(async () => (await copied()).replaceAll('\r\n', '\n')).toBe('Low since last visit.\nRepeat & confirm');

  await find.fill('date/time of birth');
  await expect(fields.getByRole('row')).toHaveCount(1);
  await expect(fields.getByRole('row')).toContainText('19840511');

  await page.getByRole('button', { name: 'Text', exact: true }).click();
  await expect(fields).toHaveCount(0);
  await page.getByRole('button', { name: 'Copy content' }).click();
  // Windows makes CRLF of each CR on its clipboard.
  await expect.poll(async () => (await copied()).split(/\r\n?/)).toEqual(ORU.split('\r'));
});
