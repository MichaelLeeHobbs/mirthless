# An export of messages with content holds at most 100 MB of it (#902)

`GET /api/v1/channels/:id/messages/export` with `includeContent=true` answers 400 `INVALID_INPUT` when the received content and attachments of the messages are over 100 MB as they are stored, and says how large they are (D-647). It read all of it into the server's memory before, whatever the size. Export a shorter time range at a time, with `receivedFrom` and `receivedTo`, or lower `limit`. A single message over 100 MB can no longer be exported with its content; the message browser and `GET /api/v1/channels/:id/messages/:messageId` still show it. Content that is stored encrypted is about a third larger there than in the file.

An export without content, as from the message browser, is not affected.
