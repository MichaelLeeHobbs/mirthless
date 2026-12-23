import type { BulkDeleteResult } from '../hooks/use-message-actions.js';

export const DICOM_DELETE_WARNING = 'A stored DICOM image goes too once no other message needs it: it is deleted, or moved with the post action Move. With None it stays, and nothing here removes it.';

export const DELETE_WARNING = 'A message that still waits on a queue is not sent. This cannot be undone.';

const MAX_NAMED = 5;

export function namedMessages(ids: readonly number[]): string {
  const more = ids.length > MAX_NAMED ? ` and ${String(ids.length - MAX_NAMED)} more` : '';
  return ids.slice(0, MAX_NAMED).map((id) => `#${String(id)}`).join(', ') + more;
}

/** What to tell the user, and as what, when some of the messages may have been refused. */
export function deleteNotice({ deletedCount, refusedIds }: BulkDeleteResult): readonly [text: string, severity: 'success' | 'warning'] {
  const deleted = `Deleted ${String(deletedCount)} message(s)`;
  if (refusedIds.length === 0) return [deleted, 'success'];
  return [`${deleted}. Still being processed or sent, so not deleted: ${namedMessages(refusedIds)}`, 'warning'];
}
