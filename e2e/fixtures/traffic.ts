import type { Page } from '@playwright/test';
import { toDateTimeLocal } from '../../packages/web/src/lib/datetime-local.js';

/**
 * Opens Traffic's search on the page that lists a message received at `receivedAt`. The newest
 * come first, 25 to a page, so without an end a busy channel's later messages push it off.
 */
export async function searchTrafficUpTo(page: Page, receivedAt: string): Promise<void> {
  await page.goto('/messages');
  await page.getByRole('tab', { name: 'Search' }).click();
  await page.getByLabel('To', { exact: true }).fill(toDateTimeLocal(new Date(Date.parse(receivedAt) + 1000).toISOString()));
}
