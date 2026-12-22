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
- [ ] When the server fails or does not answer, Reprocess says that it is not known whether the message was reprocessed, for a selection which of the messages were, and to look in the channel first. When it was refused, it says that it was not reprocessed, for a selection "Bulk reprocess failed", with the reason *(automated: reprocess-outcome.test.tsx)*
- [ ] When the server fails for some messages of a selection, the notice names them (five at most, then how many more), apart from the number that failed, also when you have left the page by then *(automated: reprocess-outcome.test.tsx, answer-lost.itest.ts)*
- [ ] Snackbar auto-hides after 4 seconds
