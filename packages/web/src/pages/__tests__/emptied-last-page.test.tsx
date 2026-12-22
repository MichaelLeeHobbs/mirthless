// The last page of a list after its only row is deleted (#599), with the real query cache: what it keeps of a page decides what a second visit shows.

import type { ReactElement } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Routes, Route } from 'react-router';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme } from '../../styles/theme.js';
import { AlertsPage } from '../AlertsPage.js';
import { CollectionRecordsPage } from '../CollectionRecordsPage.js';

let rows: readonly string[] = [];
let failing = false;

const COLLECTION = {
  id: 'k1', name: 'pending-orders', description: '', indexedFields: ['accession'], defaultTtlSeconds: null,
  createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z',
};

function answer(path: string): unknown {
  if (path === '/collections/k1') return COLLECTION;
  const url = new URL(path, 'http://server.test');
  const [page, pageSize] = [Number(url.searchParams.get('page')), Number(url.searchParams.get('pageSize'))];
  const shown = rows.slice((page - 1) * pageSize, page * pageSize);
  if (url.pathname === '/alerts') {
    return {
      data: shown.map((name) => ({ id: name, name, description: null, triggerType: 'CHANNEL_ERROR', channelCount: 0, actionCount: 0, enabled: true })),
      pagination: { total: rows.length },
    };
  }
  return {
    items: shown.map((name) => ({ id: name, fields: { accession: name }, payload: null, expireAt: null, createdAt: '2026-10-27T12:00:00Z' })),
    total: rows.length,
  };
}

vi.mock('../../api/client.js', () => ({
  api: {
    get: (path: string) => Promise.resolve(failing
      ? { success: false, error: { code: 'INTERNAL', message: 'The server failed.' } }
      : { success: true, data: answer(path) }),
    delete: (path: string) => {
      rows = rows.filter((name) => !path.endsWith(`/${name}`));
      return Promise.resolve({ success: true, data: undefined });
    },
  },
}));

vi.mock('../../hooks/use-permissions.js', () => ({ usePermissions: () => ({ has: () => true }) }));

const row = (n: number): string => `row-${String(n).padStart(2, '0')}`;

let client: QueryClient;
beforeEach(() => {
  rows = Array.from({ length: 26 }, (_, i) => row(i + 1));
  failing = false;
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
});
afterEach(() => { cleanup(); });

const LISTS = [
  {
    list: 'alerts', path: '/alerts', element: <AlertsPage />, route: '/alerts', key: ['alerts'],
    deleteLabel: 'Delete alert', none: 'No alerts configured', failed: "Couldn't load alerts",
  },
  {
    list: "a collection's records", path: '/collections/k1/records', element: <CollectionRecordsPage />, route: '/collections/:id/records', key: ['collections', 'records'],
    deleteLabel: 'Delete record', none: 'No records yet', failed: "Couldn't load records",
  },
] as const;

function open({ path, route, element }: { readonly path: string; readonly route: string; readonly element: ReactElement }): void {
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={darkTheme}>
        <MemoryRouter initialEntries={[path]}><Routes><Route path={route} element={element} /></Routes></MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

const nextPage = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Go to next page' })); };

/** Opens the second page and deletes its one row. */
async function emptyLastPage(list: (typeof LISTS)[number]): Promise<void> {
  open(list);
  await screen.findByText(row(1));
  nextPage();
  await screen.findByText(row(26));
  await waitFor(() => { expect(screen.getAllByRole('button', { name: list.deleteLabel })).toHaveLength(1); });
  fireEvent.click(screen.getByRole('button', { name: list.deleteLabel }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
  await screen.findByText(row(1));
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
}

/** Whether the text is on the page at any moment from here on, however short. */
function watchFor(text: string): () => boolean {
  let seen = false;
  const observer = new MutationObserver(() => { seen ||= screen.queryByText(text) !== null; });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return () => { observer.disconnect(); return seen; };
}

describe.each(LISTS)('the last page of $list, emptied by a delete', (list) => {
  it('gives way to the page before it, and never says that there are none', async () => {
    const saidNone = watchFor(list.none);
    await emptyLastPage(list);

    expect(screen.getByText(row(25))).toBeTruthy();
    expect(saidNone()).toBe(false);
  });

  it('is read again once a new row brings it back', async () => {
    await emptyLastPage(list);
    rows = [...rows, 'row-new'];
    await client.refetchQueries({ queryKey: list.key, type: 'active' });
    await screen.findByText('1–25 of 26');

    const saidNone = watchFor(list.none);
    nextPage();

    expect(await screen.findByText('row-new')).toBeTruthy();
    expect(saidNone()).toBe(false);
  });

  it('shows the error when it is opened again and cannot be read', async () => {
    await emptyLastPage(list);
    rows = [...rows, 'row-new'];
    await client.refetchQueries({ queryKey: list.key, type: 'active' });
    await screen.findByText('1–25 of 26');

    failing = true;
    nextPage();

    expect(await screen.findByText(list.failed)).toBeTruthy();
  });
});
