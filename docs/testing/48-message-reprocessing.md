# 48 — Message Reprocessing & Bulk Operations

## API Tests

- [ ] `POST /channels/:id/messages/:msgId/reprocess` — returns raw content for valid message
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
- [ ] Reprocess button retrieves raw content (success snackbar)
- [ ] Delete button removes selected message(s) (success snackbar with count)
- [ ] Selection clears after successful delete
- [ ] Buttons disabled during pending operation
- [ ] Error snackbar shown on failure
- [ ] Snackbar auto-hides after 4 seconds
