import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor, type RenderHookResult } from '@testing-library/react';
import { queryClient, QueryProvider } from '../../providers/QueryProvider.js';
import { useRestore } from '../use-backup.js';
import { useSettings } from '../use-settings.js';
import { useTags } from '../use-tags.js';

const ok = (data: unknown): Response => Response.json({ success: true, data });
const result = (errors: readonly string[]): Response => ok({
  sections: [{ section: 'settings', created: 0, updated: 1, skipped: 0, errors }], totalCreated: 0, totalUpdated: 1, totalSkipped: 0, totalErrors: errors.length,
});

let stored: string;
let answer: () => Response;
/** The reads that wait for `letReadsEnd`, each with what was stored when it began. */
let held: Promise<void> | null;
let letReadsEnd: () => void;
let reads: number;

function holdReads(): void {
  held = new Promise((resolve) => { letReadsEnd = resolve; });
}

beforeEach(() => {
  stored = 'Before';
  answer = () => result([]);
  held = null;
  reads = 0;
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      stored = 'Restored';
      return answer();
    }
    const seen = stored;
    reads += 1;
    await held;
    return ok([{ key: 'general.server_name', value: seen, name: seen }]);
  }));
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

interface Shown { readonly settings: string | null | undefined; readonly tags: string | undefined; readonly reading: boolean; readonly readAgain: () => unknown }

/** A page that shows a setting and a tag. */
const openPage = (): RenderHookResult<Shown, unknown> => renderHook(() => {
  const settings = useSettings();
  const tags = useTags();
  return { settings: settings.data?.[0]?.value, tags: tags.data?.[0]?.name, reading: settings.isFetching || tags.isFetching, readAgain: () => Promise.all([settings.refetch(), tags.refetch()]) };
}, { wrapper: QueryProvider });

const shows = (page: RenderHookResult<Shown, unknown>, what: string): Promise<void> =>
  waitFor(() => { expect(page.result.current).toMatchObject({ settings: what, tags: what, reading: false }); });

async function restore(): Promise<void> {
  const hook = renderHook(() => useRestore(), { wrapper: QueryProvider });
  await act(async () => { await hook.result.current.mutateAsync({ backup: {}, collisionMode: 'OVERWRITE' }).catch(() => undefined); });
}

describe('useRestore', () => {
  it.each([
    ['has restored everything', () => result([])],
    ['could not restore some of it', () => result(['Settings "x": refused'])],
    ['was answered an error', () => new Response('Gateway timeout', { status: 504 })],
    ['got no answer, for it may have been done', () => { throw new TypeError('Failed to fetch'); }],
  ])('has every page read again after a restore that %s', async (_what, answered) => {
    answer = answered;
    const before = openPage();
    await shows(before, 'Before');
    before.unmount();

    await restore();

    await shows(openPage(), 'Restored');
  });

  it.each([
    ['the first of the page on screen', false, false],
    ['a later one of the page on screen', true, false],
    ['one of a page that was left', true, true],
  ])('lets no read that began before it bring back what was stored then: %s', async (_which, readBefore, left) => {
    if (!readBefore) holdReads();
    const page = openPage();
    if (readBefore) {
      await shows(page, 'Before');
      holdReads();
      void page.result.current.readAgain();
    }
    await waitFor(() => { expect(reads).toBe(readBefore ? 4 : 2); });
    if (left) page.unmount();
    held = null;

    await restore();
    await act(async () => { letReadsEnd(); await new Promise((resolve) => { setTimeout(resolve, 0); }); });

    await shows(left ? openPage() : page, 'Restored');
  });
});
