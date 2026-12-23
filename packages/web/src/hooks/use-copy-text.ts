import { useCallback } from 'react';
import { useNotification } from '../stores/notification.store.js';

/** Copies a text and says so, by the name it is given, or says why not. */
export function useCopyText(): (text: string, name: string) => void {
  const { notify } = useNotification();
  return useCallback((text: string, name: string): void => {
    const failed = (): void => { notify(`${name} could not be copied. Select it and copy it by hand.`, 'error'); };
    // A browser has no clipboard on a page served over plain HTTP by another host.
    if (navigator.clipboard === undefined) { failed(); return; }
    navigator.clipboard.writeText(text).then(() => { notify(`${name} copied`, 'success'); }, failed);
  }, [notify]);
}
