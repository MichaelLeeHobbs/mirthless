# Reprocessing many messages is a job (#339)

- **API clients:** `POST /channels/:id/messages/bulk-reprocess` is gone. Send the ids as `messageIds` to `POST /channels/:id/reprocess-jobs/preview`, and what it answers as `confirmed` to `POST /channels/:id/reprocess-jobs` (D-680). It needs `messages:read` beside `messages:reprocess`. [The user page](../../user/reprocessing.md) says what a job leaves out.
- **Resend** is refused for a message that waits on the queue of that destination. It only started the retries over.
- **Audit log and events:** the start of a job is in the audit log as `MESSAGES_REPROCESS_STARTED`, and a look at what it would do as `MESSAGE_SEARCHED`. The events have `REPROCESS_JOB_STARTED`, `REPROCESS_JOB_ENDED`, and `MESSAGE_REPROCESSED` or `MESSAGE_RESEND_QUEUED` for each message. `MESSAGES_REPROCESSED` is not written any more.
- **Migration 0047** adds two tables and an index on `messages`, which takes a while on a large table and holds up new messages meanwhile.
