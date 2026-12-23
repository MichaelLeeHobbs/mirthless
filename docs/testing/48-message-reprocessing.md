# 48 — Message Reprocessing & Bulk Operations

## API Tests

- [ ] `POST /channels/:id/messages/:msgId/reprocess` — makes a new message from the stored content and returns its id
- [ ] `POST /channels/:id/messages/:msgId/reprocess` — returns 404 when no raw content
- [ ] `DELETE /channels/:id/messages/bulk` — deletes messages in dependency order
- [ ] `DELETE /channels/:id/messages/bulk` — returns 404 when no messages match
- [ ] `DELETE /channels/:id/messages/bulk` — handles partial match (only existing messages deleted)
- [ ] `DELETE /channels/:id/messages/bulk` — deletes what nothing works on and lists the rest in `refusedIds`; 409 when all are refused
- [ ] Reprocess and resend require `messages:reprocess` on the channel
- [ ] Delete and bulk delete require `messages:delete` on the channel
- [ ] Both require authentication (401 without token)
- [ ] Validation: messageIds must be non-empty array
- [ ] Validation: messageIds max 1000

## UI Tests

- [ ] Select a message in Message Browser — Reprocess and Delete buttons appear
- [ ] In a channel outside the groups you hold `messages:reprocess` or `messages:delete` on, the buttons, also in the details and for a selection, are disabled and say which permission is missing on this channel
- [ ] Reprocess button makes a new message (success snackbar)
- [ ] Delete button removes selected message(s) (success snackbar with count)
- [ ] Selection clears after successful delete
- [ ] Buttons disabled during pending operation
- [ ] Error snackbar shown on failure
- [ ] When the server fails or does not answer, Reprocess says that it is not known whether the message was reprocessed, for a selection which of the messages were, and to look in the channel first. When it was refused, it says that it was not reprocessed, for a selection "Bulk reprocess failed", with the reason *(automated: message-action-outcomes.test.tsx)*
- [ ] Resend says that the message was queued again for the destination. When the server fails or does not answer, it says that this is not known, and that Events lists the resend if it was made. When it was refused, it says that the message was not queued again, with the reason *(automated: message-action-outcomes.test.tsx)*
- [ ] Leave the message browser right after Resend, or after Delete above the list or for a selection: the result is still said, for a delete with the messages that were refused because something works on them *(automated: message-action-outcomes.test.tsx)*
- [ ] When the server fails for some messages of a selection, the notice names them (five at most, then how many more), apart from the number that failed, also when you have left the page by then *(automated: message-action-outcomes.test.tsx, answer-lost.itest.ts)*
- [ ] When some messages of a selection were not reprocessed, a dialog lists the number of each with the reason, and stays until you close it. The notice names the first five of them, also when you have left the page by then *(automated: BulkMessageActionsToolbar.test.tsx, message-action-outcomes.test.tsx)*
- [ ] Snackbar auto-hides after 4 seconds
