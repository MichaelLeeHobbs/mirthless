// A script imported from Mirth is a draft: its channel cannot be deployed until someone has read it beside Mirth's,
// written what could not be converted, and accepted it (#819, D-532).

import { test, expect, type APIRequestContext } from '@playwright/test';
import { channelExport, tcpListener, tcpSender } from './scenarios/support/mirth-xml.js';
import { login } from './fixtures/auth.js';
import { adminApi, API_BASE, deployAndStart, getData, postData, removeChannelsNamed } from './fixtures/api.js';
import { sendMllpMessage } from './fixtures/mllp.js';

const CHANNEL = 'E2E Mirth Drafts';
const CHANNEL_ID = '7f0b7c52-3a7e-4d0a-9a57-0f7f3f0a8190';
const MLLP_PORT = 18693;
const MESSAGE = 'MSH|^~\\&|E2E|FACILITY|LAB|FACILITY|20261223140000||ADT^A01|DRF001|P|2.5\rPID|||E2E819^^^MRN||doe^JANE';

let api: APIRequestContext;

test.describe('The drafts of a Mirth import', () => {
  test.beforeAll(async () => {
    api = await adminApi();
    await removeChannelsNamed(api, CHANNEL);
    await postData(api, '/channels/import/mirth', {
      collisionMode: 'OVERWRITE',
      xml: channelExport({
        id: CHANNEL_ID, name: CHANNEL,
        source: {
          name: 'sourceConnector', ...tcpListener(MLLP_PORT), inbound: 'HL7V2',
          steps: [
            { name: 'Name', script: "msg['PID']['PID.5']['PID.5.1'] = msg['PID']['PID.5']['PID.5.1'].toString().toUpperCase();" },
            { name: 'Units', script: "channelMap.put('unit', new Packages.com.example.Units().of('WBC'));" },
          ],
        },
        destinations: [{ name: 'Lab', ...tcpSender('127.0.0.1', '18694'), enabled: false }],
      }),
    });
  });

  test.afterAll(async () => {
    await removeChannelsNamed(api, CHANNEL);
    await api?.dispose();
  });

  test('MIG-SCR-03: are read beside the Mirth script, finished and accepted, and only then is the channel deployed', async ({ page }) => {
    const enable = async (): Promise<number> => (await api.patch(`${API_BASE}/channels/${CHANNEL_ID}/enabled`, { data: { enabled: true } })).status();
    expect(await enable()).toBe(400);

    await login(page);
    await page.goto(`/channels/${CHANNEL_ID}`);
    await expect(page.getByText('2 scripts converted from Mirth wait for someone to check and accept: 2 on Source.')).toBeVisible();
    await page.getByRole('tab', { name: 'Source' }).click();
    await page.getByRole('button', { name: /^Source Transformer/ }).click();

    await page.getByRole('button', { name: /^Name Script/ }).click();
    await page.getByRole('button', { name: 'Review' }).click();
    const review = page.getByRole('dialog', { name: 'Name script: converted from Mirth' });
    await expect(review.locator('.original-in-monaco-diff-editor')).toContainText("msg['PID']['PID.5']['PID.5.1'].toString()");
    await expect(review.locator('.modified-in-monaco-diff-editor')).toContainText("msg.set('PID.5.1'");
    await review.getByRole('button', { name: 'Accept' }).click();
    await expect(page.getByText('Converted from Mirth and accepted.')).toBeVisible();
    await expect(page.getByText('1 script converted from Mirth waits for someone to check and accept: 1 on Source.')).toBeVisible();

    await page.getByRole('button', { name: /^Units Script/ }).click();
    await page.getByRole('button', { name: 'Review' }).click();
    await expect(page.getByRole('dialog').getByRole('button', { name: 'Accept' })).toBeDisabled();
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    await page.getByRole('group', { name: 'Units script' }).locator('.monaco-editor').first().click();
    await page.keyboard.press('Control+a');
    await page.keyboard.insertText("$c('unit', '10*3/uL');");
    await expect(page.getByText(/wait.* for someone to check and accept/)).toBeHidden();

    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Channel saved successfully.')).toBeVisible();

    // The newest two: a run before this one on the same database left its own.
    const accepted = async (): Promise<readonly unknown[]> => {
      const { data } = await getData<{ data: ReadonlyArray<{ id: number }> }>(api, `/events?name=MIRTH_DRAFT_ACCEPTED&channelId=${CHANNEL_ID}`);
      const events = await Promise.all(data.slice(0, 2).map(({ id }) => getData<{ attributes: { script: string } }>(api, `/events/${String(id)}`)));
      return events.map(({ attributes }) => attributes.script).sort();
    };
    await expect.poll(accepted).toEqual(['Source transformer step "Name"', 'Source transformer step "Units"']);

    expect(await enable()).toBe(200);
    await deployAndStart(api, CHANNEL_ID);
    expect(await sendMllpMessage(MLLP_PORT, MESSAGE)).toContain('MSA|AA|DRF001');
  });
});
