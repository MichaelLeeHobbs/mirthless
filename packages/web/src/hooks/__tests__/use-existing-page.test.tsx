import { useState } from 'react';
import { describe, it, expect } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useExistingPage } from '../use-existing-page.js';

interface Shown { readonly total: number | undefined; readonly isFetching: boolean }

function list(start: number, first: Shown): {
  readonly page: () => number;
  readonly open: (page: number) => void;
  readonly show: (shown: Shown) => void;
} {
  const hook = renderHook((shown: Shown) => {
    const [page, setPage] = useState(start);
    useExistingPage({ page, pageSize: 25, ...shown }, setPage);
    return { page, setPage };
  }, { initialProps: first });
  return {
    page: () => hook.result.current.page,
    open: (page) => { act(() => { hook.result.current.setPage(page); }); },
    show: (shown) => { hook.rerender(shown); },
  };
}

describe('useExistingPage', () => {
  it('goes to the last page left when the rows of the page are gone', () => {
    const { page, show } = list(3, { total: 76, isFetching: false });
    expect(page()).toBe(3);
    show({ total: 75, isFetching: false });
    expect(page()).toBe(2);
  });

  it('goes back over several pages at once', () => {
    const { page, show } = list(3, { total: 76, isFetching: false });
    show({ total: 26, isFetching: false });
    expect(page()).toBe(1);
  });

  it('goes to the first page when no rows are left', () => {
    const { page, show } = list(1, { total: 26, isFetching: false });
    show({ total: 0, isFetching: false });
    expect(page()).toBe(0);
  });

  it('keeps a page that has rows', () => {
    const { page, show } = list(2, { total: 76, isFetching: false });
    show({ total: 51, isFetching: false });
    expect(page()).toBe(2);
  });

  it('keeps the page while the total is not known', () => {
    const { page } = list(3, { total: undefined, isFetching: true });
    expect(page()).toBe(3);
  });

  it('keeps a page whose old total is being read again, until the new one is in', () => {
    const { page, open, show } = list(2, { total: 76, isFetching: false });
    show({ total: 75, isFetching: true });
    open(3);
    expect(page()).toBe(3);
    show({ total: 76, isFetching: false });
    expect(page()).toBe(3);
  });
});
