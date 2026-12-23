# An export of messages with content holds their attachments (#861)

`GET /api/v1/channels/:id/messages/export` with `includeContent=true` has one more thing for each message (D-648):

- **CSV:** a last column `attachments`: empty, or a JSON list of `id`, `mimeType`, `size` and `content`.
- **JSON:** `attachments`, the same list, empty when there are none.

Nothing makes an attachment yet, so both are empty for now. A script that reads the CSV by the number of its columns must take one more. Without `includeContent`, and in an export from the message browser, nothing changes.
