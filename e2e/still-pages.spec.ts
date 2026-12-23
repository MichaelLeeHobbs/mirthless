import { test, expect } from '@playwright/test';
import { login } from './fixtures/auth.js';

// A press on an item of a menu that still grows can be released over another item, and then nothing is clicked (D-562).
test('a menu opens without an animation', async ({ page }) => {
  await login(page);
  await page.goto('/events');
  await page.getByRole('combobox', { name: 'Level', exact: true }).click();

  const paper = page.locator('.MuiPopover-paper').filter({ has: page.getByRole('listbox') });
  await expect(paper).toBeVisible();
  await expect(paper).toHaveCSS('transition-duration', '1e-05s');
});
