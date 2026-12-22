import type { Page } from '@playwright/test';
import { localTime } from './local-time.js';

/**
 * Opens Traffic's search on the page that lists a message received at `receivedAt`. The newest
 * come first, 25 to a page, so without an end the messages of a busy channel push it off.
 */
export async function searchTrafficUpTo(page: Page, receivedAt: string): Promise<void> {
  await page.goto('/messages');
  await page.getByRole('tab', { name: 'Search' }).click();
  await page.getByLabel('To', { exact: true }).fill(localTime(new Date(Date.parse(receivedAt) + 1000)));
}
