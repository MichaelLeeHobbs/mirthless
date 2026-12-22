import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { login } from './fixtures/auth.js';
import { API_BASE, adminApi, getData } from './fixtures/api.js';

interface GlobalScripts {
  readonly deploy: string;
  readonly undeploy: string;
  readonly preprocessor: string;
  readonly postprocessor: string;
  readonly revisions: Readonly<Record<string, number>>;
}

let api: APIRequestContext;
let original: GlobalScripts;

async function savedScripts(): Promise<GlobalScripts> {
  return getData<GlobalScripts>(api, '/global-scripts');
}

/** Whatever was saved since: the revisions are those of now. */
async function replaceScripts(scripts: Partial<GlobalScripts>): Promise<void> {
  const { revisions } = await savedScripts();
  const answer = await api.put(`${API_BASE}/global-scripts`, { data: { ...scripts, revisions } });
  expect(answer.ok()).toBe(true);
}

// One insertText: typing key by key raced the editor and saved a script with characters missing.
async function appendLineAndSave(page: Page, line: string): Promise<void> {
  const editor = page.locator('.monaco-editor').first();
  await expect(editor.locator('.view-line').first()).toBeVisible();
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText(`\n${line}`);
  await page.getByRole('button', { name: /save/i }).click();
  await expect(page.getByText('Global scripts saved')).toBeVisible();
}

test.describe('Global Scripts', () => {
  test.beforeAll(async () => {
    api = await adminApi();
    original = await savedScripts();
  });

  // The scripts are server-wide: put them back so later specs deploy with the seeded ones.
  test.afterAll(async () => {
    if (original) await replaceScripts(original);
    await api?.dispose();
  });

  test.beforeEach(async ({ page }) => {
    await login(page);
  });

  test('navigate to Global Scripts page', async ({ page }) => {
    await page.goto('/global-scripts');
    await expect(page.getByRole('heading', { name: 'Global Scripts' })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Deploy', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Undeploy' })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Preprocessor' })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Postprocessor' })).toBeVisible();
  });

  test('enter deploy script code and save', async ({ page }) => {
    await page.goto('/global-scripts');

    await expect(page.getByRole('tab', { name: 'Deploy', exact: true, selected: true })).toBeVisible();

    await appendLineAndSave(page, '// E2E test deploy script');

    expect((await savedScripts()).deploy).toBe(`${original.deploy}\n// E2E test deploy script`);
  });

  test('code persists after page refresh', async ({ page }) => {
    await page.goto('/global-scripts');

    await expect(page.locator('.monaco-editor').first()).toContainText('E2E test deploy script');
  });

  // #626: a script stored with \r\n puts the editor in the state that an empty one is in on Windows.
  test('saves \\n for a script stored with \\r\\n, once someone edits it', async ({ page }) => {
    const stored = '// line one\r\n// line two';
    await replaceScripts({ undeploy: stored });
    await page.goto('/global-scripts');
    await page.getByRole('tab', { name: 'Undeploy' }).click();
    await expect(page.locator('.monaco-editor').first()).toContainText('line two');
    await expect(page.getByRole('button', { name: /save/i })).toBeDisabled();
    expect((await savedScripts()).undeploy).toBe(stored);

    await appendLineAndSave(page, '// line three');

    expect((await savedScripts()).undeploy).toBe('// line one\n// line two\n// line three');
  });

  test('switch to preprocessor tab and edit', async ({ page }) => {
    await page.goto('/global-scripts');

    await page.getByRole('tab', { name: 'Preprocessor' }).click();

    await appendLineAndSave(page, '// E2E preprocessor');

    expect((await savedScripts()).preprocessor).toBe(`${original.preprocessor}\n// E2E preprocessor`);
  });
});
