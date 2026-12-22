import { useEffect, useState } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';

interface PagedList {
  /** Counted from 0. */
  readonly page: number;
  readonly pageSize: number;
  readonly total: number | undefined;
  /** Of the query that read this page. */
  readonly queryKey: QueryKey;
}

/**
 * Goes to the last page there is when the one on screen no longer exists, as after its only row is deleted (#599).
 * `setPage` may set the calling component's own state and nothing else: it is called while rendering, so that the empty page is not drawn.
 */
export function useExistingPage({ page, pageSize, total, queryKey }: PagedList, setPage: (page: number) => void): void {
  const queryClient = useQueryClient();
  const [emptied, setEmptied] = useState<QueryKey | null>(null);
  const lastPage = total === undefined ? page : Math.max(0, Math.ceil(total / pageSize) - 1);
  if (page > lastPage) {
    setEmptied(queryKey);
    setPage(lastPage);
  }

  // Cached, it would answer for the page once rows are added: empty, and with a total that sends the reader back.
  useEffect(() => {
    if (emptied !== null) queryClient.removeQueries({ queryKey: emptied, exact: true });
  }, [emptied, queryClient]);
}
