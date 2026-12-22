import type { Page, Response } from '@playwright/test';
import { toDateTimeLocal } from '../../packages/web/src/lib/datetime-local.js';

export function searchResponse(page: Page, param: string, value: string): Promise<Response> {
  return page.waitForResponse((res) => {
    const url = new URL(res.url());
    return url.pathname === '/api/v1/messages' && url.searchParams.get(param) === value;
  });
}

/**
 * Opens Traffic's search on the page that lists a message received at `receivedAt`. The newest
 * come first, 25 to a page, so without an end a busy channel's later messages push it off.
 */
export async function searchTrafficUpTo(page: Page, receivedAt: string): Promise<void> {
  const to = toDateTimeLocal(new Date(Date.parse(receivedAt) + 1000).toISOString());
  await page.goto('/messages');
  await page.getByRole('tab', { name: 'Search' }).click();
  // The search can outlast an assertion's wait on a database with many channels (#603).
  const listed = searchResponse(page, 'dateTo', new Date(to).toISOString());
  await page.getByLabel('To', { exact: true }).fill(to);
  await listed;
}
