interface PagedList {
  /** Counted from 0. */
  readonly page: number;
  readonly pageSize: number;
  readonly total: number | undefined;
  readonly isFetching: boolean;
}

/**
 * Goes to the last page there is when the one on screen no longer exists, as after its only row is deleted (#599).
 * A total still being read again may be one cached before rows were added, so it moves nobody.
 */
export function useExistingPage({ page, pageSize, total, isFetching }: PagedList, setPage: (page: number) => void): void {
  if (total === undefined || isFetching) return;
  const lastPage = Math.max(0, Math.ceil(total / pageSize) - 1);
  // Set while rendering, not in an effect, so that the empty page is never on screen.
  if (page > lastPage) setPage(lastPage);
}
