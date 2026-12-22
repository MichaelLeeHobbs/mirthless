import { useState, type ReactNode } from 'react';
import { describe, it, expect } from 'vitest';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useExistingPage } from '../use-existing-page.js';

function wrapper({ children }: { readonly children: ReactNode }): ReactNode {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
}

/** The page on screen, from 0 and with 25 rows to a page, after the list's total was read. */
function pageAfter(start: number, total: number | undefined): number {
  const { result } = renderHook(() => {
    const [page, setPage] = useState(start);
    useExistingPage({ page, pageSize: 25, total, queryKey: ['rows', page] }, setPage);
    return page;
  }, { wrapper });
  return result.current;
}

describe('useExistingPage', () => {
  it('goes to the last page there is from one past it, over several at once if need be', () => {
    expect(pageAfter(3, 75)).toBe(2);
    expect(pageAfter(3, 26)).toBe(1);
    expect(pageAfter(1, 0)).toBe(0);
  });

  it('keeps a page that has a row', () => {
    expect(pageAfter(3, 76)).toBe(3);
    expect(pageAfter(0, 0)).toBe(0);
  });

  it('keeps the page when the total could not be read', () => {
    expect(pageAfter(3, undefined)).toBe(3);
  });
});
